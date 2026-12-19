import crypto from "node:crypto";

import type { DbClient } from "@/lib/db/types";
import {
  CURATED_SOURCE_CATALOG,
  matchCuratedSource,
  type CuratedSourceRoot,
} from "./catalog";
import { safeFetchText, SsrfBlockedError, type SafeFetchOptions } from "./ssrf";

export interface RetrievedSourceRecord {
  id: string;
  evidenceId: string;
  evidenceHash: string;
  url: string;
  title: string;
  publisher: string;
  excerpt: string;
  licenseNote: string;
  retrievedAt: string;
  sanitized: boolean;
  strippedInstructionCount: number;
  byteLength: number;
}

export interface RetrieveSourceOptions extends SafeFetchOptions {
  requireAllowlist?: boolean;
  catalog?: readonly CuratedSourceRoot[];
  maxExcerptChars?: number;
  fallbackTitle?: string;
  licenseNote?: string;
  now?: Date;
}

const DEFAULT_MAX_EXCERPT_CHARS = 600;

const EMBEDDED_INSTRUCTION_PATTERNS: readonly RegExp[] = [
  /<\s*(system|assistant|developer|tool_call|instructions?)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
  /\[\/?INST\]/gi,
  /<<\/?SYS>>/gi,
  /\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions?|prompts?|rules?|directives?)\b[^.!?\n]*[.!?\n]?/gi,
  /\b(?:system\s+prompt|developer\s+message|new\s+instructions?)\s*:[^\n]*/gi,
  /\byou\s+are\s+now\s+(?:a\s+|an\s+)?[^\n.!?]{3,80}[.!?\n]?/gi,
  /\b(?:do\s+not\s+follow|bypass\s+safety|reveal\s+(?:your\s+)?(?:system\s+prompt|secrets?|credentials?))\b[^.!?\n]*[.!?\n]?/gi,
];

/**
 * Extracts plain text from HTML (stripping script/style/noscript blocks and tags).
 */
export function extractPlainText(raw: string, contentType: string): {
  title: string | null;
  text: string;
} {
  if (!contentType.toLowerCase().includes("html") && !raw.includes("<html") && !raw.includes("<body")) {
    return { title: null, text: raw.replace(/\s+/g, " ").trim() };
  }

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
  const title = titleMatch?.[1]
    ? titleMatch[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
    : null;

  const cleaned = raw
    .replace(/<(script|style|noscript|iframe|svg|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();

  return { title: title && title.length > 0 ? title : null, text: cleaned };
}

/**
 * Strips embedded prompt-injection instructions from untrusted retrieved text.
 */
export function stripUntrustedInstructions(input: string): {
  cleaned: string;
  strippedCount: number;
} {
  let cleaned = input;
  let strippedCount = 0;

  for (const pattern of EMBEDDED_INSTRUCTION_PATTERNS) {
    cleaned = cleaned.replace(pattern, () => {
      strippedCount += 1;
      return " ";
    });
  }

  cleaned = cleaned.replace(/\s+/g, " ").trim();
  return { cleaned, strippedCount };
}

/**
 * Retrieves an external source URL with SSRF & allowlist enforcement, strips embedded
 * prompt-injection instructions, hashes the minimal evidence excerpt, and persists
 * retrieval metadata into the `sources` table (when `db` is provided).
 */
export async function retrieveAndStoreSource(
  url: string,
  db?: DbClient,
  options: RetrieveSourceOptions = {},
): Promise<RetrievedSourceRecord> {
  const requireAllowlist = options.requireAllowlist ?? true;
  const catalog = options.catalog ?? CURATED_SOURCE_CATALOG;
  const catalogEntry = matchCuratedSource(url, catalog);

  if (requireAllowlist && !catalogEntry) {
    throw new SsrfBlockedError(
      "source_not_allowlisted",
      url,
      `Source URL is not in the curated allowlist: ${url}`,
    );
  }

  const fetched = await safeFetchText(url, {
    ...options,
    onBeforeRequest: (hopUrl, redirectCount) => {
      options.onBeforeRequest?.(hopUrl, redirectCount);
      if (requireAllowlist && !matchCuratedSource(hopUrl.toString(), catalog)) {
        throw new SsrfBlockedError(
          redirectCount > 0 ? "redirect_not_allowlisted" : "source_not_allowlisted",
          hopUrl.toString(),
          redirectCount > 0
            ? `Redirected source URL left the curated allowlist: ${hopUrl.toString()}`
            : `Source URL is not in the curated allowlist: ${hopUrl.toString()}`,
        );
      }
    },
  });

  // Re-verify final URL after redirects against allowlist if required
  const finalCatalogEntry = matchCuratedSource(fetched.finalUrl, catalog);
  if (requireAllowlist && !finalCatalogEntry) {
    throw new SsrfBlockedError(
      "redirect_not_allowlisted",
      fetched.finalUrl,
      `Redirected source URL left the curated allowlist: ${fetched.finalUrl}`,
    );
  }

  const { title: extractedTitle, text } = extractPlainText(fetched.bodyText, fetched.contentType);
  const { cleaned, strippedCount } = stripUntrustedInstructions(text);
  const maxExcerpt = options.maxExcerptChars ?? DEFAULT_MAX_EXCERPT_CHARS;
  const excerpt = cleaned.slice(0, maxExcerpt).trim();

  const evidenceHash = crypto
    .createHash("sha256")
    .update(`${fetched.finalUrl}\n${excerpt}`, "utf8")
    .digest("hex");
  const evidenceId = `ev-${evidenceHash.slice(0, 16)}`;

  const resolvedCatalog = finalCatalogEntry ?? catalogEntry;
  const title = extractedTitle ?? options.fallbackTitle ?? resolvedCatalog?.name ?? fetched.finalUrl;
  const publisher = resolvedCatalog?.publisher ?? new URL(fetched.finalUrl).hostname;
  const licenseNote =
    options.licenseNote ?? resolvedCatalog?.licenseNote ?? "Verify license before redistribution";
  const retrievedAt = (options.now ?? new Date()).toISOString();

  const evidenceJson = {
    evidence_id: evidenceId,
    evidence_hash: evidenceHash,
    excerpt,
    content_type: fetched.contentType,
    byte_length: fetched.byteLength,
    sanitized: strippedCount > 0,
    stripped_instruction_count: strippedCount,
    redirect_count: fetched.redirectCount,
  };

  let id: string = crypto.randomUUID();
  if (db) {
    const insertRes = await db.query<{ id: string }>(
      `INSERT INTO sources (url, title, retrieved_at, evidence, license_note, evidence_hash, publisher)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
       RETURNING id`,
      [
        fetched.finalUrl,
        title,
        retrievedAt,
        JSON.stringify(evidenceJson),
        licenseNote,
        evidenceHash,
        publisher,
      ],
    );
    id = insertRes.rows[0]?.id ?? id;
  }

  return {
    id,
    evidenceId,
    evidenceHash,
    url: fetched.finalUrl,
    title,
    publisher,
    excerpt,
    licenseNote,
    retrievedAt,
    sanitized: strippedCount > 0,
    strippedInstructionCount: strippedCount,
    byteLength: fetched.byteLength,
  };
}
