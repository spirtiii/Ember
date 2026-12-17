// Keeps the app shell available offline on the website / iPhone home screen.
// The shell is cached when the worker installs, so the app opens without internet even right after
// the first visit. Downloaded music lives in IndexedDB, not here.
const CACHE = "ember-v9";
const V = "?v=9";
const SHELL = ["./", "index.html", "app.css" + V, "config.js" + V, "app.bundle.js" + V, "manifest.webmanifest", "icons/icon.svg", "icons/icon-192.png", "icons/icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;
  // network first (fresh code when online), cache when offline
  e.respondWith((async () => {
    try {
      const r = await fetch(e.request);
      if (r.ok) { const c = r.clone(); caches.open(CACHE).then((x) => x.put(e.request, c)); }
      return r;
    } catch {
      const hit = await caches.match(e.request);
      if (hit) return hit;
      if (e.request.mode === "navigate") {
        const shell = await caches.match(new URL("./", self.registration.scope).href) || await caches.match(new URL("index.html", self.registration.scope).href);
        if (shell) return shell;
      }
      return Response.error();
    }
  })());
});
