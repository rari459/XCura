import { spawn, type ChildProcess } from "node:child_process";

import type { EligibleProvider } from "@/lib/config/schema";
import { validateArticlePayload, type ArticlePayload } from "@/lib/schemas/article";
import { redactString } from "@/lib/security/redact";
import { ProviderTransportError, type ProviderExecutionTransport } from "./adapters";
import { assertOutboundTransportAllowed } from "./policy";
import type { ProviderFailureKind } from "./state";
import type {
  EditorialBrief,
  ReviewIssue,
  ReviewScoreBreakdown,
  ReviewVerdict,
  SourceEvidence,
} from "./types";

export interface CliCommandSpec {
  readonly command: string;
  readonly args: readonly string[];
}

/**
 * Strict NeurOs CLI pool priority order for XCura:
 * 1. gemini_free_api -> `gemini -p "" --output-format text`
 * 2. codex_cli       -> `codex exec --skip-git-repo-check -`
 * 3. claude_code     -> `claude -p --output-format text --max-turns 1`
 */
export const CLI_PROVIDER_PRIORITY: readonly EligibleProvider[] = [
  "gemini_free_api",
  "codex_cli",
  "claude_code",
] as const;

export const CLI_PROVIDER_COMMANDS: Readonly<Record<EligibleProvider, CliCommandSpec>> = {
  gemini_free_api: {
    command: "gemini",
    args: ["-p", "", "--output-format", "text"],
  },
  codex_cli: {
    command: "codex",
    args: ["exec", "--skip-git-repo-check", "-"],
  },
  claude_code: {
    command: "claude",
    args: ["-p", "--output-format", "text", "--max-turns", "1"],
  },
};

export interface CliProviderTransportOptions {
  /**
   * Must remain `false` in production so G03 (`assertOutboundTransportAllowed`)
   * blocks real CLI execution in test/CI environments. Tests that mock
   * `child_process.spawn` may explicitly opt in with `isSimulated: true`.
   */
  isSimulated?: boolean;
  /** Per-invocation wall-clock timeout in milliseconds (default: 120_000). */
  timeoutMs?: number;
  /** Maximum combined stdout/stderr buffer per stream in bytes (default: 2 MiB). */
  maxOutputBytes?: number;
  /** Working directory for spawned CLI commands. */
  cwd?: string;
  /** Optional spawn override; defaults to `node:child_process.spawn`. */
  spawnFn?: typeof spawn;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_SNIPPET_LENGTH = 300;

const STRIPPED_CHILD_ENV_KEYS = new Set([
  "DATABASE_URL",
  "DATABASE_CA_CERT",
  "XCURA_CURSOR_SECRET",
  "PGPASSWORD",
]);
const STRIPPED_CHILD_ENV_PATTERN = /^XCURA_.*_SECRET$/i;

const HTTP_401_PATTERN = /\b401\b/;
const HTTP_402_PATTERN = /\b402\b/;
const HTTP_403_PATTERN = /\b403\b/;
const HTTP_429_PATTERN = /\b429\b/;
const BENIGN_CREDENTIAL_BANNER_LINE = /^\s*loaded cached credentials\.?\s*$/gim;

export function buildSanitizedChildEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (STRIPPED_CHILD_ENV_KEYS.has(key.toUpperCase()) || STRIPPED_CHILD_ENV_PATTERN.test(key)) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized as NodeJS.ProcessEnv;
}

function sanitizeErrorSnippet(raw: string): string {
  return redactString(raw).replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_SNIPPET_LENGTH);
}

