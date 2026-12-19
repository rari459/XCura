import { setTransactionUserContext, type AuthSession } from "@/lib/auth";
import type { DbClient } from "@/lib/db";
import type { MasteryEvidenceLevel } from "@/lib/ui/types";
import { evidenceLevelToLabel } from "./assessment";

export interface DomainProgressSummary {
  domain: string;
  total_concepts: number;
  counts: Record<MasteryEvidenceLevel, number>;
  due_reviews: number;
}

export interface ProgressResponse {
  totals: Record<MasteryEvidenceLevel, number>;
  total_concepts: number;
  due_reviews: number;
  by_domain: DomainProgressSummary[];
}

function emptyCounts(): Record<MasteryEvidenceLevel, number> {
  return {
    unseen: 0,
    exposed: 0,
    familiar: 0,
    understood: 0,
    retained: 0,
    applied: 0,
  };
}

export async function getUserProgress(
  db: DbClient,
  auth: AuthSession,
  now: Date = new Date(),
): Promise<ProgressResponse> {
  return db.transaction(async (tx) => {
    await setTransactionUserContext(tx, auth.userId);

    const res = await tx.query<{
      concept_id: string;
      domain: string;
      evidence_level: number | null;
      due_at: string | null;
    }>(
      `SELECT
         c.id AS concept_id,
         c.domain,
         m.evidence_level,
         m.due_at
       FROM concepts c
       LEFT JOIN mastery m ON m.concept_id = c.id AND m.user_id = $1
       ORDER BY c.domain ASC, c.id ASC`,
      [auth.userId],
    );

    const totals = emptyCounts();
    let totalDueReviews = 0;
    const domainMap = new Map<string, DomainProgressSummary>();

    for (const row of res.rows) {
      let summary = domainMap.get(row.domain);
      if (!summary) {
        summary = {
          domain: row.domain,
          total_concepts: 0,
          counts: emptyCounts(),
          due_reviews: 0,
        };
        domainMap.set(row.domain, summary);
      }

      const level = row.evidence_level ?? 0;
      const label = evidenceLevelToLabel(level);

      summary.total_concepts += 1;
      summary.counts[label] += 1;
      totals[label] += 1;

      if (row.due_at && new Date(row.due_at).getTime() <= now.getTime()) {
        summary.due_reviews += 1;
        totalDueReviews += 1;
      }
    }

    return {
      totals,
      total_concepts: res.rows.length,
      due_reviews: totalDueReviews,
      by_domain: Array.from(domainMap.values()),
    };
  });
}
