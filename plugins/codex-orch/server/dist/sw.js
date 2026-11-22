"use strict";
const CACHE_PREFIX = "codex-orch-shell-";
const CACHE = CACHE_PREFIX + "__PLUGIN_VERSION__";
const SHELL = ["/", "/assets/mark.png", "/assets/aurora.jpg", "/assets/aurora-light.jpg", "/assets/icon-192.png", "/assets/icon-512.png"];
self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE).map((key) => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Aucune réponse API (y compris les erreurs d'authentification) ne quitte le réseau.
  if (url.origin !== self.location.origin || event.request.method !== "GET" || url.pathname.startsWith("/api/")) return;
  if (url.pathname !== "/" && url.pathname !== "/index.html" && !url.pathname.startsWith("/assets/")) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      // Assets bypass the browser HTTP cache (older versions sent max-age=86400).
      const response = await (url.pathname.startsWith("/assets/") ? fetch(url, {cache: "no-cache"}) : fetch(event.request));
      if (response.ok && !response.redirected) await cache.put(event.request, response.clone());
      return response;
    } catch (error) {
      const cached = await cache.match(event.request) || (event.request.mode === "navigate" ? await cache.match("/") : undefined);
      if (cached) return cached;
      throw error;
    }
  })());
});