export function classifyCliError(
  provider: EligibleProvider,
  detail: string,
  exitCode?: number | null,
): ProviderTransportError {
  const safeDetail = sanitizeErrorSnippet(detail);
  const lower = detail.replace(BENIGN_CREDENTIAL_BANNER_LINE, "").toLowerCase();

  if (
    HTTP_401_PATTERN.test(lower) ||
    HTTP_403_PATTERN.test(lower) ||
    lower.includes("unauthorized") ||
    lower.includes("unauthenticated") ||
    lower.includes("invalid api key") ||
    lower.includes("authentication") ||
    lower.includes("not logged in") ||
    lower.includes("login required") ||
    lower.includes("invalid_grant") ||
    lower.includes("expired token") ||
    lower.includes("invalid credential") ||
    lower.includes("missing credential") ||
    lower.includes("expired credential") ||
    lower.includes("credentials failed") ||
    lower.includes("failed to load credential") ||
    lower.includes("could not load the default credentials")
  ) {
    return new ProviderTransportError(
      "auth_failure",
      `CLI provider "${provider}" authentication failed${safeDetail ? `: ${safeDetail}` : ""}`,
    );
  }

  if (
    lower.includes("billing") ||
    lower.includes("paid tier") ||
    lower.includes("payment required") ||
    HTTP_402_PATTERN.test(lower) ||
    lower.includes("credit balance") ||
    lower.includes("upgrade required")
  ) {
    return new ProviderTransportError(
      "billing_ambiguity",
      `CLI provider "${provider}" billing check failed${safeDetail ? `: ${safeDetail}` : ""}`,
    );
  }

  if (
    HTTP_429_PATTERN.test(lower) ||
    lower.includes("rate limit") ||
    lower.includes("rate_limit") ||
    lower.includes("too many requests") ||
    lower.includes("quota") ||
    lower.includes("resource_exhausted") ||
    lower.includes("resource exhausted") ||
    lower.includes("usage limit") ||
    lower.includes("limit reached") ||
    lower.includes("overloaded")
  ) {
    const retryMatch =
      detail.match(/retry[-_ ]?after[:=\s]+(\d+)/i) ??
      detail.match(/try again in\s+(\d+)\s*(?:s|sec|seconds?)/i);
    const parsedRetry = retryMatch ? Number(retryMatch[1]) : undefined;
    const retryAfterSeconds =
      typeof parsedRetry === "number" && Number.isFinite(parsedRetry) && parsedRetry > 0
        ? parsedRetry
        : undefined;
    return new ProviderTransportError(
      "rate_limit",
      `CLI provider "${provider}" quota or rate limit hit${safeDetail ? `: ${safeDetail}` : ""}`,
      retryAfterSeconds,
    );
  }

  const exitSuffix = typeof exitCode === "number" ? ` (exit ${exitCode})` : "";
  const kind: ProviderFailureKind = "transient";
  return new ProviderTransportError(
    kind,
    `CLI provider "${provider}" execution failed${exitSuffix}${safeDetail ? `: ${safeDetail}` : ""}`,
  );
}

export function parseStrictJsonResponse(
  provider: EligibleProvider,
  rawOutput: string,
): Record<string, unknown> {
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    throw new ProviderTransportError(
      "transient",
      `CLI provider "${provider}" returned empty output; expected strict JSON object`,
    );
  }

  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    throw new ProviderTransportError(
      "transient",
      `CLI provider "${provider}" returned non-JSON or prose-wrapped output`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "invalid JSON";
    throw new ProviderTransportError(
      "transient",
      `CLI provider "${provider}" returned invalid JSON: ${sanitizeErrorSnippet(msg)}`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ProviderTransportError(
      "transient",
      `CLI provider "${provider}" JSON response must be a top-level object`,
    );
  }

  return parsed as Record<string, unknown>;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseReviewVerdict(
  provider: EligibleProvider,
  raw: Record<string, unknown>,
): ReviewVerdict {
  const scoresRaw = raw.scores;
  if (!scoresRaw || typeof scoresRaw !== "object" || Array.isArray(scoresRaw)) {
    throw new ProviderTransportError(
      "transient",
      `CLI provider "${provider}" review verdict missing scores object`,
    );
  }
  const s = scoresRaw as Record<string, unknown>;
  if (
    !isFiniteNumber(s.accuracy) ||
    !isFiniteNumber(s.grounding) ||
    !isFiniteNumber(s.educational_value) ||
    !isFiniteNumber(s.clarity) ||
    !isFiniteNumber(s.visuals) ||
    !isFiniteNumber(s.originality)
  ) {
    throw new ProviderTransportError(
      "transient",
      `CLI provider "${provider}" review verdict contains non-numeric scores`,
    );
  }
  const scores: ReviewScoreBreakdown = {
    accuracy: s.accuracy,
    grounding: s.grounding,
    educational_value: s.educational_value,
    clarity: s.clarity,
    visuals: s.visuals,
    originality: s.originality,
  };

  if (!isFiniteNumber(raw.total_score)) {
    throw new ProviderTransportError(
      "transient",
      `CLI provider "${provider}" review verdict missing numeric total_score`,
    );
  }

  if (
    !Array.isArray(raw.hard_failures) ||
    !raw.hard_failures.every((item) => typeof item === "string")
  ) {
    throw new ProviderTransportError(
      "transient",
      `CLI provider "${provider}" review verdict has invalid hard_failures`,
    );
  }

  if (
    !Array.isArray(raw.evidence_ids) ||
    !raw.evidence_ids.every((item) => typeof item === "string")
  ) {
    throw new ProviderTransportError(
      "transient",
      `CLI provider "${provider}" review verdict has invalid evidence_ids`,
    );
  }

  if (!Array.isArray(raw.issues)) {
    throw new ProviderTransportError(
      "transient",
      `CLI provider "${provider}" review verdict has invalid issues array`,
    );
  }

  const issues: ReviewIssue[] = raw.issues.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ProviderTransportError(
        "transient",
        `CLI provider "${provider}" review verdict contains malformed issue entry`,
      );
    }
    const rec = item as Record<string, unknown>;
    if (
      !isFiniteNumber(rec.slide_index) ||
      typeof rec.claim !== "string" ||
      (rec.severity !== "low" && rec.severity !== "medium" && rec.severity !== "high") ||
      typeof rec.fix !== "string"
    ) {
      throw new ProviderTransportError(
        "transient",
        `CLI provider "${provider}" review verdict issue entry failed validation`,
      );
    }
    return {
      slide_index: rec.slide_index,
      claim: rec.claim,
      severity: rec.severity,
      fix: rec.fix,
    };
  });

  if (raw.decision !== "approve" && raw.decision !== "revise" && raw.decision !== "reject") {
    throw new ProviderTransportError(
      "transient",
      `CLI provider "${provider}" review verdict has invalid decision`,
    );
  }

  return {
    provider,
    scores,
    total_score: raw.total_score,
    hard_failures: [...raw.hard_failures],
    evidence_ids: [...raw.evidence_ids],
    issues,
    decision: raw.decision,
  };
}

