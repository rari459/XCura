import { NextResponse } from "next/server";
import { z } from "zod";

import { ApiError, createRequestId, handleApiError } from "@/lib/api/errors";
import { requireAuth, setTransactionUserContext } from "@/lib/auth";
import { CS_DOMAINS, HARD_LIMITS, type CsDomain } from "@/lib/config/schema";
import { getDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { loadUserPreferences } from "@/lib/feed";
import {
  computeAllocationPreview,
  validateUserPreferences,
} from "@/lib/ui/preferences";
import type { UserPreferences } from "@/lib/ui/types";

const domainWeightsPatchSchema = z
  .object(
    Object.fromEntries(
      CS_DOMAINS.map((d) => [d, z.number().finite().min(0).max(1000).optional()]),
    ) as Record<CsDomain, z.ZodOptional<z.ZodNumber>>,
  )
  .strict();

const preferencesPatchSchema = z
  .object({
    version: z.number().int().min(1),
    cs_share: z.number().finite().min(0).max(1).optional(),
    fundamentals_within_cs: z.number().finite().min(0).max(1).optional(),
    reinforcement_share: z.number().finite().min(0).max(1).optional(),
    domain_weights: domainWeightsPatchSchema.optional(),
    difficulty: z.union([z.literal("adaptive"), z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).optional(),
    assessments: z.boolean().optional(),
    recommendation_explanations: z.boolean().optional(),
    timezone: z.string().min(1).max(64).optional(),
    theme: z.enum(["system", "light", "dark"]).optional(),
  })
  .strict();

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  try {
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });
    const auth = await requireAuth(request, db);

    const data = await db.transaction(async (tx) => {
      await setTransactionUserContext(tx, auth.userId);
      const loaded = await loadUserPreferences(tx, auth.userId);
      return {
        version: loaded.version,
        preferences: loaded.config,
        allocation: computeAllocationPreview(loaded.config, HARD_LIMITS.MAX_DAILY_FEED),
      };
    });

    return NextResponse.json(data, {
      status: 200,
      headers: {
        "cache-control": "private, no-store",
        "x-request-id": requestId,
      },
    });
  } catch (err) {
    return handleApiError(err, requestId);
  }
}

export async function PATCH(request: Request) {
  const requestId = createRequestId(request);
  try {
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });
    const auth = await requireAuth(request, db);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new ApiError(400, "VALIDATION_ERROR", "Invalid JSON payload.");
    }

    const parsed = preferencesPatchSchema.safeParse(body);
    if (!parsed.success) {
      throw new ApiError(400, "VALIDATION_ERROR", "Invalid preferences update payload.", {
        issues: parsed.error.issues,
      });
    }

    const patch = parsed.data;

    const updated = await db.transaction(async (tx) => {
      await setTransactionUserContext(tx, auth.userId);

      // Lock user preferences row for optimistic concurrency check
      const existingRes = await tx.query<{
        version: number;
        config: Partial<UserPreferences>;
      }>(
        `SELECT version, config
         FROM preferences
         WHERE user_id = $1
         FOR UPDATE`,
        [auth.userId],
      );

      const currentLoaded = await loadUserPreferences(tx, auth.userId);
      const currentVersion = existingRes.rows[0]?.version ?? currentLoaded.version;

      if (patch.version !== currentVersion) {
        throw new ApiError(
          409,
          "CONFLICT",
          `Preferences version mismatch: expected ${currentVersion}, received ${patch.version}.`,
          {
            current_version: currentVersion,
          },
        );
      }

      const merged: UserPreferences = {
        ...currentLoaded.config,
        ...(patch.cs_share !== undefined ? { cs_share: patch.cs_share } : {}),
        ...(patch.fundamentals_within_cs !== undefined
          ? { fundamentals_within_cs: patch.fundamentals_within_cs }
          : {}),
        ...(patch.reinforcement_share !== undefined
          ? { reinforcement_share: patch.reinforcement_share }
          : {}),
        ...(patch.difficulty !== undefined ? { difficulty: patch.difficulty } : {}),
        ...(patch.assessments !== undefined ? { assessments: patch.assessments } : {}),
        ...(patch.recommendation_explanations !== undefined
          ? { recommendation_explanations: patch.recommendation_explanations }
          : {}),
        ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
        ...(patch.theme !== undefined ? { theme: patch.theme } : {}),
        domain_weights: {
          ...currentLoaded.config.domain_weights,
          ...(patch.domain_weights ?? {}),
        },
      };

      const validation = validateUserPreferences(merged);
      if (!validation.valid) {
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          validation.errors[0] ?? "Invalid preferences configuration.",
          { errors: validation.errors },
        );
      }

      const nextVersion = currentVersion + 1;
      await tx.query(
        `INSERT INTO preferences (user_id, version, config, updated_at)
         VALUES ($1, $2, $3::jsonb, now())
         ON CONFLICT (user_id)
         DO UPDATE SET
           version = EXCLUDED.version,
           config = EXCLUDED.config,
           updated_at = now()`,
        [auth.userId, nextVersion, JSON.stringify(merged)],
      );

      // Update user's preferred timezone (takes effect on NEXT local-day rollover; never resets today's feed_days)
      if (patch.timezone !== undefined) {
        await tx.query("UPDATE app_users SET timezone = $2 WHERE id = $1", [
          auth.userId,
          merged.timezone,
        ]);
      }

      return {
        version: nextVersion,
        preferences: merged,
        allocation: computeAllocationPreview(merged, HARD_LIMITS.MAX_DAILY_FEED),
      };
    });

    return NextResponse.json(updated, {
      status: 200,
      headers: {
        "cache-control": "private, no-store",
        "x-request-id": requestId,
      },
    });
  } catch (err) {
    return handleApiError(err, requestId);
  }
}
