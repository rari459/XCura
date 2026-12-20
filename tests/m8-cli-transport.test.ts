import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";

import { afterEach, describe, expect, it, vi } from "vitest";

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

import {
  CLI_PROVIDER_COMMANDS,
  CLI_PROVIDER_PRIORITY,
  CliProviderTransport,
  MockAuthorProvider,
  ProviderTransportError,
  ProviderUnavailableError,
  createCliProviderTransport,
  type EditorialBrief,
  type ReviewVerdict,
} from "@/lib/providers";
import { REDACTED_VALUE } from "@/lib/security/redact";

interface FakeChildHandle {
  child: ChildProcess;
  stdinData: () => string;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
  emitClose: (code: number | null) => void;
  emitError: (err: Error) => void;
}

function createFakeChild(): FakeChildHandle {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let capturedStdin = "";
  stdin.on("data", (chunk: Buffer | string) => {
    capturedStdin += chunk.toString();
  });
  const kill = vi.fn(() => true);

  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    kill,
  }) as unknown as ChildProcess;

  return {
    child,
    stdinData: () => capturedStdin,
    stdout,
    stderr,
    kill,
    emitClose(code: number | null) {
      emitter.emit("close", code);
    },
    emitError(err: Error) {
      emitter.emit("error", err);
    },
  };
}

function sampleBrief(): EditorialBrief {
  return {
    brief_id: "brief-m8a-1",
    category: "cs_fundamentals",
    domain: "operating_systems",
    primary_concept: "virtual-memory",
    related_concepts: ["page-tables"],
    format: "visual_explainer",
    difficulty: 2,
    depth_level: 2,
    learning_objectives: ["Explain page tables and TLB hits in plain English"],
    angle: "address-translation",
    sources: [
      {
        id: "s1",
        url: "https://pages.cs.wisc.edu/~remzi/OSTEP/",
        title: "OSTEP",
        section: "Paging: Introduction",
        evidence_id: "ev-ostep-paging-1",
        excerpt: "Virtual addresses are translated to physical frames using page tables.",
      },
    ],
  };
}

function sampleVerdict(): Omit<ReviewVerdict, "provider"> {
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
    evidence_ids: ["ev-ostep-paging-1"],
    issues: [],
    decision: "approve",
  };
}

