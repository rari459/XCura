import crypto from "node:crypto";

import type { CsDomain } from "@/lib/config/schema";
import type { ArticleCategory, ArticlePayload } from "@/lib/schemas/article";
import { computeAllocationPreview, CS_DOMAIN_LABELS } from "@/lib/ui/preferences";
import type { ReasonCode, UserPreferences } from "@/lib/ui/types";

export interface CandidateArticle {
  articleId: string;
  revisionId: string;
  revisionVersion: number;
  category: ArticleCategory;
  domain: string;
  conceptId: string | null;
  qualityScore: number | null; // 0..100
  firstPublishedAt: Date | null;
  payload: ArticlePayload;
  /** Whether user has meaningfully completed this article */
  completed: boolean;
  /** Whether user was exposed to this article before */
  exposed: boolean;
  /** Whether concept was exposed within last 48 hours */
  recentConceptExposure48h: boolean;
  /** Mastery evidence level 0..5 for primary concept (null if no concept) */
  evidenceLevel: number | null;
  /** Prerequisite readiness 0..1 (default 0.5 for unknown, 1.0 if no prereqs) */
  prerequisiteReadiness: number;
  /** Interview relevance 0..1 (default 0.5) */
  interviewRelevance: number;
  /** User EWMA interest 0..1 for this domain (default 0.5) */
  domainInterest: number;
  /** Adjacency score 0..1 for discovery items (default 0.5) */
  discoveryAdjacency: number;
  /** True if concept is due for spaced reinforcement review */
  isDueReinforcement: boolean;
  /** Overdue days (positive if due_at <= now) */
  overdueDays: number;
  /** Prior assessment failures for this concept */
  priorFailures: number;
}

export interface CommittedSlotSummary {
  position: number;
  articleId: string;
  category: ArticleCategory;
  domain: string;
  reinforcement: boolean;
}

export interface SelectedSlot {
  position: number;
  articleId: string;
  revisionId: string;
  category: ArticleCategory;
  domain: string;
  reinforcement: boolean;
  score: number;
  reasonCodes: ReasonCode[];
  whyThisPost: string;
}

export interface SlotSelectionInput {
  userId: string;
  day: string;
  preferences: UserPreferences;
  dailyMax: number;
  existingSlots: readonly CommittedSlotSummary[];
  targetEndPosition: number;
  candidates: readonly CandidateArticle[];
  now: Date;
}

export interface SlotSelectionResult {
  selected: SelectedSlot[];
  shortage: string | null;
}

export function deterministicTieBreak(userId: string, day: string, articleId: string): number {
  const hash = crypto
    .createHash("sha256")
    .update(`${userId}:${day}:${articleId}`, "utf8")
    .digest();
  // Read first 48 bits as a uniform float in [0, 1)
  const hi = hash.readUInt32BE(0);
  const lo = hash.readUInt16BE(4);
  return (hi * 65536 + lo) / 281474976710656;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, value));
}

export function isStandaloneAssessmentArticle(payload: ArticlePayload): boolean {
  if (payload.slides.length > 0 && payload.slides.every((s) => s.type === "assessment")) {
    return true;
  }
  return payload.format === "puzzle" && Boolean(payload.assessment) && payload.slides.length <= 2;
}

export function isCandidateEligibleForFeed(
  candidate: CandidateArticle,
  preferences: UserPreferences,
  alreadyAssignedIds: ReadonlySet<string>,
): boolean {
  if (alreadyAssignedIds.has(candidate.articleId)) {
    return false;
  }

  // F10: assessment-disabled removes standalone assessment posts
  if (!preferences.assessments && isStandaloneAssessmentArticle(candidate.payload)) {
    return false;
  }

  // Previously meaningfully read excluded unless eligible due reinforcement
  if (candidate.completed && !candidate.isDueReinforcement) {
    return false;
  }

  if (candidate.category === "discovery") {
    return preferences.cs_share < 1;
  }

  // CS categories require cs_share > 0 and non-zero domain weight
  if (preferences.cs_share <= 0) {
    return false;
  }
  if (candidate.category === "cs_fundamentals" && preferences.fundamentals_within_cs <= 0) {
    return false;
  }
  if (candidate.category === "cs_applied" && preferences.fundamentals_within_cs >= 1) {
    return false;
  }

  const domainWeight = preferences.domain_weights[candidate.domain as CsDomain];
  if (domainWeight === undefined || domainWeight <= 0) {
    return false;
  }

  return true;
}

