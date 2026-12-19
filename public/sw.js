/* xcura Service Worker (M1 Offline PWA)
 * Caches static assets and the last successful /api/feed response for read-only offline mode.
 * Never allocates new offline feed slots; interaction writes are queued client-side and flushed on reconnect.
 */
const STATIC_CACHE = "xcura-static-v1";
const FEED_CACHE = "xcura-feed-v1";

const PRECACHE_URLS = [
  "/",
  "/manifest.webmanifest",
  "/icons/icon-192.svg",
  "/icons/icon-512.svg",
  "/images/tlb-diagram-cc0.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(STATIC_CACHE)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== STATIC_CACHE && k !== FEED_CACHE)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") {
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  // Network-first with cached fallback for /api/feed (read-only offline snapshot)
  if (url.pathname === "/api/feed") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(FEED_CACHE).then((cache) => cache.put(request, clone));
          }
          return response;
        })
        .catch(() =>
          caches.open(FEED_CACHE).then((cache) =>
            cache.match(request).then(
              (cached) =>
                cached ||
                new Response(JSON.stringify({ ok: false, offline: true }), {
                  status: 503,
                  headers: { "content-type": "application/json" },
                }),
            ),
          ),
        ),
    );
    return;
  }

  // Stale-while-revalidate / cache fallback for app shell & static assets
  if (
    request.mode === "navigate" ||
    url.pathname.startsWith("/_next/static/") ||
    url.pathname.startsWith("/images/") ||
    url.pathname.startsWith("/icons/") ||
    url.pathname === "/manifest.webmanifest"
  ) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(STATIC_CACHE).then((cache) => cache.put(request, clone));
          }
          return response;
        })
        .catch(() =>
          caches
            .match(request)
            .then((cached) => cached || caches.match("/"))
            .then((fallback) => fallback || Response.error()),
        ),
    );
  }
});
