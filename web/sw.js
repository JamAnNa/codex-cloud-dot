// Filled by build_web.py after the installer metadata has been written to index.html.
const ASSETS = null;
const REVISION = 'dev';
const PREFIX = 'cloud-dot-shell-';
const CACHE = PREFIX + REVISION;
const ROOT = self.location.origin + '/';

function shellRequest([path, hash]) {
  const url = new URL(path, ROOT);
  if (url.origin !== self.location.origin || url.pathname !== path ||
      !/^\/(?:index\.html|favicon\.ico|[\w.-]+\.(?:mjs|css|svg|webmanifest)|icons\/[\w.-]+\.(?:png|svg)|vendor\/[\w.-]+\.(?:js|txt))$/.test(path) ||
      !/^[a-f0-9]{64}$/.test(hash)) throw Error('Invalid Cloud DOT shell asset');
  const bytes = hash.match(/../g).map(hex => parseInt(hex, 16));
  const integrity = 'sha256-' + btoa(String.fromCharCode(...bytes));
  const request = new Request(url, {
    mode: 'same-origin', credentials: 'omit', redirect: 'error', cache: 'no-store', integrity,
  });
  if (request.integrity !== integrity) throw Error('Asset integrity checks unavailable');
  return request;
}

async function installShell() {
  if (!ASSETS?.['/index.html']) throw Error('Missing Cloud DOT shell manifest');
  const requests = Object.entries(ASSETS).map(shellRequest);
  // A single addAll commits the entire set only after every Fetch integrity check passes.
  const cache = await caches.open(CACHE);
  await cache.addAll(requests);
}

self.addEventListener('install', event => event.waitUntil(installShell()));

// Use the normal waiting phase. An update must not interrupt an open conversation.
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(names => Promise.all(names
    .filter(name => name.startsWith(PREFIX) && name !== CACHE)
    .map(name => caches.delete(name)))));
});

async function networkFirst(request, path) {
  try {
    return await fetch(request);
  } catch (error) {
    const cached = await caches.match(self.location.origin + path, { cacheName: CACHE });
    if (cached) return cached;
    throw error;
  }
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || request.headers.has('Authorization') ||
      request.headers.has('Cookie') || request.headers.has('Range')) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.href !== url.origin + url.pathname) return;
  const path = url.pathname === '/' ? '/index.html' : url.pathname;
  if (ASSETS && Object.hasOwn(ASSETS, path)) event.respondWith(networkFirst(request, path));
});

self.addEventListener('push', event => {
  let payload;
  try { payload = event.data?.json(); } catch { return; }
  if (!payload || Object.keys(payload).length !== 1 || !Object.hasOwn(payload, 'kind')) return;
  if (payload.kind !== 'approval' && payload.kind !== 'completed') return;
  const title = payload.kind === 'approval' ? '有待审批操作' : '任务已完成';
  event.waitUntil(self.registration.showNotification(title, { icon: '/icons/icon-192.png' }));
});

async function openDot() {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of windows) {
    if (client.frameType === 'nested' || (client.url !== ROOT && client.url !== ROOT + 'index.html')) continue;
    try {
      await client.focus();
      client.postMessage({ type: 'dot-notification-open' });
      return;
    } catch {
      // The window may have closed between matchAll and focus.
    }
  }
  await self.clients.openWindow(ROOT);
}

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(openDot());
});
