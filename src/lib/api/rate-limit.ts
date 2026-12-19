import { ApiError } from "./errors";

interface Bucket {
  count: number;
  resetAt: number;
}

export const DEFAULT_RATE_LIMIT_PRUNE_THRESHOLD = 1024;
const buckets = new Map<string, Bucket>();

export function pruneExpiredRateLimits(nowMs: number = Date.now()): number {
  let removed = 0;
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= nowMs) {
      buckets.delete(key);
      removed += 1;
    }
  }
  return removed;
}

export function getRateLimitBucketCount(): number {
  return buckets.size;
}

export function checkRateLimit(
  key: string,
  options: { maxRequests: number; windowMs: number; nowMs?: number; pruneThreshold?: number },
): void {
  const now = options.nowMs ?? Date.now();
  const pruneThreshold = Math.max(1, options.pruneThreshold ?? DEFAULT_RATE_LIMIT_PRUNE_THRESHOLD);

  if (buckets.size >= pruneThreshold) {
    pruneExpiredRateLimits(now);
    if (buckets.size >= pruneThreshold) {
      const excess = buckets.size - pruneThreshold + 1;
      let evicted = 0;
      for (const oldKey of buckets.keys()) {
        if (oldKey === key) continue;
        buckets.delete(oldKey);
        evicted += 1;
        if (evicted >= excess) break;
      }
    }
  }

  const existing = buckets.get(key);
  if (!existing || existing.resetAt <= now) {
    buckets.delete(key);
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
