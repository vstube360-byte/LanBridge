/**
 * LanBridge Offline-First Service Worker
 * Pre-caches the complete app shell, icons, and local vendor libraries
 * (pako, qrcode-generator, jsQR) so the PWA launches and operates with zero internet.
 */

const CACHE_VERSION = 'lanbridge-cache-v8';

const PRECACHE_ASSETS = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/manifest.json',
  '/icon.svg',
  '/apple-touch-icon.png',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/vendor/pako.min.js',
  '/vendor/qrcode.js',
  '/vendor/jsQR.js',
];

const APP_SHELL_PATHS = new Set(['/', '/index.html', '/styles.css', '/app.js', '/manifest.json']);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then(async (cache) => {
      await Promise.all(
        PRECACHE_ASSETS.map(async (url) => {
          try {
            const response = await fetch(new Request(url, { cache: 'reload' }));
            if (response && response.ok) {
              await cache.put(url, response);
            }
          } catch (_err) {
            // Ignore transient fetch issues if already cached
          }
        })
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_VERSION)
          .map((oldKey) => caches.delete(oldKey))
      )
    ).then(() => self.clients.claim())
  );
});

async function networkFirstWithQuickFallback(request) {
  const cache = await caches.open(CACHE_VERSION);
  const cached = await cache.match(request, { ignoreSearch: true });

  // Race network fetch against a short timeout so offline launches fall back immediately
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

  if (url.pathname.startsWith('/@') || url.pathname.startsWith('/node_modules/')) {
    return;
  }

  // Use network-first (with 1.2s offline cache fallback) for core app shell files
  // so updates apply immediately online while staying 100% offline-ready.
  if (request.mode === 'navigate' || APP_SHELL_PATHS.has(url.pathname)) {
    event.respondWith(networkFirstWithQuickFallback(request));
    return;
  }

  // Cache-first for static vendor libraries and icon assets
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
