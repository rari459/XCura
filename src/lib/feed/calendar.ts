import { isValidIanaTimezone } from "@/lib/config/schema";
import type { DbTxClient } from "@/lib/db";

export const DEFAULT_TIMEZONE = "America/Los_Angeles";

/**
 * Formats a Date into YYYY-MM-DD in the given IANA timezone (DST-safe).
 */
export function getLocalDay(now: Date, timezone: string): string {
  const safeTz = isValidIanaTimezone(timezone) ? timezone : DEFAULT_TIMEZONE;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: safeTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);

  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

export function normalizePgDate(value: string | Date): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return String(value).slice(0, 10);
}

export interface ResolvedFeedDay {
  day: string;
  timezone: string;
  isNewDay: boolean;
}

/**
 * Resolves the user's active feed day while enforcing two invariants:
 * 1. Timezone edits take effect on the NEXT rollover, not mid-day.
 * 2. Timezone hopping can never move the active feed day backward or reset daily counters.
 */
export async function resolveActiveFeedDay(
  tx: DbTxClient,
  userId: string,
  preferredTimezone: string,
  now: Date = new Date(),
): Promise<ResolvedFeedDay> {
  const safePreferredTz = isValidIanaTimezone(preferredTimezone)
    ? preferredTimezone
    : DEFAULT_TIMEZONE;

  const latestRes = await tx.query<{ day: string | Date; timezone: string }>(
    `SELECT day, timezone
     FROM feed_days
     WHERE user_id = $1
     ORDER BY day DESC
     LIMIT 1`,
    [userId],
  );

  const latest = latestRes.rows[0];
  if (latest) {
    const latestDay = normalizePgDate(latest.day);
    const dayInLockedTz = getLocalDay(now, latest.timezone);

    // Still on the same local calendar day under the locked timezone (or clock skew backward)
    if (dayInLockedTz <= latestDay) {
      return {
        day: latestDay,
        timezone: latest.timezone,
        isNewDay: false,
      };
    }

    // Old timezone has rolled over; apply the user's preferred timezone,
    // but never allow the day to move backward or re-open latestDay.
    const dayInPreferredTz = getLocalDay(now, safePreferredTz);
    if (dayInPreferredTz <= latestDay) {
      return {
        day: latestDay,
        timezone: latest.timezone,
        isNewDay: false,
      };
    }

    return {
      day: dayInPreferredTz,
      timezone: safePreferredTz,
      isNewDay: true,
    };
  }

  return {
    day: getLocalDay(now, safePreferredTz),
    timezone: safePreferredTz,
    isNewDay: true,
  };
}
