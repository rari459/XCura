import crypto from "node:crypto";

import { HARD_LIMITS, type XcuraConfig } from "@/lib/config/schema";
import type { DbClient } from "@/lib/db/types";
import { getLocalDay } from "@/lib/feed/calendar";
import type { EditorialBrief, SourceEvidence } from "@/lib/providers/types";
import type { ArticleCategory, ArticleFormat } from "@/lib/schemas/article";
import { CURATED_SOURCE_CATALOG } from "@/lib/sources/catalog";

export interface DiscoveryTopicCandidate {
  id: string;
  domain: string;
  title: string;
  objective: string;
  angle: string;
  sourceUrl: string;
  sourceTitle: string;
}

export interface PlannerOptions {
  userId?: string;
  now?: Date;
  maxBatchSize?: number;
  allowFreshnessGapOverride?: boolean;
  discoveryCandidates?: readonly DiscoveryTopicCandidate[];
  defaultSourcesByDomain?: Readonly<Record<string, readonly SourceEvidence[]>>;
}

export interface PlannedBriefRecord {
  briefKey: string;
  brief: EditorialBrief;
  priorityScore: number;
  reason: string;
}

export interface EditorialPlanResult {
  generationDay: string;
  unseenReserveCount: number;
  unseenReserveTarget: number;
  remainingDailyCap: number;
  stoppedReason: "reserve_target_satisfied" | "daily_cap_reached" | "no_eligible_candidates" | null;
  categorySupply: Record<ArticleCategory, number>;
  domainSupply: Record<string, number>;
  planned: PlannedBriefRecord[];
}

const DEFAULT_DISCOVERY_CANDIDATES: readonly DiscoveryTopicCandidate[] = [
  {
    id: "disc-fusion-confinement",
    domain: "energy_physics",
    title: "High-field superconducting magnets in compact tokamaks",
    objective: "Explain how higher magnetic field strength shrinks plasma confinement volume and its engineering limits",
    angle: "frontier-evidence-and-limits",
    sourceUrl: "https://arxiv.org/abs/2401.00001",
    sourceTitle: "arXiv Compact Tokamak Confinement Review",
  },
  {
    id: "disc-jwst-exoplanet",
    domain: "astronomy",
    title: "Transmission spectroscopy of sub-Neptune atmospheres",
    objective: "Interpret how transit light curves constrain atmospheric molecular species and error bars",
    angle: "frontier-evidence-and-limits",
    sourceUrl: "https://science.nasa.gov/mission/webb/",
    sourceTitle: "NASA Science JWST Spectroscopy Overview",
  },
  {
    id: "disc-crispr-base-editing",
    domain: "biology",
    title: "Base editing versus prime editing precision trade-offs",
    objective: "Compare bystander edit risk and delivery constraints between base and prime editors",
    angle: "frontier-evidence-and-limits",
    sourceUrl: "https://pubmed.ncbi.nlm.nih.gov/",
    sourceTitle: "PubMed Precision Genome Editing Review",
  },
];

export function buildBriefTupleKey(params: {
  conceptId: string | null;
  objective: string;
  depthLevel: number;
  angle: string;
}): string {
  const raw = [
    params.conceptId ?? "discovery",
    params.objective.trim().toLowerCase().replace(/\s+/g, " "),
    String(params.depthLevel),
    params.angle.trim().toLowerCase(),
  ].join("::");
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 32);
}

function defaultSourceForCategory(
  category: ArticleCategory,
  conceptId: string,
  title: string,
): SourceEvidence {
  const root =
    category === "discovery"
      ? CURATED_SOURCE_CATALOG.find((c) => c.id === "arxiv") ?? CURATED_SOURCE_CATALOG[0]!
      : CURATED_SOURCE_CATALOG.find((c) => c.id === "ostep") ?? CURATED_SOURCE_CATALOG[0]!;

  const evidenceHash = crypto
    .createHash("sha256")
    .update(`${root.baseUrl}|${conceptId}|${title}`, "utf8")
    .digest("hex")
    .slice(0, 16);

  return {
    id: "s1",
    url: root.baseUrl,
    title: root.name,
    section: title,
    evidence_id: `ev-${evidenceHash}`,
    excerpt: `Verified reference material covering ${title} (${root.publisher}).`,
  };
}

/**
 * Deterministic Editorial Inventory Planner (G07):
 * - Compares eligible unseen reserve by category & domain against `config.unseen_reserve_target` (300).
 * - Stops new generation when target is satisfied (unless `allowFreshnessGapOverride` is explicitly set).
 * - Prioritizes category/domain shortages, missing concept prerequisites & depths, due mastery reviews,
 *   and fresh discovery topics.
 * - Deduplicates `(concept, objective, depth, angle)` tuples and respects remaining daily cap (`<=25`).
 */
