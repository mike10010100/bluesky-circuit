/**
 * Blue Sky Circuit · Lightweight Offline PWA Service Worker.
 *
 * Strategy:
 * - Same-origin hashed Vite bundles (`./assets/*`): cache-first with network fill so every visited
 *   chunk (3D renderer, tracks, stunts, dialogs, HUD, Track Forge) works offline seamlessly.
 * - Same-origin app shell (`./`, `index.html`, `manifest.webmanifest`, `icon.svg`, `og-banner.jpg`):
 *   network-first with cache fallback so updates roll out immediately when online and boot offline.
 * - Cross-origin requests (Bluesky PDS/Relay/Jetstream, Slingshot, drand, Referee Worker) and OAuth
 *   callback navigations bypass the Service Worker completely.
 */

const SHELL_CACHE = 'bsc-shell-v1';
const ASSETS_CACHE = 'bsc-assets-v1';
const VALID_CACHES = new Set([SHELL_CACHE, ASSETS_CACHE]);
const SHELL_PRECACHE = ['./', './index.html', './manifest.webmanifest', './icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('bsc-') && !VALID_CACHES.has(k))
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept OAuth callback redirects or OAuth client metadata
  if (
    url.pathname.endsWith('/oauth-client-metadata.json') ||
    /[?&](?:code|state|iss|error)=/.test(url.search)
  ) {
    return;
  }

  // Immutable content-hashed Vite bundles under /assets/: cache-first
  if (url.pathname.includes('/assets/')) {
    event.respondWith(
      caches.open(ASSETS_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        const res = await fetch(req);
        if (res.ok && res.type === 'basic') {
          void cache.put(req, res.clone());
        }
        return res;
      }),
    );
    return;
  }

  // App shell & static root assets: network-first with offline cache fallback
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          void caches.open(SHELL_CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        if (req.mode === 'navigate') {
          const fallback = await caches.match('./index.html');
          if (fallback) return fallback;
        }
        throw new Error('Offline and resource not cached');
      }),
  );
});