export function buildDraftPrompt(brief: EditorialBrief): string {
  return [
    "You are an expert technical author for XCura.",
    "Return ONLY a single strict JSON object matching XCura ArticlePayload (schema_version: 1).",
    "Do NOT wrap the JSON in markdown fences, prose, or commentary.",
    "Every slide must cite only source_ids present in the provided sources, and every source must preserve its exact id, url, title, section, and evidence_id.",
    "Visuals must use STRICT template parameters (no extra/unrecognized keys):",
    "- architecture: { title?, layers: [{ name, nodes: string[] }] }",
    "- sequence: { actors: string[], events: [{ actor (must be in actors), label }] }",
    "- memory_layout: { title?, regions: [{ label, range?, detail?, accent? }] }",
    "- cache_line: { caption?, lineSizeBytes?, slots: [{ offset, label, state? }] }",
    "- timeline: { title?, events: [{ year, title, detail? }] }",
    "- state_machine: { initial (must be in states), states: [{ id, description? }], transitions: [{ from, to, trigger }] }",
    "- chart: { title?, unit?, series: [{ label, value: number, accent? }] }",
    "- comparison: { columns: string[] (2-5), rows: string[][] (each row length === columns.length) }",
    "- code: { language, caption?, lines: string[] (each <= 100 chars), highlightLines?: number[] }",
    "- simulation: { title?, steps: [{ label, status?, summary, metrics?: [{ name, value }] }] }",
    "",
    "Editorial brief JSON:",
    JSON.stringify(brief),
  ].join("\n");
}

export function buildReviewPrompt(
  article: ArticlePayload,
  evidence: readonly SourceEvidence[],
): string {
  return [
    "You are an independent technical reviewer for XCura.",
    "Return ONLY a single strict JSON object matching ReviewVerdict with keys:",
    "scores ({ accuracy, grounding, educational_value, clarity, visuals, originality }), total_score, hard_failures, evidence_ids, issues ([{ slide_index, claim, severity, fix }]), decision ('approve' | 'revise' | 'reject').",
    "STRICT rubric score bounds (integers within range; total_score MUST equal their sum, max 100, approval >= 85 with hard_failures: []):",
    "- accuracy: 0..30",
    "- grounding: 0..20",
    "- educational_value: 0..20",
    "- clarity: 0..15",
    "- visuals: 0..10",
    "- originality: 0..5",
    "evidence_ids MUST contain at least one exact evidence_id from the Verified source evidence JSON below.",
    "Do NOT wrap the JSON in markdown fences, prose, or commentary.",
    "",
    "Article JSON:",
    JSON.stringify(article),
    "",
    "Verified source evidence JSON:",
    JSON.stringify(evidence),
  ].join("\n");
}

