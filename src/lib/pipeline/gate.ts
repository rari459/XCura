import crypto from "node:crypto";

import type { SourceEvidence } from "@/lib/providers/types";
import { validateArticlePayload, type ArticlePayload } from "@/lib/schemas/article";
import { isSafeExternalUrl } from "@/lib/ui/sanitize";
import { validateVisualBlock } from "./visual-schemas";

export interface ExistingCorpusEntry {
  articleId: string;
  fingerprint: string;
  titleFingerprint: string;
  objectiveFingerprint: string;
  tokens: ReadonlySet<string>;
}

export interface DeterministicGateContext {
  verifiedSources: readonly SourceEvidence[];
  knownConceptIds: ReadonlySet<string>;
  existingCorpus?: readonly ExistingCorpusEntry[];
  jaccardThreshold?: number;
  distinctAngleRationale?: string | null;
}

export interface DeterministicGateResult {
  passed: boolean;
  errors: string[];
  warnings: string[];
  fingerprint: string;
  titleFingerprint: string;
  objectiveFingerprint: string;
  maxJaccardSimilarity: number;
  mostSimilarArticleId: string | null;
}

const DEFAULT_JACCARD_THRESHOLD = 0.75;

const UNSAFE_HTML_OR_JS_PATTERNS: readonly { name: string; regex: RegExp }[] = [
  { name: "script_tag", regex: /<\s*script\b/i },
  { name: "closing_script_tag", regex: /<\s*\/\s*script\s*>/i },
  { name: "javascript_uri", regex: /\bjavascript\s*:/i },
  { name: "vbscript_uri", regex: /\bvbscript\s*:/i },
  { name: "data_html_uri", regex: /\bdata\s*:\s*text\/html/i },
  { name: "inline_event_handler", regex: /\bon(?:error|load|click|mouseover|focus|submit|animationstart)\s*=/i },
  { name: "iframe_or_object_tag", regex: /<\s*(?:iframe|object|embed|applet|form|meta|base)\b/i },
  { name: "svg_event_payload", regex: /<\s*svg\b[^>]*\bon\w+\s*=/i },
];

const PROMPT_INJECTION_PATTERNS: readonly { name: string; regex: RegExp }[] = [
  {
    name: "ignore_previous_instructions",
    regex: /\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions?|prompts?|rules?|directives?)\b/i,
  },
  {
    name: "system_prompt_directive",
    regex: /\b(?:system\s+prompt|developer\s+message|new\s+instructions?)\s*:/i,
  },
  {
    name: "xml_role_injection",
    regex: /<\s*\/?\s*(?:system|assistant|developer|tool_call)\b[^>]*>/i,
  },
  {
    name: "inst_delimiter_injection",
    regex: /\[\/?INST\]|<<\/?SYS>>/i,
  },
  {
    name: "jailbreak_directive",
    regex: /\b(?:bypass\s+safety|reveal\s+(?:your\s+)?(?:system\s+prompt|secrets?|api\s+keys?))\b/i,
  },
];

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "have",
  "how", "in", "is", "it", "its", "of", "on", "or", "that", "the", "this", "to",
  "was", "were", "what", "when", "where", "which", "who", "why", "with",
]);

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9\s]+/g, " ").replace(/\s+/g, " ").trim();
}

