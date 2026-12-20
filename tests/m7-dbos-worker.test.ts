import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { getDbClient, resetDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { parseWorkerCliArgs, runWorkerCycle } from "@/worker";

const ROOT = process.cwd();

describe("M7b NeurOs DBOS Scheduled Worker & Deploy Contract", () => {
  afterEach(async () => {
    await resetDbClient();
  });

  it("parses --once and --require-postgres alongside --mock, --dry-run, and --max-jobs without breaking existing defaults", () => {
    expect(parseWorkerCliArgs(["--once", "--mock", "--dry-run"])).toEqual({
      once: true,
      mock: true,
      dryRun: true,
      forceSchedule: false,
      maxJobs: 3,
    });

    expect(parseWorkerCliArgs(["--once", "--require-postgres"])).toEqual({
      once: true,
      requirePostgres: true,
      mock: false,
      dryRun: false,
      forceSchedule: false,
      maxJobs: 3,
    });

    expect(parseWorkerCliArgs(["--once", "--max-jobs=5"])).toEqual({
      once: true,
      mock: false,
      dryRun: false,
      forceSchedule: false,
      maxJobs: 5,
    });

    expect(parseWorkerCliArgs(["--mock", "--dry-run", "--max-jobs=2"])).toEqual({
      mock: true,
      dryRun: true,
      forceSchedule: false,
      maxJobs: 2,
    });
  });

  it("fails closed when --require-postgres or XCURA_REQUIRE_POSTGRES=true is set without DATABASE_URL, while --once --mock --dry-run passes on PGlite", async () => {
    const prevDatabaseUrl = process.env.DATABASE_URL;
    const prevRequirePostgres = process.env.XCURA_REQUIRE_POSTGRES;
    delete process.env.DATABASE_URL;
    delete process.env.XCURA_REQUIRE_POSTGRES;

    try {
      await expect(
        runWorkerCycle({
          once: true,
          requirePostgres: true,
        }),
      ).rejects.toThrow(/DATABASE_URL is required/i);

      process.env.XCURA_REQUIRE_POSTGRES = "true";
      await expect(
        runWorkerCycle({
          once: true,
        }),
      ).rejects.toThrow(/DATABASE_URL is required/i);

      delete process.env.XCURA_REQUIRE_POSTGRES;
      const smokeSummary = await runWorkerCycle({
        once: true,
        mock: true,
        dryRun: true,
        maxJobs: 2,
        now: new Date("2026-12-20T22:00:00.000Z"),
      });
      expect(smokeSummary.status).toBe("ok");
      expect(smokeSummary.mode).toBe("dry_run_mock");
      expect(smokeSummary.dbEngine).toBe("pglite");
      expect(smokeSummary.paidInferenceBudgetUsd).toBe(0);
      expect(smokeSummary.paidFallback).toBe(false);
    } finally {
      if (prevDatabaseUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = prevDatabaseUrl;
      }
      if (prevRequirePostgres === undefined) {
        delete process.env.XCURA_REQUIRE_POSTGRES;
      } else {
        process.env.XCURA_REQUIRE_POSTGRES = prevRequirePostgres;
      }
    }
  });

  it("executes a single --once --mock --dry-run worker cycle deterministically under $0 paid inference", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const summary = await runWorkerCycle({
      db,
      once: true,
      mock: true,
      dryRun: true,
      maxJobs: 2,
      now: new Date("2026-12-20T22:00:00.000Z"),
    });

    expect(summary.status).toBe("ok");
    expect(summary.mode).toBe("dry_run_mock");
    expect(summary.dbReady).toBe(true);
    expect(summary.jobsProcessed).toBe(0);
    expect(summary.jobsPublished).toBe(0);
    expect(summary.paidInferenceBudgetUsd).toBe(0);
    expect(summary.paidFallback).toBe(false);
    expect(summary.errors).toEqual([]);
  });

  it("keeps neuros.yaml aligned with daily_content_pipeline contract 0.1 invariants", () => {
    const manifest = fs.readFileSync(path.join(ROOT, "neuros.yaml"), "utf8");

    expect(manifest).toContain('neuros: "0.1"');
    expect(manifest).toContain("daily_content_pipeline:");
    expect(manifest).toContain('run: "npm run worker:run"');
    expect(manifest).toContain('schedule: "30 0 * * *"');
    expect(manifest).toContain('timezone: "America/Los_Angeles"');
    expect(manifest).toContain('on_missed: "catch_up_one"');
  });

  it("ships hardened deploy/dbos-worker Dockerfile and compose.yaml with $0 paid inference and no secrets", () => {
    const dockerfilePath = path.join(ROOT, "deploy", "dbos-worker", "Dockerfile");
    const composePath = path.join(ROOT, "deploy", "dbos-worker", "compose.yaml");

    expect(fs.existsSync(dockerfilePath)).toBe(true);
    expect(fs.existsSync(composePath)).toBe(true);

    const dockerfile = fs.readFileSync(dockerfilePath, "utf8");
    const compose = fs.readFileSync(composePath, "utf8");

    // Dockerfile invariants
    expect(dockerfile).toContain("FROM node:22-bookworm-slim");
    expect(dockerfile).toContain("XCURA_PAID_INFERENCE_BUDGET_USD=0");
    expect(dockerfile).toContain("XCURA_PAID_FALLBACK=false");
    expect(dockerfile).toContain("XCURA_DAILY_NEW_BRIEFS_MAX=25");
    expect(dockerfile).toContain("XCURA_DAILY_FIRST_PUBLICATIONS_MAX=25");
    expect(dockerfile).toContain("USER node");
    expect(dockerfile).toContain('ENTRYPOINT ["npm", "run", "worker:run", "--"]');
    expect(dockerfile).toContain('CMD ["--once"]');

    // Compose invariants: Supabase runtime DATABASE_URL, $0 paid inference, smoke & scheduled targets
    expect(compose).toContain("XCURA_PAID_INFERENCE_BUDGET_USD: \"0\"");
    expect(compose).toContain("XCURA_PAID_FALLBACK: \"false\"");
    expect(compose).toContain("XCURA_DAILY_NEW_BRIEFS_MAX: \"25\"");
    expect(compose).toContain("XCURA_DAILY_FIRST_PUBLICATIONS_MAX: \"25\"");
    expect(compose).toContain("sslmode=require");
    expect(compose).toContain('["--once", "--mock", "--dry-run"]');
    expect(compose).toContain('["--once", "--require-postgres"]');
    expect(compose).toContain("npm run worker:run -- --once --require-postgres");
    expect(compose).toContain('XCURA_REQUIRE_POSTGRES: "true"');
    expect(compose).toContain("DATABASE_URL: ${DATABASE_URL:-}");
    expect(compose).not.toContain("${DATABASE_URL:?");
    expect(compose).toContain("xcura-dbos-worker:");
    expect(compose).toContain("xcura-dbos-worker-smoke:");
    expect(compose).toContain("xcura-dbos-worker-loop:");

    // No hardcoded credentials or connection strings with passwords
    expect(dockerfile).not.toMatch(/postgresql:\/\/[^<\s]+:[^<\s]+@/i);
    expect(compose).not.toMatch(/postgresql:\/\/[^<\s]+:[^<\s]+@/i);

    // Root .dockerignore hygiene for compose build context: ../..
    const dockerignorePath = path.join(ROOT, ".dockerignore");
    expect(fs.existsSync(dockerignorePath)).toBe(true);
    const dockerignoreLines = fs
      .readFileSync(dockerignorePath, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim());
    for (const requiredEntry of [
      ".git",
      "node_modules",
      ".next",
      ".env*",
      "playwright-report",
      "test-results",
      "coverage",
    ]) {
      expect(dockerignoreLines).toContain(requiredEntry);
    }
  });

  it("documents Supabase DATABASE_URL, $0 defaults, smoke test, and compose startup in docs/FIREBASE_DEPLOY.md", () => {
    const doc = fs.readFileSync(path.join(ROOT, "docs", "FIREBASE_DEPLOY.md"), "utf8");

    expect(doc).toContain("## 5. NeurOs DBOS Scheduled Worker");
    expect(doc).toContain("sslmode=require");
    expect(doc).toContain("XCURA_PAID_INFERENCE_BUDGET_USD=0");
    expect(doc).toContain("XCURA_PAID_FALLBACK=false");
    expect(doc).toContain("npm run worker:run -- --once --mock --dry-run");
    expect(doc).toContain("deploy/dbos-worker/compose.yaml");
  });
});
