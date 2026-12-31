/**
 * LanBridge Offline-First Service Worker
 * Pre-caches the complete app shell, icons, and local vendor libraries
 * (pako, qrcode-generator, jsQR) so the PWA launches and operates with zero internet.
 */

const CACHE_VERSION = 'lanbridge-cache-v39';

const PRECACHE_ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/icon.svg',
  '/apple-touch-icon.png',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/vendor/pako.min.js',
  '/vendor/qrcode.js',
  '/vendor/jsQR.js',
  '/css/base.css',
  '/css/layout.css',
  '/css/views.css',
  '/css/overlays.css',
  '/css/shell.css',
  '/js/main.js',
  '/js/events.js',
  '/js/core/config.js',
  '/js/core/state.js',
  '/js/core/dom.js',
  '/js/core/theme.js',
  '/js/core/router.js',
  '/js/storage/db.js',
  '/js/utils/format.js',
  '/js/utils/pwa.js',
  '/js/ui/notifications.js',
  '/js/ui/settings.js',
  '/js/ui/sidebar.js',
  '/js/ui/popovers.js',
  '/js/network/qr.js',
  '/js/network/signaling.js',
  '/js/network/shortcode.js',
  '/js/network/mesh.js',
  '/js/network/room.js',
  '/js/features/devices.js',
  '/js/features/watch.js',
  '/js/features/watch-files.js',
  '/js/features/chat.js',
  '/js/features/transfers.js',
  '/js/features/search.js',
  '/js/features/keepalive.js',
];

const APP_SHELL_PATHS = new Set([
  '/',
  '/index.html',
  '/manifest.json',
  '/css/base.css',
  '/css/layout.css',
  '/css/views.css',
  '/css/overlays.css',
  '/css/shell.css',
  '/js/main.js',
  '/js/events.js',
  '/js/core/config.js',
  '/js/core/state.js',
  '/js/core/dom.js',
  '/js/core/theme.js',
  '/js/core/router.js',
  '/js/storage/db.js',
  '/js/utils/format.js',
  '/js/utils/pwa.js',
  '/js/ui/notifications.js',
  '/js/ui/settings.js',
  '/js/ui/sidebar.js',
  '/js/ui/popovers.js',
  '/js/network/qr.js',
  '/js/network/signaling.js',
  '/js/network/shortcode.js',
  '/js/network/mesh.js',
  '/js/network/room.js',
  '/js/features/devices.js',
  '/js/features/watch.js',
  '/js/features/watch-files.js',
  '/js/features/chat.js',
  '/js/features/transfers.js',
  '/js/features/search.js',
  '/js/features/keepalive.js',
]);

async function warmAllAssets() {
  const cache = await caches.open(CACHE_VERSION);
  let cachedCount = 0;
  await Promise.all(
    PRECACHE_ASSETS.map(async (url) => {
      try {
        const response = await fetch(new Request(url, { cache: 'reload' }));
        if (response && response.ok) {
          await cache.put(url, response);
          cachedCount++;
        }
      } catch (_err) {
        const existing = await cache.match(url, { ignoreSearch: true });
        if (existing) cachedCount++;
      }
    })
  );
  return { cachedCount, totalCount: PRECACHE_ASSETS.length };
}

self.addEventListener('install', (event) => {
  event.waitUntil(warmAllAssets().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_VERSION).map((oldKey) => caches.delete(oldKey)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'WARM_CACHE') {
    event.waitUntil(
      warmAllAssets().then((result) => {
        if (event.ports && event.ports[0]) {
          event.ports[0].postMessage({ ok: true, ...result });
        }
      })
    );
  }
});

async function networkFirstWithQuickFallback(request) {
  const cache = await caches.open(CACHE_VERSION);
  const cached = await cache.match(request, { ignoreSearch: true });

  const networkPromise = fetch(request).then((response) => {
    if (response && response.ok && response.type === 'basic') {
      cache.put(request, response.clone());
    }
    return response;
  });

  if (!cached) {
    try {
      return await networkPromise;
    } catch (_err) {
      if (request.mode === 'navigate') {
        const shell = await cache.match('/index.html');
        if (shell) return shell;
      }
      return new Response('Offline', { status: 503, statusText: 'Offline' });
    }
  }

  try {
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Network timeout')), 1200)
    );
    return await Promise.race([networkPromise, timeoutPromise]);
  } catch (_err) {
    return cached;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never cache or intercept dynamic signaling / API routes or Vite dev internals
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/@') ||
    url.pathname.startsWith('/node_modules/')
  ) {
    return;
  }

  if (request.mode === 'navigate' || APP_SHELL_PATHS.has(url.pathname)) {
    event.respondWith(networkFirstWithQuickFallback(request));
    return;
  }

  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cachedResponse) => {
      if (cachedResponse) return cachedResponse;

      return fetch(request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.ok && networkResponse.type === 'basic') {
            const responseClone = networkResponse.clone();
            caches.open(CACHE_VERSION).then((cache) => {
              cache.put(request, responseClone);
            });
          }
          return networkResponse;
        })
        .catch(() => new Response('Offline', { status: 503, statusText: 'Offline' }));
    })
  );
});
