import { loadConfig } from "@/lib/config";
import { checkDbReadiness, createDbClient } from "@/lib/db";
import { loadSeedCurriculum } from "@/lib/fixtures";
import { createMockProviderSuite } from "@/lib/providers";

export interface WorkerRunSummary {
  status: "ok";
  mode: "dry_run_mock";
  dbReady: boolean;
  dbEngine: string;
  curriculumCount: number;
  plannedBriefs: number;
  paidInferenceBudgetUsd: 0;
  paidFallback: false;
}

export async function runWorkerCycle(): Promise<WorkerRunSummary> {
  const config = loadConfig();
  const db = createDbClient();
  try {
    const readiness = await checkDbReadiness(db);
    const curriculum = loadSeedCurriculum();
    const { planner } = createMockProviderSuite();

    const planned = await planner.planBriefs({
      available_brief_slots: Math.min(config.daily_new_briefs_max, 1),
      unseen_reserve_count: 0,
      unseen_reserve_target: config.unseen_reserve_target,
      candidate_concepts: curriculum.slice(0, 1).map((c) => ({
        id: c.id,
        domain: c.domain,
        title: c.title,
        classification: c.classification,
      })),
    });

    return {
      status: "ok",
      mode: "dry_run_mock",
      dbReady: readiness.ready,
      dbEngine: readiness.engine,
      curriculumCount: curriculum.length,
      plannedBriefs: planned.length,
      paidInferenceBudgetUsd: config.paid_inference_budget_usd,
      paidFallback: config.paid_fallback,
    };
  } finally {
    await db.close();
  }
}

if (require.main === module) {
  runWorkerCycle()
    .then((summary) => {
      process.stdout.write(JSON.stringify(summary) + "\n");
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : "Worker run failed";
      process.stderr.write(`Worker error: ${message}\n`);
      process.exitCode = 1;
    });
}
