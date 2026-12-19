import { describe, expect, it, vi } from "vitest";

import { enqueueOfflineEvent, flushOfflineQueue } from "@/lib/ui/offline-queue";
import type { OfflineQueuedEvent } from "@/lib/ui/types";

function makeEvent(overrides: Partial<OfflineQueuedEvent>): OfflineQueuedEvent {
  return {
    event_id: "evt-1",
    article_id: "art-1",
    revision_id: "rev-1",
    type: "save",
    client_at: "2026-12-19T12:00:00Z",
    ...overrides,
  };
}

describe("M1 offline interaction queue", () => {
  it("deduplicates identical event_ids and collapses opposite save/unsave toggles", () => {
    let q: OfflineQueuedEvent[] = [];
    q = enqueueOfflineEvent(q, makeEvent({ event_id: "e1", type: "save" }));
    q = enqueueOfflineEvent(q, makeEvent({ event_id: "e1", type: "save" }));
    expect(q).toHaveLength(1);

    q = enqueueOfflineEvent(q, makeEvent({ event_id: "e2", type: "unsave" }));
    expect(q).toHaveLength(1);
    expect(q[0]?.type).toBe("unsave");
    expect(q[0]?.event_id).toBe("e2");
  });

  it("deduplicates repeated slide_view events for the same slide", () => {
    let q: OfflineQueuedEvent[] = [];
    q = enqueueOfflineEvent(q, makeEvent({ event_id: "s1", type: "slide_view", slide_index: 2 }));
    q = enqueueOfflineEvent(q, makeEvent({ event_id: "s2", type: "slide_view", slide_index: 2 }));
    expect(q).toHaveLength(1);
  });

  it("flushes queued events idempotently on reconnect and retains failed ones", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false });
    vi.stubGlobal("fetch", fetchMock);

    const queue = [
      makeEvent({ event_id: "e1", type: "save" }),
      makeEvent({ event_id: "e2", type: "like" }),
    ];

    const result = await flushOfflineQueue(queue, "/api/events");
    expect(result.flushedIds).toEqual(["e1"]);
    expect(result.remaining).toHaveLength(1);
    expect(result.remaining[0]?.event_id).toBe("e2");

    vi.unstubAllGlobals();
  });
});