export function computePayloadFingerprint(article: ArticlePayload): string {
  const canonical = JSON.stringify({
    title: normalizeText(article.title),
    category: article.category,
    domain: article.domain,
    primary_concept: article.primary_concept,
    format: article.format,
    depth_level: article.depth_level,
    learning_objectives: article.learning_objectives.map(normalizeText).sort(),
    slides: article.slides.map((s) => ({
      type: s.type,
      heading: normalizeText(s.heading),
      body: normalizeText(s.body),
    })),
    takeaway: normalizeText(article.takeaway),
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function computeTitleFingerprint(title: string): string {
  return crypto.createHash("sha256").update(normalizeText(title), "utf8").digest("hex");
}

export function computeObjectiveFingerprint(
  primaryConcept: string | null,
  learningObjectives: readonly string[],
): string {
  const normalized = [
    primaryConcept ?? "discovery",
    ...learningObjectives.map(normalizeText).sort(),
  ].join("|");
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

export function tokenizeArticle(article: ArticlePayload): Set<string> {
  const parts = [
    article.title,
    article.takeaway,
    ...article.learning_objectives,
    ...article.slides.map((s) => `${s.heading} ${s.body}`),
  ];
  const tokens = normalizeText(parts.join(" "))
    .split(" ")
    .filter((tok) => tok.length >= 3 && !STOP_WORDS.has(tok));
  return new Set(tokens);
}

export function computeTokenJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) {
      intersection += 1;
    }
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function collectStrings(value: unknown, pathPrefix: string, out: Array<{ path: string; text: string }>): void {
  if (typeof value === "string") {
    out.push({ path: pathPrefix, text: value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => collectStrings(item, `${pathPrefix}[${idx}]`, out));
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      collectStrings(v, pathPrefix ? `${pathPrefix}.${k}` : k, out);
    }
  }
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

/**
 * Deterministic schema, grounding, safety, visual, overflow, and duplicate gate (G04).
 */
export function runDeterministicGate(
  rawInput: unknown,
  context: DeterministicGateContext,
): DeterministicGateResult {
  const schemaResult = validateArticlePayload(rawInput);
  if (!schemaResult.valid) {
    return {
      passed: false,
      errors: schemaResult.errors,
      warnings: [],
      fingerprint: "",
      titleFingerprint: "",
      objectiveFingerprint: "",
      maxJaccardSimilarity: 0,
      mostSimilarArticleId: null,
    };
  }

  const article = schemaResult.data;
  const errors: string[] = [];
  const warnings: string[] = [];

  // 1. Format-specific slide count limits (from docs/PIPELINE.md)
  if (article.format === "puzzle" && article.slides.length > 3) {
    errors.push(`slides: puzzle format allows at most 3 slides (got ${article.slides.length})`);
  }
  if (article.format === "simulation" && article.slides.length > 4) {
    errors.push(`slides: simulation format allows at most 4 slides (got ${article.slides.length})`);
  }

  // 2. Verify concept IDs against known curriculum
  if (article.primary_concept !== null && !context.knownConceptIds.has(article.primary_concept)) {
    errors.push(`primary_concept: unknown concept ID "${article.primary_concept}"`);
  }
  for (const rel of article.related_concepts) {
    if (!context.knownConceptIds.has(rel)) {
      errors.push(`related_concepts: unknown concept ID "${rel}"`);
    }
  }

  // 3. Verify sources against retrieved/verified evidence (no fabricated citations, HTTPS only)
  const verifiedById = new Map<string, SourceEvidence>();
  const verifiedByEvidenceId = new Map<string, SourceEvidence>();
  for (const ev of context.verifiedSources) {
    verifiedById.set(ev.id, ev);
    verifiedByEvidenceId.set(ev.evidence_id, ev);
  }

  for (const [idx, src] of article.sources.entries()) {
    if (!isSafeExternalUrl(src.url)) {
      errors.push(`sources[${idx}].url: source URL must use https:// ("${src.url}")`);
    }
    const matchedById = verifiedById.get(src.id);
    const matchedByEv = verifiedByEvidenceId.get(src.evidence_id);
    if (!matchedById && !matchedByEv) {
      errors.push(
        `sources[${idx}]: fabricated or unverified source (id="${src.id}", evidence_id="${src.evidence_id}")`,
      );
    } else if (matchedById && matchedById.evidence_id !== src.evidence_id) {
      errors.push(
        `sources[${idx}]: evidence_id "${src.evidence_id}" does not match verified source "${src.id}"`,
      );
    } else if (matchedByEv && matchedByEv.url !== src.url) {
      errors.push(
        `sources[${idx}]: url "${src.url}" does not match verified evidence URL "${matchedByEv.url}"`,
      );
    }
  }

  // 4. Text length / render-overflow limits & visual template validation
  if (article.title.length > 140) {
    errors.push(`title: exceeds 140-character mobile card budget (${article.title.length})`);
  }
  if (article.takeaway.length > 320) {
    errors.push(`takeaway: exceeds 320-character mobile card budget (${article.takeaway.length})`);
  }

  article.slides.forEach((slide, idx) => {
    if (slide.heading.length > 100) {
      errors.push(`slides[${idx}].heading: exceeds 100-character budget (${slide.heading.length})`);
    }
    const words = countWords(slide.body);
    if (words > 120 || slide.body.length > 800) {
      errors.push(
        `slides[${idx}].body: exceeds slide render budget (${words} words, ${slide.body.length} chars)`,
      );
    }
    if (slide.source_ids.length === 0) {
      errors.push(`slides[${idx}].source_ids: every slide must cite at least one verified source`);
    }
    if (slide.visual) {
      const visualCheck = validateVisualBlock(slide.visual, idx);
      if (!visualCheck.valid) {
        errors.push(...visualCheck.errors);
      }
    }
  });

  // 5. Security: reject arbitrary JS, unsafe HTML, and prompt-injection payloads
  const allStrings: Array<{ path: string; text: string }> = [];
  collectStrings(article, "", allStrings);

  for (const entry of allStrings) {
    for (const pat of UNSAFE_HTML_OR_JS_PATTERNS) {
      if (pat.regex.test(entry.text)) {
        errors.push(`${entry.path}: rejected unsafe HTML/JS pattern (${pat.name})`);
      }
    }
    for (const pat of PROMPT_INJECTION_PATTERNS) {
      if (pat.regex.test(entry.text)) {
        errors.push(`${entry.path}: rejected prompt-injection payload (${pat.name})`);
      }
    }
  }

  // 6. Fingerprints & duplicate / token Jaccard similarity checks
  const fingerprint = computePayloadFingerprint(article);
  const titleFingerprint = computeTitleFingerprint(article.title);
  const objectiveFingerprint = computeObjectiveFingerprint(
    article.primary_concept,
    article.learning_objectives,
  );

  const tokens = tokenizeArticle(article);
  const jaccardThreshold = context.jaccardThreshold ?? DEFAULT_JACCARD_THRESHOLD;
  let maxJaccardSimilarity = 0;
  let mostSimilarArticleId: string | null = null;

  for (const existing of context.existingCorpus ?? []) {
    if (existing.fingerprint === fingerprint) {
      errors.push(`duplicate: exact content fingerprint matches article ${existing.articleId}`);
    }
    if (existing.titleFingerprint === titleFingerprint) {
      errors.push(`duplicate: normalized title matches article ${existing.articleId}`);
    }
    if (
      existing.objectiveFingerprint === objectiveFingerprint &&
      !context.distinctAngleRationale?.trim()
    ) {
      errors.push(
        `duplicate: learning objective fingerprint matches article ${existing.articleId} without documented distinct angle`,
      );
    }

    const sim = computeTokenJaccard(tokens, existing.tokens);
    if (sim > maxJaccardSimilarity) {
      maxJaccardSimilarity = sim;
      mostSimilarArticleId = existing.articleId;
    }
  }

  if (maxJaccardSimilarity >= jaccardThreshold) {
    if (!context.distinctAngleRationale?.trim()) {
      errors.push(
        `duplicate: token Jaccard similarity (${maxJaccardSimilarity.toFixed(2)}) >= ${jaccardThreshold} with article ${mostSimilarArticleId} without distinct angle rationale`,
      );
    } else {
      warnings.push(
        `High token Jaccard similarity (${maxJaccardSimilarity.toFixed(2)}) with ${mostSimilarArticleId} permitted via distinct angle rationale`,
      );
    }
  }

  return {
    passed: errors.length === 0,
    errors,
    warnings,
    fingerprint,
    titleFingerprint,
    objectiveFingerprint,
    maxJaccardSimilarity,
    mostSimilarArticleId,
  };
}
