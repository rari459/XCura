import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, SpawnOptions } from "node:child_process";

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "@/lib/config";
import type { EligibleProvider } from "@/lib/config/schema";
import { getDbClient, resetDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { claimNewBriefJob } from "@/lib/pipeline/caps";
import {
  CLI_PROVIDER_COMMANDS,
  CliProviderTransport,
  createDefaultProviderFleetConfig,
  createMockProviderSuite,
  getProviderState,
  runProviderCapabilityProbe,
  type EditorialBrief,
  type ProviderFleetConfig,
  type ProviderProbeTransport,
  type ReviewVerdict,
} from "@/lib/providers";
import type { ArticlePayload } from "@/lib/schemas/article";
import { resolveWorkerProviderTransport, runWorkerCycle } from "@/worker";

const TIMEZONE = "America/Los_Angeles";

interface SpawnCallRecord {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv | undefined;
}

function createFakeCliSpawn(
  handler: (
    command: string,
    args: readonly string[],
    stdinText: string,
    callIndex: number,
  ) => { code: number; stdout?: string; stderr?: string },
) {
  const calls: SpawnCallRecord[] = [];
  const spawnFn = vi.fn((command: string, args: readonly string[], options?: SpawnOptions) => {
    const callIndex = calls.length;
    calls.push({
      command,
      args,
      env: options?.env,
    });

    const emitter = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let capturedStdin = "";

    stdin.on("data", (chunk: Buffer | string) => {
      capturedStdin += chunk.toString();
    });
    stdin.on("end", () => {
      queueMicrotask(() => {
        const res = handler(command, args, capturedStdin, callIndex);
        if (res.stdout) {
          stdout.write(res.stdout);
        }
        if (res.stderr) {
          stderr.write(res.stderr);
        }
        stdout.end();
        stderr.end();
        emitter.emit("close", res.code);
      });
    });

    const child = Object.assign(emitter, {
      stdin,
      stdout,
      stderr,
      kill: vi.fn(() => true),
    }) as unknown as ChildProcess;

    return child;
  });

  return { spawnFn, calls };
}

function extractBriefFromPrompt(prompt: string): EditorialBrief {
  const marker = "Editorial brief JSON:\n";
  const idx = prompt.indexOf(marker);
  if (idx === -1) {
    throw new Error("Prompt missing Editorial brief JSON marker");
  }
  return JSON.parse(prompt.slice(idx + marker.length)) as EditorialBrief;
}

function extractArticleFromReviewPrompt(prompt: string): ArticlePayload {
  const startMarker = "Article JSON:\n";
  const endMarker = "\n\nVerified source evidence JSON:\n";
  const start = prompt.indexOf(startMarker);
  const end = prompt.indexOf(endMarker);
  if (start === -1 || end === -1) {
    throw new Error("Review prompt missing expected JSON markers");
  }
  return JSON.parse(prompt.slice(start + startMarker.length, end)) as ArticlePayload;
}

function approvingVerdict(evidenceIds: readonly string[]): Omit<ReviewVerdict, "provider"> {
  return {
    scores: {
      accuracy: 28,
      grounding: 19,
      educational_value: 18,
      clarity: 14,
      visuals: 8,
      originality: 4,
    },
    total_score: 91,
    hard_failures: [],
    evidence_ids: [...evidenceIds],
    issues: [],
    decision: "approve",
  };
}

async function seedVerifiedProviders(
  db: ReturnType<typeof getDbClient>,
  providers: readonly EligibleProvider[],
  now: Date,
): Promise<ProviderFleetConfig> {
  const fleet = createDefaultProviderFleetConfig();
  const simProbe: ProviderProbeTransport = {
    isSimulated: true,
    async probe() {
      return {
        available: true,
        authenticated: true,
        policyAllowed: true,
        billingEnabled: false,
        freeTierOnly: true,
      };
    },
  };

  for (const provider of providers) {
    fleet[provider] = {
      ...fleet[provider],
      enabled: true,
      ...(provider === "gemini_free_api"
        ? { billingStatus: "free_only_verified" as const }
        : {}),
    };
    const outcome = await runProviderCapabilityProbe(db, provider, fleet[provider], {
      transport: simProbe,
      now,
    });
    expect(outcome.status).toBe("ready");
  }

  return fleet;
}

async function enqueueUnseenBriefJobs(
  db: ReturnType<typeof getDbClient>,
  count: number,
  now: Date,
  keyPrefix: string,
): Promise<string[]> {
  const mockSuite = createMockProviderSuite();
  const conceptRows = await db.query<{
    id: string;
    domain: string;
    title: string;
    classification: "fundamental" | "applied";
  }>(
    `SELECT id, domain, title, classification
     FROM concepts
     WHERE id NOT IN (SELECT concept_id FROM articles WHERE concept_id IS NOT NULL)
     ORDER BY id ASC
     LIMIT $1`,
    [count],
  );
  const briefs = await mockSuite.planner.planBriefs({
    available_brief_slots: count,
    unseen_reserve_count: 0,
    unseen_reserve_target: 10,
    candidate_concepts: conceptRows.rows,
  });

  const jobIds: string[] = [];
  for (let i = 0; i < briefs.length; i += 1) {
    const created = await claimNewBriefJob(db, {
      briefKey: `${keyPrefix}-${i + 1}`,
      brief: briefs[i]!,
      generationDay: now.toISOString().slice(0, 10),
      timezone: TIMEZONE,
    });
    expect(created.granted).toBe(true);
    await db.query(`UPDATE jobs SET available_at = $1 WHERE id = $2`, [
      now.toISOString(),
      created.jobId,
    ]);
    jobIds.push(created.jobId!);
  }

  return jobIds;
}

describe("M8b-1 Worker CLI Pool Transport Wiring (gemini -> codex -> claude)", () => {
  afterEach(async () => {
    await resetDbClient();
  });

  it("defaults non-mock transport to CliProviderTransport with G03 outbound guard intact", async () => {
    const resolvedDefault = resolveWorkerProviderTransport();
    expect(resolvedDefault).toBeInstanceOf(CliProviderTransport);
    expect(resolvedDefault.isSimulated).toBe(false);

    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const now = new Date("2026-12-24T18:00:00.000Z");
    const fleet = await seedVerifiedProviders(
      db,
      ["gemini_free_api", "codex_cli", "claude_code"],
      now,
    );
    const [jobId] = await enqueueUnseenBriefJobs(db, 1, now, "m8b1-g03-default");

    // Non-mock runWorkerCycle without injected transport defaults to real CliProviderTransport,
    // which is strictly blocked in test/CI environments by G03 without spawning any real CLI.
    const cycle = await runWorkerCycle({
      db,
      mock: false,
      maxJobs: 1,
      now,
      fleetConfig: fleet,
    });

    expect(cycle.mode).toBe("real_fail_closed");
    expect(cycle.jobsProcessed).toBe(1);
    expect(cycle.jobsPublished).toBe(0);
    expect(cycle.paidInferenceBudgetUsd).toBe(0);
    expect(cycle.paidFallback).toBe(false);

    const jobRow = await db.query<{ status: string; last_error: string | null }>(
      `SELECT status, last_error FROM jobs WHERE id = $1`,
      [jobId],
    );
    expect(jobRow.rows[0]?.status).toBe("rejected");
    expect(jobRow.rows[0]?.last_error).toContain("Blocked real");
  });

  it("publishes via CliProviderTransport with strict cross-provider independent review and S03 child-env secret isolation", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const now = new Date("2026-12-24T18:10:00.000Z");
    const fleet = await seedVerifiedProviders(
      db,
      ["gemini_free_api", "codex_cli", "claude_code"],
      now,
    );
    const [jobId] = await enqueueUnseenBriefJobs(db, 1, now, "m8b1-cross-provider");

    const mockSuite = createMockProviderSuite();
    const prevDatabaseUrl = process.env.DATABASE_URL;
    const prevCursorSecret = process.env.XCURA_CURSOR_SECRET;
    const prevPgPassword = process.env.PGPASSWORD;

    process.env.DATABASE_URL = "postgresql://user:super-secret-pass@db.example.com:5432/xcura";
    process.env.XCURA_CURSOR_SECRET = "cursor-secret-value-for-s03-test-123456";
    process.env.PGPASSWORD = "pg-secret-password-test";

    try {
      const { spawnFn, calls } = createFakeCliSpawn((_command, _args, stdinText) => {
        if (stdinText.includes("Editorial brief JSON:\n")) {
          const brief = extractBriefFromPrompt(stdinText);
          // Generate deterministic valid article synchronously from mock author pattern
          // (resolved via pre-built map or synchronous draft helper below)
          return {
            code: 0,
            stdout: JSON.stringify(draftsByBriefId.get(brief.brief_id)),
          };
        }
        const article = extractArticleFromReviewPrompt(stdinText);
        return {
          code: 0,
          stdout: JSON.stringify(
            approvingVerdict(article.sources.map((s) => s.evidence_id)),
          ),
        };
      });

      const jobRowBefore = await db.query<{ brief: EditorialBrief }>(
        `SELECT brief FROM jobs WHERE id = $1`,
        [jobId],
      );
      const prebuiltDraft = await mockSuite.author.draftArticle(jobRowBefore.rows[0]!.brief);
      const draftsByBriefId = new Map<string, ArticlePayload>([
        [jobRowBefore.rows[0]!.brief.brief_id, prebuiltDraft],
      ]);

      const cycle = await runWorkerCycle({
        db,
        mock: false,
        maxJobs: 1,
        now,
        fleetConfig: fleet,
        cliTransportOptions: {
          isSimulated: true,
          spawnFn: spawnFn as unknown as typeof import("node:child_process").spawn,
        },
      });

      expect(cycle.status).toBe("ok");
      expect(cycle.mode).toBe("real_fail_closed");
      expect(cycle.jobsProcessed).toBe(1);
      expect(cycle.jobsPublished).toBe(1);
      expect(cycle.jobsDeferredOrQuarantined).toBe(0);
      expect(cycle.providersReady).toBe(3);
      expect(cycle.paidInferenceBudgetUsd).toBe(0);
      expect(cycle.paidFallback).toBe(false);
      expect(cycle.errors).toEqual([]);

      // Two distinct CLI providers must have been invoked (author !== reviewer)
      expect(calls).toHaveLength(2);
      expect(calls[0]!.command).toBe(CLI_PROVIDER_COMMANDS.codex_cli.command);
      expect(calls[1]!.command).toBe(CLI_PROVIDER_COMMANDS.claude_code.command);
      expect(calls[0]!.command).not.toBe(calls[1]!.command);

      // S03: sensitive env vars must be stripped from every spawned CLI child process
      for (const call of calls) {
        expect(call.env?.DATABASE_URL).toBeUndefined();
        expect(call.env?.XCURA_CURSOR_SECRET).toBeUndefined();
        expect(call.env?.PGPASSWORD).toBeUndefined();
      }

      // Audit trail records independent author !== reviewer
      const auditRes = await db.query<{
        details: { author_provider: string; reviewer_provider: string };
      }>(
        `SELECT details FROM audit_events WHERE action = 'article.published' ORDER BY created_at DESC LIMIT 1`,
      );
      expect(auditRes.rows[0]?.details.author_provider).toBe("codex_cli");
      expect(auditRes.rows[0]?.details.reviewer_provider).toBe("claude_code");
      expect(auditRes.rows[0]?.details.author_provider).not.toBe(
        auditRes.rows[0]?.details.reviewer_provider,
      );
    } finally {
      if (prevDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDatabaseUrl;
      if (prevCursorSecret === undefined) delete process.env.XCURA_CURSOR_SECRET;
      else process.env.XCURA_CURSOR_SECRET = prevCursorSecret;
      if (prevPgPassword === undefined) delete process.env.PGPASSWORD;
      else process.env.PGPASSWORD = prevPgPassword;
    }
  });

  it("quarantines cleanly (G05) when only one CLI provider (gemini_free_api) is ready and no independent reviewer exists", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const now = new Date("2026-12-24T18:20:00.000Z");
    const fleet = await seedVerifiedProviders(db, ["gemini_free_api"], now);
    const [jobId] = await enqueueUnseenBriefJobs(db, 1, now, "m8b1-g05-quarantine");

    const mockSuite = createMockProviderSuite();
    const jobRowBefore = await db.query<{ brief: EditorialBrief }>(
      `SELECT brief FROM jobs WHERE id = $1`,
      [jobId],
    );
    const prebuiltDraft = await mockSuite.author.draftArticle(jobRowBefore.rows[0]!.brief);

    const { spawnFn, calls } = createFakeCliSpawn(() => ({
      code: 0,
      stdout: JSON.stringify(prebuiltDraft),
    }));

    const cycle = await runWorkerCycle({
      db,
      mock: false,
      maxJobs: 1,
      now,
      fleetConfig: fleet,
      cliTransportOptions: {
        isSimulated: true,
        spawnFn: spawnFn as unknown as typeof import("node:child_process").spawn,
      },
    });

    expect(cycle.status).toBe("ok");
    expect(cycle.jobsProcessed).toBe(1);
    expect(cycle.jobsPublished).toBe(0);
    expect(cycle.jobsDeferredOrQuarantined).toBe(1);
    expect(cycle.providersReady).toBe(1);

    // Only Gemini CLI was spawned for drafting; never self-reviewed
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe(CLI_PROVIDER_COMMANDS.gemini_free_api.command);

    const jobAfter = await db.query<{ status: string }>(
      `SELECT status FROM jobs WHERE id = $1`,
      [jobId],
    );
    expect(jobAfter.rows[0]?.status).toBe("quarantined");
  });

  it("falls back across the 3-provider CLI pool on rate-limit cooldown and auth-failure halt", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const now = new Date("2026-12-24T18:30:00.000Z");
    const fleet = await seedVerifiedProviders(
      db,
      ["gemini_free_api", "codex_cli", "claude_code"],
      now,
    );
    const jobIds = await enqueueUnseenBriefJobs(db, 3, now, "m8b1-fallback");

    const mockSuite = createMockProviderSuite();
    const draftsByBriefId = new Map<string, ArticlePayload>();
    for (const id of jobIds) {
      const row = await db.query<{ brief: EditorialBrief }>(
        `SELECT brief FROM jobs WHERE id = $1`,
        [id],
      );
      const brief = row.rows[0]!.brief;
      draftsByBriefId.set(brief.brief_id, await mockSuite.author.draftArticle(brief));
    }

    // Cycle 1 (maxJobs=2):
    // - Job 1 selects codex_cli -> codex returns 429 rate_limit -> codex_cli enters cooldown
    // - Job 2 automatically falls back to claude_code (author) + gemini_free_api (independent reviewer) -> published!
    const { spawnFn: spawnCycle1, calls: callsCycle1 } = createFakeCliSpawn(
      (command, _args, stdinText) => {
        if (command === CLI_PROVIDER_COMMANDS.codex_cli.command) {
          return {
            code: 1,
            stderr: "HTTP 429 Too Many Requests; Retry-After: 300",
          };
        }
        if (stdinText.includes("Editorial brief JSON:\n")) {
          const brief = extractBriefFromPrompt(stdinText);
          return {
            code: 0,
            stdout: JSON.stringify(draftsByBriefId.get(brief.brief_id)),
          };
        }
        const article = extractArticleFromReviewPrompt(stdinText);
        return {
          code: 0,
          stdout: JSON.stringify(approvingVerdict(article.sources.map((s) => s.evidence_id))),
        };
      },
    );

    const cycle1 = await runWorkerCycle({
      db,
      mock: false,
      maxJobs: 2,
      now,
      fleetConfig: fleet,
      cliTransportOptions: {
        isSimulated: true,
        spawnFn: spawnCycle1 as unknown as typeof import("node:child_process").spawn,
      },
    });

    expect(cycle1.status).toBe("ok");
    expect(cycle1.jobsProcessed).toBe(2);
    expect(cycle1.jobsPublished).toBe(1);
    expect(cycle1.providersReady).toBe(2);

    const codexState = await getProviderState(db, "codex_cli");
    expect(codexState?.status).toBe("cooldown");
    expect(codexState?.cooldown_until).toBe(new Date(now.getTime() + 300_000).toISOString());

    // Job 2 used claude (author) and gemini (independent reviewer)
    const commands1 = callsCycle1.map((c) => c.command);
    expect(commands1).toContain(CLI_PROVIDER_COMMANDS.codex_cli.command);
    expect(commands1).toContain(CLI_PROVIDER_COMMANDS.claude_code.command);
    expect(commands1).toContain(CLI_PROVIDER_COMMANDS.gemini_free_api.command);

    const job2Row = await db.query<{ status: string }>(
      `SELECT status FROM jobs WHERE id = $1`,
      [jobIds[1]],
    );
    expect(job2Row.rows[0]?.status).toBe("published");

    // Cycle 2 (+1 min, codex still in cooldown):
    // - Job 3 selects claude_code -> claude returns 401 auth_failure -> claude_code halted (auth_failed)
    const t2 = new Date(now.getTime() + 60_000);
    const { spawnFn: spawnCycle2 } = createFakeCliSpawn((command) => {
      if (command === CLI_PROVIDER_COMMANDS.claude_code.command) {
        return {
          code: 1,
          stderr: "Error: HTTP 401 unauthorized - not logged in",
        };
      }
      return { code: 0, stdout: "{}" };
    });

    const cycle2 = await runWorkerCycle({
      db,
      mock: false,
      maxJobs: 1,
      now: t2,
      fleetConfig: fleet,
      cliTransportOptions: {
        isSimulated: true,
        spawnFn: spawnCycle2 as unknown as typeof import("node:child_process").spawn,
      },
    });

    expect(cycle2.jobsProcessed).toBe(1);
    expect(cycle2.providersReady).toBe(1);
    const claudeState = await getProviderState(db, "claude_code");
    expect(claudeState?.status).toBe("auth_failed");
  });

  it("enforces $0 paid inference and fail-closed provider policy without spawning CLIs", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const now = new Date("2026-12-24T18:40:00.000Z");
    const baseConfig = loadConfig();

    // Non-zero paid budget or paid_fallback: true is rejected immediately
    await expect(
      runWorkerCycle({
        db,
        mock: false,
        now,
        config: {
          ...baseConfig,
          paid_inference_budget_usd: 5 as unknown as 0,
        },
      }),
    ).rejects.toThrow(/paid_inference_budget_usd must be 0/i);

    await expect(
      runWorkerCycle({
        db,
        mock: false,
        now,
        config: {
          ...baseConfig,
          paid_fallback: true as unknown as false,
        },
      }),
    ).rejects.toThrow(/paid_fallback must be false/i);

    // Unverified / billing-ambiguous Gemini + disabled fleet defers job fail-closed with 0 spawns
    const [jobId] = await enqueueUnseenBriefJobs(db, 1, now, "m8b1-fail-closed");
    const fleet = createDefaultProviderFleetConfig();
    fleet.gemini_free_api.enabled = true;
    fleet.gemini_free_api.billingStatus = "unknown";

    const { spawnFn, calls } = createFakeCliSpawn(() => ({ code: 0, stdout: "{}" }));

    const cycle = await runWorkerCycle({
      db,
      mock: false,
      maxJobs: 1,
      now,
      fleetConfig: fleet,
      cliTransportOptions: {
        isSimulated: true,
        spawnFn: spawnFn as unknown as typeof import("node:child_process").spawn,
      },
    });

    expect(cycle.status).toBe("ok");
    expect(cycle.jobsProcessed).toBe(0);
    expect(cycle.jobsDeferredOrQuarantined).toBe(1);
    expect(calls).toHaveLength(0);

    const jobRow = await db.query<{ status: string; last_error: string | null }>(
      `SELECT status, last_error FROM jobs WHERE id = $1`,
      [jobId],
    );
    expect(jobRow.rows[0]?.status).toBe("retry_wait");
    expect(jobRow.rows[0]?.last_error).toContain("No eligible verified provider available");
  });
});