export interface ScoreBreakdown {
  score: number;
  components: Record<string, number>;
}

/**
 * CS score per docs/DESIGN.md:
 * 0.25 knowledge_gap + 0.20 prerequisite_readiness + 0.20 interview_relevance
 * + 0.15 quality + 0.10 novelty + 0.10 interest
 * with 48h concept repetition penalty.
 */
export function computeCsScore(candidate: CandidateArticle): ScoreBreakdown {
  const knowledgeGap =
    candidate.evidenceLevel === null ? 0.5 : clamp01(1 - candidate.evidenceLevel / 5);
  const prerequisiteReadiness = clamp01(candidate.prerequisiteReadiness);
  const interviewRelevance = clamp01(candidate.interviewRelevance);
  const quality = candidate.qualityScore === null ? 0.5 : clamp01(candidate.qualityScore / 100);
  const novelty = candidate.exposed ? 0.3 : 1.0;
  const interest = clamp01(candidate.domainInterest);

  const components = {
    knowledge_gap: 0.25 * knowledgeGap,
    prerequisite_ready: 0.2 * prerequisiteReadiness,
    interview_priority: 0.2 * interviewRelevance,
    quality: 0.15 * quality,
    novelty: 0.1 * novelty,
    interest: 0.1 * interest,
  };

  let rawScore =
    components.knowledge_gap +
    components.prerequisite_ready +
    components.interview_priority +
    components.quality +
    components.novelty +
    components.interest;

  // Penalize rapid repetition of the same concept within 48h unless explicit due review
  if (candidate.recentConceptExposure48h && !candidate.isDueReinforcement) {
    rawScore = Math.max(0, rawScore * 0.35);
  }

  return { score: rawScore, components };
}

/**
 * Discovery score per docs/DESIGN.md:
 * 0.30 interest + 0.25 freshness + 0.20 quality + 0.15 adjacency + 0.10 novelty
 */
export function computeDiscoveryScore(candidate: CandidateArticle, now: Date): ScoreBreakdown {
  const interest = clamp01(candidate.domainInterest);
  let freshness = 0.5;
  if (candidate.firstPublishedAt) {
    const ageDays = Math.max(
      0,
      (now.getTime() - candidate.firstPublishedAt.getTime()) / (1000 * 60 * 60 * 24),
    );
    freshness = clamp01(Math.exp(-ageDays / 30));
  }
  const quality = candidate.qualityScore === null ? 0.5 : clamp01(candidate.qualityScore / 100);
  const adjacency = clamp01(candidate.discoveryAdjacency);
  const novelty = candidate.exposed ? 0.35 : 1.0;

  const components = {
    interest: 0.3 * interest,
    frontier_freshness: 0.25 * freshness,
    quality: 0.2 * quality,
    adjacent_discovery: 0.15 * adjacency,
    novelty: 0.1 * novelty,
  };

  const score =
    components.interest +
    components.frontier_freshness +
    components.quality +
    components.adjacent_discovery +
    components.novelty;

  return { score, components };
}

/**
 * Due reinforcement ranked separately by overdue interval and prior errors.
 */
