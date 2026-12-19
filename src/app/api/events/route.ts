import { NextResponse } from "next/server";
import { z } from "zod";

const eventSchema = z.object({
  event_id: z.string().min(1).max(128),
  article_id: z.string().min(1).max(128),
  revision_id: z.string().min(1).max(128),
  type: z.enum([
    "save",
    "unsave",
    "like",
    "unlike",
    "slide_view",
    "assessment_answer",
  ]),
  slide_index: z.number().int().min(0).max(50).optional(),
  selected_option: z.number().int().min(0).max(10).optional(),
  client_at: z.string().min(1).max(64),
});

// Bounded in-memory idempotency set for M1 standalone mode (persisted in DB in M2)
const seenEventIds = new Set<string>();
const MAX_TRACKED_EVENTS = 2000;

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON payload" }, { status: 400 });
  }

  const parsed = eventSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: "Invalid event schema", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const { event_id } = parsed.data;
  const deduplicated = seenEventIds.has(event_id);
  if (!deduplicated) {
    if (seenEventIds.size >= MAX_TRACKED_EVENTS) {
      seenEventIds.clear();
    }
    seenEventIds.add(event_id);
  }

  return NextResponse.json(
    {
      ok: true,
      event_id,
      deduplicated,
      allocated_offline_slots: 0,
    },
    { status: 200 },
  );
}
