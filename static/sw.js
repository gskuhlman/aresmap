/* App-shell cache for the EIEDN field map.
   Tile, photo, and API requests are never cached here: PMTiles needs real
   HTTP range responses, and team data must stay fresh. Relative paths keep
   this working whether the app is served at / or behind a /map/ prefix.

   Shell files (HTML/JS/CSS/style.json) use network-first so app fixes are
   always picked up when the device is online. The cache is only a fallback
   for true offline use. Vendor assets are cache-first because they are
   versioned and immutable. */
const CACHE = "eiedn-map-shell-v4";
const SCOPE = self.registration.scope;
const SHELL = [
  "",
  "index.html",
  "style.css",
  "app.js",
  "style.json",
  "manifest.webmanifest",
  "icon.svg",
  "linn-county.geojson",
].map((path) => new URL(path, SCOPE).href);
const OFFLINE_PAGE = new URL("index.html", SCOPE).href;
const SHELL_PATHS = new Set(SHELL.map((u) => new URL(u).pathname));

function isShell(url) {
  return SHELL_PATHS.has(url.pathname) || /\/$/.test(url.pathname);
}

function networkFirst(request, cacheKey) {
  return fetch(request, { cache: "no-store" })
    .then((response) => {
      if (response && response.ok) {
        const copy = response.clone();
        caches.open(CACHE).then((cache) => cache.put(cacheKey || request, copy)).catch(() => {});
      }
      return response;
    })
    .catch(() => caches.match(cacheKey || request).then((cached) => cached || caches.match(OFFLINE_PAGE)));
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.all(SHELL.map((url) =>
        fetch(url, { cache: "reload" })
          .then((response) => (response && response.ok ? cache.put(url, response) : null))
          .catch(() => null)
      )))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (/\/(api|tiles|photos)\//.test(url.pathname)) return;

  if (request.mode === "navigate") {
    event.respondWith(networkFirst(request, OFFLINE_PAGE));
    return;
  }

  if (isShell(url)) {
    event.respondWith(networkFirst(request));
    return;
  }

  // Vendor assets, fonts, and sprites: cache-first, refresh in the background.
  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request).then((response) => {
        if (response.ok && /\/(vendor|fonts|sprites)\//.test(url.pathname)) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      });
      return cached || network;
    })
  );
});
