import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../web/sw.js', import.meta.url), 'utf8');
const origin = 'https://dot.example.test';
const revision = '0123456789abcdef0123456789abcdef';
const current = 'cloud-dot-shell-' + revision;
const previous = 'cloud-dot-shell-old';
const files = {
  '/index.html': '首页', '/app.mjs': 'app', '/style.css': 'style',
  '/manifest.webmanifest': '{}', '/vendor/jsQR.js': 'qr',
  '/favicon.ico': readFileSync(new URL('../web/favicon.ico', import.meta.url)),
  '/icons/icon-192.png': Buffer.from([0, 128, 255]),
};
const hashes = Object.fromEntries(Object.entries(files).map(([path, body]) =>
  [path, createHash('sha256').update(body).digest('hex')]));

// Drive the real event listeners in memory. For addAll, use Node's Fetch integrity
// check over data: URLs. No network access, browser or actual notification service.
function worker({ assets = hashes, contents = files, windows = [] } = {}) {
  const listeners = new Map();
  const stores = new Map([
    [previous, new Map([[origin + '/index.html', new Response('old')]])],
    ['unrelated', new Map()],
  ]);
  const batches = [], calls = [], notifications = [], opened = [];
  const caches = {
    keys: async () => [...stores.keys()],
    delete: async name => stores.delete(name),
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      return {
        async addAll(requests) {
          batches.push(requests);
          const entries = await Promise.all(requests.map(async request => {
            const body = contents[new URL(request.url).pathname];
            if (body == null) throw Error('missing resource');
            const data = 'data:application/octet-stream;base64,' + Buffer.from(body).toString('base64');
            return [request.url, await fetch(data, { integrity: request.integrity })];
          }));
          for (const [url, response] of entries) stores.get(name).set(url, response);
        },
      };
    },
    async match(url, { cacheName }) {
      assert.equal(cacheName, current);
      return stores.get(cacheName)?.get(url)?.clone();
    },
  };
  const self = {
    location: new URL(origin + '/sw.js'),
    addEventListener: (type, listener) => listeners.set(type, listener),
    registration: { async showNotification(...args) { notifications.push(structuredClone(args)); } },
    clients: {
      async matchAll(options) {
        assert.deepEqual(structuredClone(options), { type: 'window', includeUncontrolled: true });
        return windows;
      },
      async openWindow(url) { opened.push(url); },
    },
  };
  const runtime = {
    self, caches, URL, Request, btoa,
    async fetch(request) {
      calls.push(request);
      throw Error('offline');
    },
  };
  const code = source.replace('const ASSETS = null;', 'const ASSETS = ' + JSON.stringify(assets) + ';')
    .replace("const REVISION = 'dev';", "const REVISION = '" + revision + "';");
  runInNewContext(code, runtime, { filename: 'sw.js' });
  function dispatch(type, event = {}) {
    let result;
    const capture = promise => { result = promise; };
    listeners.get(type)({ waitUntil: capture, respondWith: capture, ...event });
    return result;
  }
  const request = (url, init) => dispatch('fetch', { request: new Request(new URL(url, origin), init) });
  return { dispatch, request, stores, batches, calls, notifications, opened, runtime, listeners };
}

test('install pins one credential-free SHA-256 batch and activation retires only older Cloud DOT shells', async () => {
  const { dispatch, stores, batches, listeners } = worker();
  await dispatch('install');
  assert.equal(batches.length, 1);
  assert.deepEqual([...stores.get(current).keys()], Object.keys(files).map(path => origin + path));
  for (const req of batches[0]) {
    const { origin: host, pathname } = new URL(req.url);
    assert.equal(host, origin);
    assert.equal(req.credentials, 'omit');
    assert.equal(req.mode, 'same-origin');
    assert.equal(req.redirect, 'error');
    assert.equal(req.cache, 'no-store');
    assert.equal(req.integrity, 'sha256-' + Buffer.from(hashes[pathname], 'hex').toString('base64'));
  }
  assert.ok(stores.has(previous));
  await dispatch('activate');
  assert.deepEqual([...stores.keys()], ['unrelated', current]);
  assert.deepEqual([...listeners.keys()].sort(), ['activate', 'fetch', 'install', 'notificationclick', 'push']);
});

