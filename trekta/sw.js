const CACHE_NAME = "trekta-cache-v182"; // <-- bump this on every deployment
const TILE_CACHE = "trekta-tiles-v3";  // OpenFreeMap pictures you have viewed, kept for use without signal (v2 held MapTiler pictures and is removed)
const OFFLINE_CACHE = "trekta-offline-areas-v1";  // V1.919: areas you saved for offline use - never trimmed
const TILE_CACHE_MAX = 4000;            // about 100-200 MB; the oldest are removed first

// Since V1.872 every library is built into index.html, so this list is
// everything the app needs to run with no signal.
const APP_SHELL = [
  "./",
  "./index.html",
  "./manifest.json",
  "./assets/icon-192.png",
  "./assets/icon-512.png",
  "./assets/London.png",
  "./privacy.html"
];

// Install: pre-cache the app. Each file is added on its own, so one missing
// picture can't stop the whole app being saved for offline use.
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.all(
        APP_SHELL.map((url) => cache.add(new Request(url, { cache: "reload" })).catch((err) => {
          console.warn("SW: could not pre-cache", url, err);
        }))
      ))
      .then(() => self.skipWaiting())
  );
});

// Activate: remove old copies of the app (and the old unlimited map cache), then take control
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.map((key) => (key.startsWith('trekta-') && key !== CACHE_NAME && key !== TILE_CACHE && key !== OFFLINE_CACHE ? caches.delete(key) : Promise.resolve()))
      );
      await self.clients.claim();
    })()
  );
});

// HTML: network first, so updates arrive; the saved copy when there is no signal.
// V2.032: fetch by URL, never add options to the navigation request. Chrome rejects
// options added to a navigation request, and the old code then fell back to
// the cached page on every refresh, so phones stayed on the old version.
async function networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cachedCopy = async () => (await cache.match(request, { ignoreSearch: true }))
    || (await cache.match("./index.html"))
    || (await cache.match("./"));
  try {
    const fresh = await fetch(request.url, { cache: "no-store", credentials: "same-origin" });
    if (fresh && fresh.ok && fresh.type === "basic") {
      await cache.put(request.url, fresh.clone());
      const path = new URL(request.url).pathname;
      if (request.mode === "navigate" || path.endsWith("/") || path.endsWith("/index.html")) {
        await cache.put("./index.html", fresh.clone());
        await cache.put("./", fresh.clone());
      }
      return fresh;
    }
    return (await cachedCopy()) || fresh;
  } catch (err) {
    const cached = await cachedCopy();
    return cached || Promise.reject(err);
  }
}

// Icons and pictures: the saved copy first
async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;
  const fresh = await fetch(request.url, { cache: "no-cache", credentials: "same-origin" });
  if (fresh && fresh.ok && fresh.type === "basic") {
    await cache.put(request.url, fresh.clone());
  }
  return fresh;
}

// Map pictures: the saved copy at once (works without signal), refreshed in the background.
// The cache is kept to TILE_CACHE_MAX pictures so it can't fill the phone.
let trimming = false;
async function trimTileCache() {
  if (trimming) return;
  trimming = true;
  try {
    const cache = await caches.open(TILE_CACHE);
    const keys = await cache.keys();          // oldest first
    const extra = keys.length - TILE_CACHE_MAX;
    for (let i = 0; i < extra; i++) await cache.delete(keys[i]);
  } catch (e) { /* ignore */ }
  trimming = false;
}
// V1.919: a saved area may have been stored under an older map version; find the same square by its z/x/y
let offlineIndex = null, offlineIndexAt = 0;
async function offlineByXYZ(url) {
  const m = url.match(/\/(\d+)\/(\d+)\/(\d+)\.pbf/); if (!m) return null;
  const off = await caches.open(OFFLINE_CACHE);
  if (!offlineIndex || Date.now() - offlineIndexAt > 60000) {
    offlineIndex = new Map(); offlineIndexAt = Date.now();
    for (const req of await off.keys()) { const k = req.url.match(/\/(\d+)\/(\d+)\/(\d+)\.pbf/); if (k) offlineIndex.set(k[1] + "/" + k[2] + "/" + k[3], req); }
  }
  const req = offlineIndex.get(m[1] + "/" + m[2] + "/" + m[3]);
  return req ? off.match(req) : null;
}
async function tileStaleWhileRevalidate(event) {
  const cache = await caches.open(TILE_CACHE);
  const off = await caches.open(OFFLINE_CACHE);
  const inOffline = await off.match(event.request);
  const cached = inOffline || (await cache.match(event.request));
  const refresh = fetch(event.request).then(async (resp) => {
    if (resp && (resp.ok || resp.type === "opaque")) {
      if (inOffline) await off.put(event.request, resp.clone());   // keep saved areas up to date
      else { await cache.put(event.request, resp.clone()); trimTileCache(); }
    }
    return resp;
  }).catch(() => null);
  if (cached) {
    event.waitUntil(refresh);
    return cached;
  }
  const fresh = await refresh;
  if (fresh) return fresh;
  const older = await offlineByXYZ(event.request.url).catch(() => null);
  return older || new Response("", { status: 504, statusText: "Offline" });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Map service: OpenFreeMap (styles, map pictures, fonts and symbols)
  if (url.hostname === "tiles.openfreemap.org") {
    event.respondWith(tileStaleWhileRevalidate(event));
    return;
  }

  // Everything else from other sites (e.g. place search) goes straight to the network
  if (url.origin !== self.location.origin) return;

  // Never intercept the worker script itself; update checks must reach Pages.
  if (url.pathname.endsWith("/sw.js")) return;

  const isNavigation = req.mode === "navigate";
  const isHtml = req.headers.get("accept")?.includes("text/html");
  if (isNavigation || isHtml || url.pathname.endsWith("/") || url.pathname.endsWith("/index.html")) {
    event.respondWith(networkFirst(req));
    return;
  }
  event.respondWith(cacheFirst(req));
});
