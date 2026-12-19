import type { ReviewVerdict, SourceEvidence } from "@/lib/providers/types";
import { PIPELINE_LIMITS, REVIEW_RUBRIC_MAX } from "./types";

export interface EvaluatedReviewOutcome {
  approved: boolean;
  disposition: "approve" | "revise" | "reject";
  computedScore: number;
  reasons: string[];
}

/**
 * Deterministically validates an independent reviewer's verdict against the XCura rubric:
 * - accuracy <= 30, grounding <= 20, educational_value <= 20, clarity <= 15, visuals <= 10, originality <= 5
 * - total >= 85 and zero hard failures
 * - reviewer must be independent from author provider
 * - reviewer must cite verified evidence IDs
 */
export function evaluateReviewVerdict(
  verdict: ReviewVerdict,
  options: {
    authorProviderId: string;
    verifiedSources: readonly SourceEvidence[];
  },
): EvaluatedReviewOutcome {
  const reasons: string[] = [];

  if (verdict.provider === options.authorProviderId) {
    reasons.push(
      `Reviewer provider "${verdict.provider}" is not independent from author "${options.authorProviderId}"`,
    );
  }

  const s = verdict.scores;
  const checkBound = (name: keyof typeof REVIEW_RUBRIC_MAX, value: number): void => {
    const max = REVIEW_RUBRIC_MAX[name];
    if (!Number.isFinite(value) || value < 0 || value > max) {
      reasons.push(`Rubric component "${name}" out of bounds [0, ${max}] (got ${value})`);
    }
  };

  checkBound("accuracy", s.accuracy);
  checkBound("grounding", s.grounding);
  checkBound("educational_value", s.educational_value);
  checkBound("clarity", s.clarity);
  checkBound("visuals", s.visuals);
  checkBound("originality", s.originality);

  const computedScore =
    s.accuracy +
    s.grounding +
    s.educational_value +
    s.clarity +
    s.visuals +
    s.originality;

  if (verdict.hard_failures.length > 0) {
    reasons.push(`Reviewer hard failures: ${verdict.hard_failures.join("; ")}`);
  }

  const verifiedEvidenceIds = new Set(options.verifiedSources.map((src) => src.evidence_id));
  if (verdict.evidence_ids.length === 0) {
    reasons.push("Reviewer verdict must cite at least one verified evidence_id");
  } else {
    for (const evId of verdict.evidence_ids) {
      if (!verifiedEvidenceIds.has(evId)) {
        reasons.push(`Reviewer cited unknown evidence_id "${evId}"`);
      }
    }
  }

  if (reasons.length > 0 || verdict.decision === "reject") {
    return {
      approved: false,
      disposition: "reject",
      computedScore,
      reasons: reasons.length > 0 ? reasons : ["Reviewer rejected article"],
    };
  }

  if (computedScore < PIPELINE_LIMITS.MIN_REVIEW_APPROVAL_SCORE || verdict.decision === "revise") {
    return {
      approved: false,
      disposition: "revise",
      computedScore,
      reasons:
        computedScore < PIPELINE_LIMITS.MIN_REVIEW_APPROVAL_SCORE
          ? [`Score ${computedScore} is below approval threshold (${PIPELINE_LIMITS.MIN_REVIEW_APPROVAL_SCORE})`]
          : ["Reviewer requested revision"],
    };
  }

  return {
    approved: true,
    disposition: "approve",
    computedScore,
    reasons: [],
  };
}
