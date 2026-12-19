import type { OfflineQueuedEvent } from "./types";

export const OFFLINE_QUEUE_STORAGE_KEY = "xcura.m1.offline_queue.v1";

export function createClientEventId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `evt-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

/**
 * Enqueue an idempotent interaction without allocating any new offline feed slots.
 * Deduplicates by event_id and collapses opposite toggle pairs or duplicate same-target events.
 */
export function enqueueOfflineEvent(
  queue: readonly OfflineQueuedEvent[],
  nextEvent: OfflineQueuedEvent,
): OfflineQueuedEvent[] {
  if (queue.some((existing) => existing.event_id === nextEvent.event_id)) {
    return [...queue];
  }

  // Keep latest state for toggle actions on the same article so reconnect replay is minimal & idempotent
  if (nextEvent.type === "save" || nextEvent.type === "unsave") {
    const filtered = queue.filter(
      (item) =>
        !(
          item.article_id === nextEvent.article_id &&
          (item.type === "save" || item.type === "unsave")
        ),
    );
    return [...filtered, nextEvent];
  }

  if (nextEvent.type === "like" || nextEvent.type === "unlike") {
    const filtered = queue.filter(
      (item) =>
        !(
          item.article_id === nextEvent.article_id &&
          (item.type === "like" || item.type === "unlike")
        ),
    );
    return [...filtered, nextEvent];
  }

  if (nextEvent.type === "slide_view") {
    const duplicateSlide = queue.some(
      (item) =>
        item.article_id === nextEvent.article_id &&
        item.revision_id === nextEvent.revision_id &&
        item.type === "slide_view" &&
        item.slide_index === nextEvent.slide_index,
    );
    if (duplicateSlide) {
      return [...queue];
    }
  }

  return [...queue, nextEvent];
}

export function loadOfflineQueue(): OfflineQueuedEvent[] {
  if (typeof window === "undefined") {
    return [];
  }
  try {
    const raw = window.localStorage.getItem(OFFLINE_QUEUE_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is OfflineQueuedEvent =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as OfflineQueuedEvent).event_id === "string" &&
        typeof (item as OfflineQueuedEvent).article_id === "string" &&
        typeof (item as OfflineQueuedEvent).type === "string",
    );
  } catch {
    return [];
  }
}

export function saveOfflineQueue(queue: readonly OfflineQueuedEvent[]): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(OFFLINE_QUEUE_STORAGE_KEY, JSON.stringify(queue));
  } catch {
    // Ignore storage quota errors in restricted environments
  }
}

export async function flushOfflineQueue(
  queue: readonly OfflineQueuedEvent[],
  endpoint: string = "/api/events",
): Promise<{ flushedIds: string[]; remaining: OfflineQueuedEvent[] }> {
  if (queue.length === 0) {
    return { flushedIds: [], remaining: [] };
  }

  const flushedIds: string[] = [];
  const remaining: OfflineQueuedEvent[] = [];

  for (const event of queue) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(event),
      });
      if (response.ok) {
        flushedIds.push(event.event_id);
      } else {
        remaining.push(event);
      }
    } catch {
      remaining.push(event);
    }
  }

  return { flushedIds, remaining };
}