export async function planEditorialBriefs(
  db: DbClient,
  config: XcuraConfig,
  options: PlannerOptions = {},
): Promise<EditorialPlanResult> {
  const now = options.now ?? new Date();
  const generationDay = getLocalDay(now, config.timezone);
  const dailyCap = Math.min(config.daily_new_briefs_max, HARD_LIMITS.MAX_DAILY_NEW_BRIEFS);

  // 1. Check remaining daily cap in generation_days
  const capRes = await db.query<{ briefs_started: number }>(
    `SELECT briefs_started FROM generation_days WHERE day = $1`,
    [generationDay],
  );
  const startedToday = Number(capRes.rows[0]?.briefs_started ?? 0);
  const remainingDailyCap = Math.max(0, dailyCap - startedToday);

  // 2. Count eligible unseen reserve (published articles not yet exposed to userId, or all published if global)
  const unseenQuery = options.userId
    ? `SELECT a.id, a.category, a.domain, a.concept_id, r.payload
       FROM articles a
       JOIN revisions r ON r.id = a.current_revision
       LEFT JOIN reading_state rs
         ON rs.article_id = a.id AND rs.user_id = $1
       WHERE a.status = 'published'
         AND rs.first_exposed_at IS NULL`
    : `SELECT a.id, a.category, a.domain, a.concept_id, r.payload
       FROM articles a
       JOIN revisions r ON r.id = a.current_revision
       WHERE a.status = 'published'`;

  const unseenRes = await db.query<{
    id: string;
    category: ArticleCategory;
    domain: string;
    concept_id: string | null;
    payload: Record<string, unknown>;
  }>(unseenQuery, options.userId ? [options.userId] : []);

  const categorySupply: Record<ArticleCategory, number> = {
    cs_fundamentals: 0,
    cs_applied: 0,
    discovery: 0,
  };
  const domainSupply: Record<string, number> = {};
  const coveredConceptDepths = new Map<string, Set<number>>();
  const existingTuples = new Set<string>();

  for (const row of unseenRes.rows) {
    categorySupply[row.category] = (categorySupply[row.category] ?? 0) + 1;
    domainSupply[row.domain] = (domainSupply[row.domain] ?? 0) + 1;

    const depth = typeof row.payload?.depth_level === "number" ? row.payload.depth_level : 2;
    if (row.concept_id) {
      const depths = coveredConceptDepths.get(row.concept_id) ?? new Set<number>();
      depths.add(depth);
      coveredConceptDepths.set(row.concept_id, depths);
    }

    const objectives = Array.isArray(row.payload?.learning_objectives)
      ? row.payload.learning_objectives.map(String)
      : [];
    for (const obj of objectives) {
      existingTuples.add(
        buildBriefTupleKey({
          conceptId: row.concept_id,
          objective: obj,
          depthLevel: depth,
          angle: "core-mechanism",
        }),
      );
    }
  }

  // Also include all existing non-rejected jobs & all published articles for tuple deduplication
  const existingJobsRes = await db.query<{ brief_key: string; brief: Record<string, unknown> }>(
    `SELECT brief_key, brief FROM jobs WHERE status <> 'rejected'`,
  );
  const existingBriefKeys = new Set<string>();
  for (const row of existingJobsRes.rows) {
    existingBriefKeys.add(row.brief_key);
    const b = row.brief ?? {};
    const conceptId = typeof b.primary_concept === "string" ? b.primary_concept : null;
    const depthLevel = typeof b.depth_level === "number" ? b.depth_level : 2;
    const angle = typeof b.angle === "string" ? b.angle : "core-mechanism";
    const objectives = Array.isArray(b.learning_objectives) ? b.learning_objectives.map(String) : [];
    for (const obj of objectives) {
      existingTuples.add(buildBriefTupleKey({ conceptId, objective: obj, depthLevel, angle }));
    }
  }

  const unseenReserveCount = unseenRes.rows.length;
  const unseenReserveTarget = config.unseen_reserve_target;

  if (remainingDailyCap <= 0) {
    return {
      generationDay,
      unseenReserveCount,
      unseenReserveTarget,
      remainingDailyCap: 0,
      stoppedReason: "daily_cap_reached",
      categorySupply,
      domainSupply,
      planned: [],
    };
  }

  if (unseenReserveCount >= unseenReserveTarget && !options.allowFreshnessGapOverride) {
    return {
      generationDay,
      unseenReserveCount,
      unseenReserveTarget,
      remainingDailyCap,
      stoppedReason: "reserve_target_satisfied",
      categorySupply,
      domainSupply,
      planned: [],
    };
  }

  const deficit =
    unseenReserveCount >= unseenReserveTarget
      ? 1 // explicit freshness/coverage gap override allows bounded 1-item refresh within cap
      : unseenReserveTarget - unseenReserveCount;
  const targetBatchSize = Math.min(
    remainingDailyCap,
    deficit,
    options.maxBatchSize ?? remainingDailyCap,
  );

  // 3. Load concepts, prerequisites, and due mastery reviews
  const [conceptsRes, edgesRes, dueMasteryRes] = await Promise.all([
    db.query<{
      id: string;
      domain: string;
      title: string;
      classification: "fundamental" | "applied";
      metadata: Record<string, unknown>;
    }>("SELECT id, domain, title, classification, metadata FROM concepts ORDER BY id ASC"),
    db.query<{ from_id: string; to_id: string }>(
      "SELECT from_id, to_id FROM concept_edges WHERE kind = 'prerequisite'",
    ),
    options.userId
      ? db.query<{ concept_id: string }>(
          "SELECT concept_id FROM mastery WHERE user_id = $1 AND due_at IS NOT NULL AND due_at <= $2",
          [options.userId, now.toISOString()],
        )
      : db.query<{ concept_id: string }>(
          "SELECT DISTINCT concept_id FROM mastery WHERE due_at IS NOT NULL AND due_at <= $1",
          [now.toISOString()],
        ),
  ]);

  const dueConceptSet = new Set(dueMasteryRes.rows.map((r) => r.concept_id));
  const dependentsCount = new Map<string, number>();
  for (const edge of edgesRes.rows) {
    dependentsCount.set(edge.from_id, (dependentsCount.get(edge.from_id) ?? 0) + 1);
  }

  // Target category counts from config shares
  const targetCsTotal = unseenReserveTarget * config.cs_share;
  const targetByCategory: Record<ArticleCategory, number> = {
    cs_fundamentals: targetCsTotal * config.fundamentals_within_cs,
    cs_applied: targetCsTotal * (1 - config.fundamentals_within_cs),
    discovery: unseenReserveTarget * (1 - config.cs_share),
  };

  const domainWeightSum = Math.max(
    1e-6,
    Object.values(config.domain_weights).reduce((acc, w) => acc + w, 0),
  );

  // Build scored candidates
  interface ScoredCandidate {
    briefKey: string;
    brief: EditorialBrief;
    priorityScore: number;
    reason: string;
  }

  const candidates: ScoredCandidate[] = [];

  for (const concept of conceptsRes.rows) {
    const category: ArticleCategory =
      concept.classification === "fundamental" ? "cs_fundamentals" : "cs_applied";
    const meta = concept.metadata ?? {};
    const depths: number[] =
      Array.isArray(meta.content_depths) && meta.content_depths.length > 0
        ? meta.content_depths.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 5)
        : [2];
    const objectives: string[] =
      Array.isArray(meta.learning_objectives) && meta.learning_objectives.length > 0
        ? meta.learning_objectives.map(String)
        : [`Explain ${concept.title} with a concrete mechanism and engineering trade-off`];

    const coveredDepths = coveredConceptDepths.get(concept.id) ?? new Set<number>();
    const chosenDepth = depths.find((d) => !coveredDepths.has(d)) ?? depths[0] ?? 2;
    const objective = objectives[0] ?? `Explain ${concept.title}`;
    const angle = coveredDepths.has(chosenDepth) ? "applied-tradeoffs" : "core-mechanism";

    const tupleKey = buildBriefTupleKey({
      conceptId: concept.id,
      objective,
      depthLevel: chosenDepth,
      angle,
    });
    if (existingTuples.has(tupleKey) || existingBriefKeys.has(tupleKey)) {
      continue;
    }

    const catTarget = Math.max(1, targetByCategory[category]);
    const catShortage = Math.max(0, (catTarget - (categorySupply[category] ?? 0)) / catTarget);

    const domWeight =
      (config.domain_weights as Record<string, number>)[concept.domain] ?? 0.05;
    const domTarget = Math.max(1, targetCsTotal * (domWeight / domainWeightSum));
    const domShortage = Math.max(0, (domTarget - (domainSupply[concept.domain] ?? 0)) / domTarget);

    const isUncovered = coveredDepths.size === 0;
    const prereqUnlocks = dependentsCount.get(concept.id) ?? 0;
    const isDueReview = dueConceptSet.has(concept.id);

    const priorityScore =
      catShortage * 40 +
      domShortage * 35 +
      (isUncovered ? 15 : 0) +
      Math.min(10, prereqUnlocks * 2) +
      (isDueReview ? 12 : 0);

    const reasons: string[] = [];
    if (domShortage > 0.5) reasons.push(`domain_shortage:${concept.domain}`);
    if (catShortage > 0.5) reasons.push(`category_shortage:${category}`);
    if (isUncovered) reasons.push("missing_concept_depth");
    if (prereqUnlocks > 0) reasons.push("prerequisite_foundation");
    if (isDueReview) reasons.push("due_mastery_review");

    const domainSources = options.defaultSourcesByDomain?.[concept.domain];
    const sources: SourceEvidence[] =
      domainSources && domainSources.length > 0
        ? [...domainSources]
        : [defaultSourceForCategory(category, concept.id, concept.title)];

    const format: ArticleFormat =
      category === "cs_fundamentals" ? "visual_explainer" : "engineering_case_study";

    candidates.push({
      briefKey: tupleKey,
      priorityScore,
      reason: reasons.join(",") || "reserve_fill",
      brief: {
        brief_id: `brief-${tupleKey.slice(0, 12)}`,
        category,
        domain: concept.domain,
        primary_concept: concept.id,
        related_concepts: [],
        format,
        difficulty: Math.min(5, Math.max(1, chosenDepth)),
        depth_level: chosenDepth,
        learning_objectives: [objective],
        angle,
        sources,
      },
    });
  }

  // Add discovery candidates
  const discoveryCandidates = options.discoveryCandidates ?? DEFAULT_DISCOVERY_CANDIDATES;
  const discTarget = Math.max(1, targetByCategory.discovery);
  const discShortage = Math.max(0, (discTarget - (categorySupply.discovery ?? 0)) / discTarget);

  for (const disc of discoveryCandidates) {
    const tupleKey = buildBriefTupleKey({
      conceptId: null,
      objective: disc.objective,
      depthLevel: 2,
      angle: disc.angle,
    });
    if (existingTuples.has(tupleKey) || existingBriefKeys.has(tupleKey)) {
      continue;
    }

    const evHash = crypto
      .createHash("sha256")
      .update(`${disc.sourceUrl}|${disc.id}`, "utf8")
      .digest("hex")
      .slice(0, 16);

    candidates.push({
      briefKey: tupleKey,
      priorityScore: discShortage * 45 + (options.allowFreshnessGapOverride ? 25 : 5),
      reason: discShortage > 0.5 ? "category_shortage:discovery" : "fresh_discovery",
      brief: {
        brief_id: `brief-${tupleKey.slice(0, 12)}`,
        category: "discovery",
        domain: disc.domain,
        primary_concept: null,
        related_concepts: [],
        format: "frontier_discovery",
        difficulty: 2,
        depth_level: 2,
        learning_objectives: [disc.objective],
        angle: disc.angle,
        sources: [
          {
            id: "s1",
            url: disc.sourceUrl,
            title: disc.sourceTitle,
            section: disc.title,
            evidence_id: `ev-${evHash}`,
            excerpt: `Verified frontier discovery summary for ${disc.title}.`,
          },
        ],
      },
    });
  }

  // Sort deterministically by priorityScore descending, then briefKey ascending
  candidates.sort((a, b) => {
    if (b.priorityScore !== a.priorityScore) {
      return b.priorityScore - a.priorityScore;
    }
    return a.briefKey.localeCompare(b.briefKey);
  });

  // Greedily pick top candidates while balancing domain shortages across the batch
  const planned: PlannedBriefRecord[] = [];
  const chosenTuples = new Set<string>();
  const batchDomainCounts = new Map<string, number>();

  while (planned.length < targetBatchSize && candidates.length > 0) {
    let bestIdx = 0;
    let bestAdjusted = -Infinity;

    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i];
      if (!c || chosenTuples.has(c.briefKey)) continue;
      const alreadyInBatch = batchDomainCounts.get(c.brief.domain) ?? 0;
      const adjusted = c.priorityScore - alreadyInBatch * 12;
      if (adjusted > bestAdjusted) {
        bestAdjusted = adjusted;
        bestIdx = i;
      }
    }

    const picked = candidates.splice(bestIdx, 1)[0];
    if (!picked || chosenTuples.has(picked.briefKey)) continue;

    chosenTuples.add(picked.briefKey);
    batchDomainCounts.set(
      picked.brief.domain,
      (batchDomainCounts.get(picked.brief.domain) ?? 0) + 1,
    );
    planned.push(picked);
  }

  return {
    generationDay,
    unseenReserveCount,
    unseenReserveTarget,
    remainingDailyCap,
    stoppedReason: planned.length === 0 ? "no_eligible_candidates" : null,
    categorySupply,
    domainSupply,
    planned,
  };
}
