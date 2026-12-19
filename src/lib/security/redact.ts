/**
 * S03 — Credential & secret redaction utilities.
 * Ensures passwords, password hashes, session tokens, API keys, and connection strings
 * are never serialized into API responses, error payloads, or structured logs.
 */

const SENSITIVE_KEY_PATTERN =
  /(password|passwd|secret|token|authorization|cookie|api[_-]?key|credential|database_url|connection_string|private_key|salt)/i;

const SENSITIVE_VALUE_PATTERNS: readonly RegExp[] = [
  /postgres(?:ql)?:\/\/[^\s"'`]+/gi,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /xcura_session=[^;\s]+/gi,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bscrypt\$[0-9a-f]+\$[0-9a-f]+\b/gi,
  /(?:api[_-]?key|x-api-key|access[_-]?token|refresh[_-]?token|client[_-]?secret)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{8,}["']?/gi,
];

export const REDACTED_VALUE = "[REDACTED]";

export function redactString(input: string): string {
  let output = input;
  for (const pattern of SENSITIVE_VALUE_PATTERNS) {
    output = output.replace(pattern, REDACTED_VALUE);
  }
  return output;
}

export function redactSensitiveData<T>(value: T, depth = 0): T {
  if (depth > 8 || value === null || value === undefined) {
    return value;
  }

  if (typeof value === "string") {
    return redactString(value) as unknown as T;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item, depth + 1)) as unknown as T;
  }

  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = REDACTED_VALUE;
      } else {
        out[key] = redactSensitiveData(val, depth + 1);
      }
    }
    return out as T;
  }

  return value;
}

export function formatSafeLog(event: string, fields: Record<string, unknown> = {}): string {
  const safe = redactSensitiveData({
    ts: new Date().toISOString(),
    event,
    ...fields,
  });
  return JSON.stringify(safe);
}
