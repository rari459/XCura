/**
 * Safe data-only sanitization helpers (S02 XSS protection).
 * React escapes all text nodes automatically; these helpers guard URLs and unknown JSON values.
 */

export function asSafeString(value: unknown, fallback: string = ""): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return fallback;
}

export function asSafeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => asSafeString(item)).filter((item) => item.length > 0);
}

/**
 * Only allow relative local asset paths ("/...") or "https://" URLs for licensed images.
 * Rejects "javascript:", "data:", "vbscript:", protocol-relative "//", and insecure "http:".
 */
export function isSafeImageUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return !/[\s"'<>]/.test(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Only allow "https://" URLs for external source links.
 */
export function isSafeExternalUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}
