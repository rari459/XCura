import { ApiError } from "./errors";

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

export function checkRateLimit(
  key: string,
  options: { maxRequests: number; windowMs: number; nowMs?: number },
): void {
  const now = options.nowMs ?? Date.now();
  const existing = buckets.get(key);
  if (!existing || existing.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + options.windowMs });
    return;
  }
  if (existing.count >= options.maxRequests) {
    const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
    throw new ApiError(429, "RATE_LIMITED", "Too many requests. Please try again shortly.", {
      retry_after_seconds: retryAfterSec,
    });
  }
  existing.count += 1;
}

export function resetRateLimits(): void {
  buckets.clear();
}