export class CliProviderTransport implements ProviderExecutionTransport {
  public readonly isSimulated: boolean;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly cwd?: string;
  private readonly spawnFn: typeof spawn;

  constructor(options: CliProviderTransportOptions = {}) {
    this.isSimulated = options.isSimulated ?? false;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.cwd = options.cwd;
    this.spawnFn = options.spawnFn ?? spawn;
  }

  private execCli(provider: EligibleProvider, prompt: string): Promise<string> {
    // G03: strictly block real outbound CLI execution in test/CI environments
    assertOutboundTransportAllowed(provider, "cli_exec", {
      isSimulatedTransport: this.isSimulated,
    });

    const spec = CLI_PROVIDER_COMMANDS[provider];
    if (!spec) {
      throw new ProviderTransportError("transient", `Unsupported CLI provider "${provider}"`);
    }

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let timedOut = false;
      let outputExceeded = false;

      const finish = (err: Error | null, result?: string) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (err) {
          reject(err);
        } else {
          resolve(result ?? "");
        }
      };

      let child: ChildProcess;
      try {
        child = this.spawnFn(spec.command, [...spec.args], {
          cwd: this.cwd,
          stdio: ["pipe", "pipe", "pipe"],
          env: buildSanitizedChildEnv(process.env),
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "Failed to spawn CLI process";
        finish(classifyCliError(provider, msg));
        return;
      }

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore kill errors on already-exited process
        }
        finish(
          new ProviderTransportError(
            "transient",
            `CLI provider "${provider}" timed out after ${this.timeoutMs}ms`,
          ),
        );
      }, this.timeoutMs);

      child.stdout?.on("data", (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        stdoutBytes += buf.byteLength;
        if (stdoutBytes > this.maxOutputBytes) {
          outputExceeded = true;
          try {
            child.kill("SIGTERM");
          } catch {
            // Ignore kill errors
          }
          finish(
            new ProviderTransportError(
              "transient",
              `CLI provider "${provider}" exceeded max stdout size (${this.maxOutputBytes} bytes)`,
            ),
          );
          return;
        }
        stdoutChunks.push(buf);
      });

      child.stderr?.on("data", (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        if (stderrBytes < this.maxOutputBytes) {
          const remaining = this.maxOutputBytes - stderrBytes;
          stderrChunks.push(buf.byteLength <= remaining ? buf : buf.subarray(0, remaining));
        }
        stderrBytes += buf.byteLength;
      });

      child.on("error", (err: Error) => {
        finish(classifyCliError(provider, err.message));
      });

      child.on("close", (code: number | null) => {
        if (timedOut || outputExceeded) return;
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        if (code !== 0) {
          const detail = stderr.trim() || stdout.trim() || `Process exited with code ${code}`;
          finish(classifyCliError(provider, detail, code));
          return;
        }
        finish(null, stdout);
      });

      if (child.stdin) {
        child.stdin.on("error", () => {
          // Ignore EPIPE when child exits before consuming stdin
        });
        child.stdin.end(prompt);
      }
    });
  }

  async draftArticle(provider: EligibleProvider, brief: EditorialBrief): Promise<ArticlePayload> {
    const prompt = buildDraftPrompt(brief);
    const rawOutput = await this.execCli(provider, prompt);
    const parsed = parseStrictJsonResponse(provider, rawOutput);
    const validation = validateArticlePayload(parsed);
    if (!validation.valid) {
      throw new ProviderTransportError(
        "transient",
        `CLI provider "${provider}" produced schema-invalid article: ${validation.errors.slice(0, 3).join("; ")}`,
      );
    }
    return validation.data;
  }

  async reviewArticle(
    provider: EligibleProvider,
    article: ArticlePayload,
    evidence: readonly SourceEvidence[],
  ): Promise<ReviewVerdict> {
    const prompt = buildReviewPrompt(article, evidence);
    const rawOutput = await this.execCli(provider, prompt);
    const parsed = parseStrictJsonResponse(provider, rawOutput);
    return parseReviewVerdict(provider, parsed);
  }
}

export function createCliProviderTransport(
  options: CliProviderTransportOptions = {},
): CliProviderTransport {
  return new CliProviderTransport(options);
}