export function computeReinforcementScore(candidate: CandidateArticle): ScoreBreakdown {
  const overdueTerm = clamp01(Math.max(0, candidate.overdueDays) / 14);
  const errorTerm = clamp01(candidate.priorFailures / 3);
  const score = 0.65 * overdueTerm + 0.35 * errorTerm;
  return {
    score,
    components: {
      due_review: score,
    },
  };
}

export function buildReasonCodesAndSummary(
  candidate: CandidateArticle,
  isReinforcement: boolean,
  breakdown: ScoreBreakdown,
): { reasonCodes: ReasonCode[]; whyThisPost: string } {
  const domainLabel =
    CS_DOMAIN_LABELS[candidate.domain as CsDomain] ?? candidate.domain.replace(/_/g, " ");

  if (isReinforcement) {
    const codes: ReasonCode[] = [
      {
        code: "due_review",
        label: "Due spaced review",
        weight: Number(Math.max(0.1, breakdown.score).toFixed(3)),
      },
      {
        code: "domain_weight",
        label: `${domainLabel} priority`,
        weight: 0.2,
      },
    ];
    return {
      reasonCodes: codes,
      whyThisPost: `Scheduled as a due spaced-repetition review in ${domainLabel} based on your overdue interval and prior quiz evidence.`,
    };
  }

  const mapped: ReasonCode[] = [];
  if (candidate.category === "discovery") {
    if ((breakdown.components.frontier_freshness ?? 0) > 0) {
      mapped.push({
        code: "frontier_freshness",
        label: "Recent frontier result",
        weight: Number((breakdown.components.frontier_freshness ?? 0).toFixed(3)),
      });
    }
    if ((breakdown.components.adjacent_discovery ?? 0) > 0) {
      mapped.push({
        code: "adjacent_discovery",
        label: "Adjacent discipline",
        weight: Number((breakdown.components.adjacent_discovery ?? 0).toFixed(3)),
      });
    }
    mapped.push({
      code: "domain_weight",
      label: `${domainLabel} discovery`,
      weight: Number((breakdown.components.interest ?? 0.15).toFixed(3)),
    });
  } else {
    mapped.push(
      {
        code: "knowledge_gap",
        label: "Knowledge gap",
        weight: Number((breakdown.components.knowledge_gap ?? 0).toFixed(3)),
      },
      {
        code: "prerequisite_ready",
        label: "Prerequisites ready",
        weight: Number((breakdown.components.prerequisite_ready ?? 0).toFixed(3)),
      },
      {
        code: "interview_priority",
        label: "Interview relevance",
        weight: Number((breakdown.components.interview_priority ?? 0).toFixed(3)),
      },
    );
  }

  mapped.sort((a, b) => b.weight - a.weight);
  const top = mapped.slice(0, 3);
  const primary = top[0];
  const secondary = top[1];

  const whyThisPost = secondary
    ? `Ranked in ${domainLabel} primarily for ${primary!.label.toLowerCase()} and ${secondary.label.toLowerCase()}.`
    : `Ranked in ${domainLabel} primarily for ${primary?.label.toLowerCase() ?? "topic alignment"}.`;

  return { reasonCodes: top, whyThisPost };
}

function wouldExceedConsecutiveDomain(
  recentDomains: readonly string[],
  domain: string,
): boolean {
  const len = recentDomains.length;
  return len >= 2 && recentDomains[len - 1] === domain && recentDomains[len - 2] === domain;
}

/**
 * Deficit-schedules and selects slots for positions (existingSlots.length + 1 .. targetEndPosition).
 * Preserves all existing committed slots (F07) and never violates topic exclusions (F02, F03, F06).
 */