test('mixed releases, missing files and invalid manifests cannot replace a working shell', async () => {
  for (const contents of [{ ...files, '/app.mjs': 'other revision' }, { ...files, '/style.css': null }]) {
    const { dispatch, stores } = worker({ contents });
    await assert.rejects(dispatch('install'));
    assert.equal(stores.get(current).size, 0);
    assert.equal(await stores.get(previous).get(origin + '/index.html').text(), 'old');
  }
  for (const path of ['//other.test/app.mjs', 'https://other.test/app.mjs', '/app.mjs?token=fixture',
    '/app.mjs#fragment', '/api/health', '/install/release.json', '/sw.js', '/avatars/photo.png']) {
    const { dispatch, batches } = worker({ assets: { ...hashes, [path]: hashes['/app.mjs'] } });
    await assert.rejects(dispatch('install'), /Invalid/);
    assert.equal(batches.length, 0);
  }
  await assert.rejects(worker({ assets: null }).dispatch('install'), /Missing/);
  await assert.rejects(worker({ assets: { ...hashes, '/app.mjs': 'bad' } }).dispatch('install'), /Invalid/);
});

test('network wins even for HTTP errors, while offline reads only the pinned revision', async () => {
  const { dispatch, request, runtime, calls, stores } = worker();
  await dispatch('install');
  const offline = runtime.fetch;
  runtime.fetch = async req => new Response('online ' + req.url);
  assert.equal(await (await request('/')).text(), 'online ' + origin + '/');
  runtime.fetch = async () => new Response('denied', { status: 403 });
  assert.equal((await request('/app.mjs')).status, 403);
  runtime.fetch = offline;
  assert.equal(await (await request('/')).text(), files['/index.html']);
  for (const [path, body] of Object.entries(files)) {
    const cached = await request(path);
    assert.deepEqual(Buffer.from(await cached.arrayBuffer()), Buffer.from(body));
  }
  assert.equal(calls.length, Object.keys(files).length + 1);
  stores.get(current).clear();
  await assert.rejects(request('/'), /offline/);
});

test('no interception or replay of non-shell, credentialed, parameterized, partial or non-GET requests', async () => {
  const { request, calls } = worker();
  for (const path of ['https://other.test/app.mjs', '/?', '/?pair=fixture', '/app.mjs?', '/app.mjs#fragment',
    '/app.mjs?rev=1', '/icons/extra.png', '/api/health', '/api/push/subscribe', '/auth', '/ws', '/sw.js',
    '/messages', '/attachments/photo.png', '/install/release.json', '/install/installer.zip']) {
    assert.equal(request(path), undefined, path);
  }
  for (const method of ['POST', 'HEAD', 'PUT', 'DELETE']) assert.equal(request('/', { method }), undefined);
  for (const header of ['Authorization', 'Cookie', 'Range']) {
    assert.equal(request('/app.mjs', { headers: { [header]: 'fixture' } }), undefined);
  }
  assert.equal(calls.length, 0);
});

test('push accepts just a single public kind and shows fixed text without payload, actions or links', async () => {
  const { dispatch, notifications } = worker();
  const push = text => dispatch('push', { data: { json: () => JSON.parse(text) } });
  await dispatch('push');
  await push('{');
  for (const payload of [null, 'approval', [], {}, { kind: 'other' }, { kind: ['approval'] },
    { kind: 'approval', text: 'fixture' }, { kind: 'completed', url: 'https://other.test/' }]) {
    await push(JSON.stringify(payload));
  }
  assert.deepEqual(notifications, []);
  for (const kind of ['approval', 'completed']) await push(JSON.stringify({ kind }));
  assert.deepEqual(notifications, [
    ['有待审批操作', { icon: '/icons/icon-192.png' }],
    ['任务已完成', { icon: '/icons/icon-192.png' }],
  ]);
});

test('click focuses only a Cloud DOT window or opens the plain root, ignoring arbitrary actions and URLs', async () => {
  const log = [];
  const windows = ['https://other.test/', origin + '/api/health', origin + '/?pair=fixture'].map(url =>
    ({ url, focus() { log.push('wrong window'); } }));
  windows.push({ url: origin + '/', frameType: 'nested', focus() { log.push('frame'); } });
  const { dispatch, opened } = worker({ windows });
  const click = () => dispatch('notificationclick', {
    action: 'approve', notification: { data: { url: 'https://other.test/' }, close() { log.push('close'); } },
  });
  await click();
  assert.deepEqual(log, ['close']);
  assert.deepEqual(opened, [origin + '/']);
  windows.push({ url: origin + '/', async focus() { throw Error('closed'); } }, {
    url: origin + '/index.html', async focus() { log.push('focus'); },
    postMessage(message) { log.push(structuredClone(message)); },
  });
  await click();
  assert.deepEqual(log, ['close', 'close', 'focus', { type: 'dot-notification-open' }]);
  assert.deepEqual(opened, [origin + '/']);
});
