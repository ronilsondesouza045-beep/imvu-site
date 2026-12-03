/* IMVU Radar - service worker: cache do app + Web Push */

const CACHE_NAME = 'imvu-radar-v36';
const urlsToCache = [
  '/imvu-site/',
  '/imvu-site/index.html',
  '/imvu-site/style.css',
  '/imvu-site/terms.js',
  '/imvu-site/app.js',
  '/imvu-site/guardian.js',
  '/imvu-site/cinema3d.js',
  '/imvu-site/manifest.json',
  '/imvu-site/icons/radar-icon-192.png',
  '/imvu-site/icons/radar-icon-512.png',
  '/imvu-site/icons/apple-touch-icon.png',
  '/imvu-site/assets/natal-2027.webp'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(urlsToCache))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const sameOrigin = url.origin === self.location.origin;
  const isShell =
    sameOrigin && (request.mode === 'navigate' || /\.(?:html|js|css)$/i.test(url.pathname));

  // App shell: network-first para o deploy novo aparecer sem ficar preso no cache.
  if (isShell) {
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match(request);
          if (cached) return cached;
          if (request.mode === 'navigate') {
            const shell = await caches.match('/imvu-site/index.html');
            if (shell) return shell;
          }
          return Response.error();
        })
    );
    return;
  }

  event.respondWith(
    caches.match(request).then(response => response || fetch(request))
  );
});

/* --- Web Push / notificacoes --- */

const iconUrl = () => new URL("icons/radar-icon-192.png", self.registration.scope).href;
const homeUrl = () => new URL("./", self.registration.scope).href;

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = event.notification?.data?.url || homeUrl();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
      for (const client of clients) {
        if ("focus" in client) {
          if (target && !String(client.url || "").includes("nick=") && "navigate" in client) {
            try {
              await client.navigate(target);
            } catch {
              /* ignora */
            }
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(target);
      return undefined;
    })
  );
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : "" };
  }
  const title = payload.title || "IMVU Radar";
  const options = {
    body: payload.body || "",
    icon: typeof payload.icon === "string" && /^https?:/i.test(payload.icon) ? payload.icon : iconUrl(),
    badge: iconUrl(),
    tag: payload.tag || "imvu-radar",
    data: { url: payload.url || homeUrl() },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});