export function selectNextSlots(input: SlotSelectionInput): SlotSelectionResult {
  const { userId, day, preferences, dailyMax, existingSlots, candidates, now } = input;
  const clampedEnd = Math.min(dailyMax, input.targetEndPosition);
  if (clampedEnd <= existingSlots.length) {
    return { selected: [], shortage: null };
  }

  const allocation = computeAllocationPreview(preferences, dailyMax);
  const categoryTargets: Record<ArticleCategory, number> = {
    cs_fundamentals: allocation.csFundamentalsSlots,
    cs_applied: allocation.csAppliedSlots,
    discovery: allocation.discoverySlots,
  };
  const reinforcementTarget = allocation.reinforcementSlots;

  const assignedIds = new Set(existingSlots.map((s) => s.articleId));
  const categoryDelivered: Record<ArticleCategory, number> = {
    cs_fundamentals: 0,
    cs_applied: 0,
    discovery: 0,
  };
  const csDomainDelivered: Record<string, number> = {};
  let reinforcementDelivered = 0;
  const recentDomains: string[] = [];

  for (const slot of existingSlots) {
    categoryDelivered[slot.category] += 1;
    if (slot.category !== "discovery") {
      csDomainDelivered[slot.domain] = (csDomainDelivered[slot.domain] ?? 0) + 1;
    }
    if (slot.reinforcement) {
      reinforcementDelivered += 1;
    }
    recentDomains.push(slot.domain);
  }

  // Filter eligible candidates once
  const pool: CandidateArticle[] = candidates.filter((c) =>
    isCandidateEligibleForFeed(c, preferences, assignedIds),
  );

  // Precompute base scores & deterministic tie-breaks
  const scoredPool = pool.map((candidate) => {
    const tieBreak = deterministicTieBreak(userId, day, candidate.articleId);
    const normalBreakdown =
      candidate.category === "discovery"
        ? computeDiscoveryScore(candidate, now)
        : computeCsScore(candidate);
    const reinfBreakdown = candidate.isDueReinforcement
      ? computeReinforcementScore(candidate)
      : null;
    return {
      candidate,
      tieBreak,
      normalBreakdown,
      reinfBreakdown,
    };
  });

  const usedInBatch = new Set<string>();
  const selected: SelectedSlot[] = [];

  const categoryOrder: readonly ArticleCategory[] = [
    "cs_fundamentals",
    "cs_applied",
    "discovery",
  ];

  const totalNormalizedCsWeight = Object.values(allocation.domainShares).reduce(
    (sum, v) => sum + v,
    0,
  );

  for (let pos = existingSlots.length + 1; pos <= clampedEnd; pos += 1) {
    // Available categories that still have remaining quota and at least one unused candidate
    const availableCategories = categoryOrder.filter((cat) => {
      if (categoryDelivered[cat] >= categoryTargets[cat]) return false;
      return scoredPool.some(
        (item) => item.candidate.category === cat && !usedInBatch.has(item.candidate.articleId),
      );
    });

    if (availableCategories.length === 0) {
      break;
    }

    // Deficit scheduling: targetShare * pos - deliveredCount
    let chosenCategory = availableCategories[0]!;
    let bestDeficit = -Infinity;
    for (const cat of availableCategories) {
      const targetShare = dailyMax > 0 ? categoryTargets[cat] / dailyMax : 0;
      const deficit = targetShare * pos - categoryDelivered[cat];
      if (deficit > bestDeficit + 1e-9) {
        bestDeficit = deficit;
        chosenCategory = cat;
      }
    }

    // Check if reinforcement is due and should occupy this slot (counted inside category quota, preferably CS)
    const reinforcementDeficit =
      dailyMax > 0 ? (reinforcementTarget / dailyMax) * pos - reinforcementDelivered : 0;
    const dueCandidatesInCategory = scoredPool.filter(
      (item) =>
        item.candidate.category === chosenCategory &&
        item.candidate.isDueReinforcement &&
        !usedInBatch.has(item.candidate.articleId),
    );

    const pickReinforcement =
      reinforcementDelivered < reinforcementTarget &&
      dueCandidatesInCategory.length > 0 &&
      reinforcementDeficit > 1e-9 &&
      (chosenCategory !== "discovery" || preferences.cs_share <= 0);

    const categoryPool = pickReinforcement
      ? dueCandidatesInCategory
      : scoredPool.filter(
          (item) =>
            item.candidate.category === chosenCategory &&
            !usedInBatch.has(item.candidate.articleId) &&
            !item.candidate.completed,
        );

    // Fallback to due reinforcement if normal pool is exhausted in this category
    const effectivePool =
      categoryPool.length > 0
        ? categoryPool
        : dueCandidatesInCategory;

    if (effectivePool.length === 0) {
      break;
    }

    // Enforce max 2 consecutive same domain where feasible
    const nonConsecutivePool = effectivePool.filter(
      (item) => !wouldExceedConsecutiveDomain(recentDomains, item.candidate.domain),
    );
    const finalPool = nonConsecutivePool.length > 0 ? nonConsecutivePool : effectivePool;

    const csDeliveredTotal =
      categoryDelivered.cs_fundamentals + categoryDelivered.cs_applied + 1;

    // Sort candidates by score (+ soft domain deficit for CS) and deterministic tie-break
    finalPool.sort((a, b) => {
      const scoreA = pickReinforcement
        ? (a.reinfBreakdown?.score ?? 0)
        : a.normalBreakdown.score +
          (chosenCategory !== "discovery" && totalNormalizedCsWeight > 0
            ? 0.08 *
              Math.max(
                -1,
                Math.min(
                  1,
                  (allocation.domainShares[a.candidate.domain as CsDomain] ?? 0) *
                    csDeliveredTotal -
                    (csDomainDelivered[a.candidate.domain] ?? 0),
                ),
              )
            : 0);

      const scoreB = pickReinforcement
        ? (b.reinfBreakdown?.score ?? 0)
        : b.normalBreakdown.score +
          (chosenCategory !== "discovery" && totalNormalizedCsWeight > 0
            ? 0.08 *
              Math.max(
                -1,
                Math.min(
                  1,
                  (allocation.domainShares[b.candidate.domain as CsDomain] ?? 0) *
                    csDeliveredTotal -
                    (csDomainDelivered[b.candidate.domain] ?? 0),
                ),
              )
            : 0);

      if (Math.abs(scoreB - scoreA) > 1e-9) {
        return scoreB - scoreA;
      }
      return b.tieBreak - a.tieBreak;
    });

    const winner = finalPool[0]!;
    const isReinf = pickReinforcement || winner.candidate.completed;
    const breakdown = isReinf
      ? (winner.reinfBreakdown ?? winner.normalBreakdown)
      : winner.normalBreakdown;
    const { reasonCodes, whyThisPost } = buildReasonCodesAndSummary(
      winner.candidate,
      isReinf,
      breakdown,
    );

    selected.push({
      position: pos,
      articleId: winner.candidate.articleId,
      revisionId: winner.candidate.revisionId,
      category: winner.candidate.category,
      domain: winner.candidate.domain,
      reinforcement: isReinf,
      score: breakdown.score,
      reasonCodes,
      whyThisPost,
    });

    usedInBatch.add(winner.candidate.articleId);
    assignedIds.add(winner.candidate.articleId);
    categoryDelivered[winner.candidate.category] += 1;
    if (winner.candidate.category !== "discovery") {
      csDomainDelivered[winner.candidate.domain] =
        (csDomainDelivered[winner.candidate.domain] ?? 0) + 1;
    }
    if (isReinf) {
      reinforcementDelivered += 1;
    }
    recentDomains.push(winner.candidate.domain);
  }

  const totalCommittedAfter = existingSlots.length + selected.length;
  let shortage: string | null = null;
  if (totalCommittedAfter < clampedEnd) {
    const missing = clampedEnd - totalCommittedAfter;
    shortage = `Eligible inventory exhausted: ${missing} requested slot${missing === 1 ? "" : "s"} could not be filled without violating topic exclusions or duplicating articles.`;
  }

  return { selected, shortage };
}