describe("M8a CLI ProviderExecutionTransport (gemini -> codex -> claude)", () => {
  afterEach(() => {
    spawnMock.mockReset();
    vi.useRealTimers();
  });

  it("defines strict NeurOs pool priority order and exact CLI command specs", () => {
    expect(CLI_PROVIDER_PRIORITY).toEqual(["gemini_free_api", "codex_cli", "claude_code"]);
    expect(CLI_PROVIDER_COMMANDS.gemini_free_api).toEqual({
      command: "gemini",
      args: ["-p", "", "--output-format", "text"],
    });
    expect(CLI_PROVIDER_COMMANDS.codex_cli).toEqual({
      command: "codex",
      args: ["exec", "--skip-git-repo-check", "-"],
    });
    expect(CLI_PROVIDER_COMMANDS.claude_code).toEqual({
      command: "claude",
      args: ["-p", "--output-format", "text", "--max-turns", "1"],
    });
  });

  it("G03: blocks real outbound CLI execution by default in test environments without spawning", async () => {
    const transport = createCliProviderTransport();
    expect(transport.isSimulated).toBe(false);

    await expect(transport.draftArticle("gemini_free_api", sampleBrief())).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ProviderUnavailableError &&
        err.reasonCode === "OUTBOUND_TRANSPORT_BLOCKED_IN_TEST",
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("invokes gemini, codex, and claude with exact args, writes prompt to stdin, and validates drafted articles", async () => {
    const brief = sampleBrief();
    const validArticle = await new MockAuthorProvider().draftArticle(brief);
    const transport = new CliProviderTransport({ isSimulated: true });

    for (const provider of CLI_PROVIDER_PRIORITY) {
      const fake = createFakeChild();
      spawnMock.mockReturnValueOnce(fake.child);

      const promise = transport.draftArticle(provider, brief);
      fake.stdout.end(JSON.stringify(validArticle));
      fake.emitClose(0);

      const result = await promise;
      expect(result.title).toBe(validArticle.title);
      expect(result.sources[0]?.evidence_id).toBe("ev-ostep-paging-1");
      expect(fake.stdinData()).toContain("brief-m8a-1");

      const expected = CLI_PROVIDER_COMMANDS[provider];
      expect(spawnMock).toHaveBeenLastCalledWith(
        expected.command,
        [...expected.args],
        expect.objectContaining({ stdio: ["pipe", "pipe", "pipe"] }),
      );
    }
  });

  it("parses and validates strict ReviewVerdict JSON and binds executing provider", async () => {
    const brief = sampleBrief();
    const validArticle = await new MockAuthorProvider().draftArticle(brief);
    const transport = new CliProviderTransport({ isSimulated: true });

    const fake = createFakeChild();
    spawnMock.mockReturnValueOnce(fake.child);

    const promise = transport.reviewArticle("claude_code", validArticle, brief.sources);
    fake.stdout.end(JSON.stringify(sampleVerdict()));
    fake.emitClose(0);

    const verdict = await promise;
    expect(verdict.provider).toBe("claude_code");
    expect(verdict.total_score).toBe(91);
    expect(verdict.decision).toBe("approve");
  });

  it("rejects prose-wrapped non-JSON output and schema-invalid article payloads as transient errors", async () => {
    const brief = sampleBrief();
    const transport = new CliProviderTransport({ isSimulated: true });

    // Prose-wrapped JSON must fail strict parsing
    const proseFake = createFakeChild();
    spawnMock.mockReturnValueOnce(proseFake.child);
    const prosePromise = transport.draftArticle("gemini_free_api", brief);
    proseFake.stdout.end("Here is the JSON:\n```json\n{\"schema_version\":1}\n```");
    proseFake.emitClose(0);

    await expect(prosePromise).rejects.toSatisfy(
      (err: unknown) => err instanceof ProviderTransportError && err.kind === "transient",
    );

    // Valid JSON that fails validateArticlePayload must throw transient ProviderTransportError
    const invalidSchemaFake = createFakeChild();
    spawnMock.mockReturnValueOnce(invalidSchemaFake.child);
    const invalidSchemaPromise = transport.draftArticle("codex_cli", brief);
    invalidSchemaFake.stdout.end(JSON.stringify({ schema_version: 1, title: "Incomplete" }));
    invalidSchemaFake.emitClose(0);

    await expect(invalidSchemaPromise).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ProviderTransportError &&
        err.kind === "transient" &&
        err.message.includes("schema-invalid article"),
    );
  });

  it("classifies quota/rate_limit, auth_failure (with S03 secret redaction), billing_ambiguity, and transient errors", async () => {
    const brief = sampleBrief();
    const transport = new CliProviderTransport({ isSimulated: true });

    // 1. Quota / rate_limit with Retry-After extraction
    const quotaFake = createFakeChild();
    spawnMock.mockReturnValueOnce(quotaFake.child);
    const quotaPromise = transport.draftArticle("gemini_free_api", brief);
    quotaFake.stderr.end("Error 429 RESOURCE_EXHAUSTED: quota exceeded. Retry-After: 45");
    quotaFake.emitClose(1);

    await expect(quotaPromise).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ProviderTransportError &&
        err.kind === "rate_limit" &&
        err.retryAfterSeconds === 45,
    );

    // 2. Auth failure with secrets redacted per S03
    const authFake = createFakeChild();
    spawnMock.mockReturnValueOnce(authFake.child);
    const secretOpenAi = "sk-secret1234567890abcdef";
    const secretGemini = "AIzaSyA1234567890123456789012345";
    const authPromise = transport.draftArticle("codex_cli", brief);
    authFake.stderr.end(
      `401 Unauthorized: Bearer ${secretOpenAi} and key ${secretGemini} rejected`,
    );
    authFake.emitClose(1);

    await expect(authPromise).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof ProviderTransportError)) return false;
      expect(err.kind).toBe("auth_failure");
      expect(err.message).not.toContain(secretOpenAi);
      expect(err.message).not.toContain(secretGemini);
      expect(err.message).toContain(REDACTED_VALUE);
      return true;
    });

    // 3. Billing ambiguity
    const billingFake = createFakeChild();
    spawnMock.mockReturnValueOnce(billingFake.child);
    const billingPromise = transport.draftArticle("gemini_free_api", brief);
    billingFake.stderr.end("402 Payment Required: paid tier billing required");
    billingFake.emitClose(1);

    await expect(billingPromise).rejects.toSatisfy(
      (err: unknown) => err instanceof ProviderTransportError && err.kind === "billing_ambiguity",
    );

    // 4. Spawn ENOENT error -> transient
    const spawnErrFake = createFakeChild();
    spawnMock.mockReturnValueOnce(spawnErrFake.child);
    const spawnErrPromise = transport.draftArticle("claude_code", brief);
    spawnErrFake.emitError(new Error("spawn claude ENOENT"));

    await expect(spawnErrPromise).rejects.toSatisfy(
      (err: unknown) => err instanceof ProviderTransportError && err.kind === "transient",
    );
  });

  it("kills hung CLI processes on timeout and throws transient ProviderTransportError", async () => {
    vi.useFakeTimers();
    const brief = sampleBrief();
    const transport = new CliProviderTransport({ isSimulated: true, timeoutMs: 250 });

    const hungFake = createFakeChild();
    spawnMock.mockReturnValueOnce(hungFake.child);

    const promise = transport.draftArticle("gemini_free_api", brief);
    const assertion = expect(promise).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ProviderTransportError &&
        err.kind === "transient" &&
        err.message.includes("timed out"),
    );

    await vi.advanceTimersByTimeAsync(300);
    await assertion;
    expect(hungFake.kill).toHaveBeenCalledWith("SIGTERM");
  });
});
