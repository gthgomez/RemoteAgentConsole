const CACHE_NAME = `rac-app-shell-${__RAC_CACHE_VERSION__}`;
const CACHE_PREFIX = "rac-app-shell-";
const noticeId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      let id;
      try {
        id = event.data?.json()?.id;
      } catch {
        /* Use a generic destination. */
      }
      if (typeof id !== "string" || !noticeId.test(id)) id = "";
      const tag = `fieldwork-${id}`;
      if ((await self.registration.getNotifications({ tag })).length) return;
      await self.registration.showNotification("Fieldwork", {
        body: "Open your private inbox for an update.",
        tag,
        renotify: false,
        data: { id },
      });
      if (id)
        for (const client of await self.clients.matchAll({ type: "window" }))
          client.postMessage({ type: "fieldwork-displayed", id });
    })(),
  );
});
self.addEventListener("notificationclick", (event) => {
  const id = event.notification.data?.id;
  event.notification.close();
  const target = new URL("/", self.location.origin);
  if (typeof id === "string" && noticeId.test(id)) target.hash = `notice=${id}`;
  event.waitUntil(self.clients.openWindow(target.href));
});
const PRECACHE_URLS = ["/", "/manifest.webmanifest", ...__RAC_BUILD_ASSETS__];
const PRECACHE_PATHS = new Set(PRECACHE_URLS);
const DEV_ASSET_PATHS = ["/src/", "/node_modules/.vite/", "/@vite/", "/@react-refresh"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        cache.addAll(PRECACHE_URLS.map((url) => new Request(url, { cache: "reload" }))),
      ),
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

function isDevelopmentAsset(pathname) {
  return (
    (self.location.hostname === "localhost" || self.location.hostname === "127.0.0.1") &&
    DEV_ASSET_PATHS.some((prefix) => pathname.startsWith(prefix))
  );
}

function isCacheableAsset(pathname) {
  return PRECACHE_PATHS.has(pathname) || isDevelopmentAsset(pathname);
}

function isStaticResponse(response) {
  const contentType = response.headers.get("content-type") ?? "";
  return /^(text\/javascript|application\/javascript|text\/css|image\/|font\/)/i.test(contentType);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (
    request.method !== "GET" ||
    url.origin !== self.location.origin ||
    url.pathname.startsWith("/api/")
  ) {
    return;
  }

  if (request.mode === "navigate") {
    if (url.pathname !== "/") {
      event.respondWith(
        fetch(request).catch(() => caches.match(new URL("/", self.location.origin).href)),
      );
      return;
    }
    event.respondWith(
      fetch(request).catch(() => caches.match(new URL("/", self.location.origin).href)),
    );
    return;
  }

  if (!isCacheableAsset(url.pathname)) return;
  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(request);
      if (cached && !isDevelopmentAsset(url.pathname)) return cached;

      try {
        const response = await fetch(request);
        if (response.ok && isStaticResponse(response)) {
          await cache.put(request, response.clone());
        }
        return response;
      } catch (error) {
        if (cached) return cached;
        throw error;
      }
    }),
  );
});
