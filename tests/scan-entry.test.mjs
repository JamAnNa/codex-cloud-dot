import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import qrcode from '../plugins/cloud-dot/vendor/qrcode.mjs';
import jsQR from '../web/vendor/jsQR.js';
import { createScanner } from '../web/scanner.mjs';
import { mount } from '../web/ui.mjs';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const payload = 'cloud-dot:pair:v1:' + 'A'.repeat(43);

function mockGlobal(t, key, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, key, original);
    else delete globalThis[key];
  });
}

// In-memory markup and canvas fixtures only. No browser, camera or network.
function fixture(t, codes) {
  const nodes = new Map();
  for (const [tag, id] of html.matchAll(/<[^>]*\sid="([^"]+)"[^>]*>/g)) {
    nodes.set(id, {
      value: '', hidden: /\shidden\b/.test(tag), open: false,
      setAttribute() {}, replaceChildren() {}, append() {}, focus() { document.activeElement = this; },
      showModal() { this.open = true; }, close() { this.open = false; }
    });
  }
  const el = id => nodes.get(id);
  const context = {
    drawImage(source, x, y, w, h) { this.source = source; this.crop = [x, y, w, h]; },
    getImageData() { return this.source; }
  };
  const doc = Object.assign(new EventTarget(), {
    body: { dataset: {}, classList: { toggle() {} } },
    getElementById: el,
    createElement: () => ({ getContext: () => context, append() {}, setAttribute() {} })
  });
  mockGlobal(t, 'document', doc);
  mockGlobal(t, 'window', new EventTarget());
  mockGlobal(t, 'jsQR', jsQR);
  mockGlobal(t, 'createImageBitmap', async file => {
    if (!file.width) throw Error('unsupported image');
    return file;
  });
  mockGlobal(t, 'navigator', { mediaDevices: {
    async getUserMedia() { throw new DOMException('blocked', 'NotAllowedError'); }
  } });
  const ui = mount({
    onScan: () => scanner.start(), onCancelScan: () => scanner.stop(),
    onImage: file => scanner.scanImage(file)
  });
  const scanner = createScanner(ui, value => codes.push(value));
  ui.render({ phase: 'unpaired', paired: false });
  const input = el('qr-image');
  const select = file => {
    input.files = [file];
    input.value = 'fixture';
    return input.onchange();
  };
  return { el, ui, context, select };
}

function photo() {
  const qr = qrcode(0, 'M');
  qr.addData(payload);
  qr.make();
  const n = qr.getModuleCount();
  const width = (n + 8) * 4, height = width * 2;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < n * 4; y++) {
    for (let x = 0; x < n * 4; x++) {
      if (!qr.isDark(y >> 2, x >> 2)) continue;
      const i = ((y + 16) * width + x + 16) * 4;
      data.fill(0, i, i + 3);
    }
  }
  return { width, height, data, close() { this.closed = true; } };
}

test('camera denial leads to local album decoding and a six-digit confirmation', async t => {
  assert.doesNotMatch(html, /邀请链接|系统相机|#pair=|id="link-form"|style=|<script(?![^>]*src=)/);
  assert.match(html, /type="file" accept="image\/\*"/);
  const codes = [];
  const { el, ui, context, select } = fixture(t, codes);
  await el('scan').onclick();
  assert.match(el('problem').textContent, /相机权限.*从相册选择二维码/);
  const image = photo();
  await select(image);
  assert.equal(image.closed, true);
  assert.equal(el('qr-image').value, '');
  assert.deepEqual(context.crop, [0, 0, image.width, image.height]);
  assert.deepEqual(codes, [payload]);
  assert.equal(el('problem').hidden, true);
  ui.render({ phase: 'pairing', paired: false });
  assert.equal(document.activeElement, el('pairing-title'));
  assert.equal(el('pairing-guide').hidden, true);
  ui.render({ phase: 'pairing', paired: false, code: '012345' });
  assert.equal(el('pairing-guide').hidden, false);
  assert.equal(el('code').textContent, '012345');
  ui.render({ phase: 'unpaired', paired: false });
  assert.equal(document.activeElement, el('scan'));
});

test('unreadable, blank and superseded photos cannot trigger pairing', async t => {
  const codes = [];
  const { el, select } = fixture(t, codes);
  await select({});
  assert.match(el('problem').textContent, /无法读取图片/);
  const blank = photo();
  blank.data.fill(255);
  await select(blank);
  assert.match(el('problem').textContent, /未识别到二维码/);
  assert.deepEqual(codes, []);
  const first = photo();
  await Promise.all([select(first), select(photo())]);
  assert.equal(first.closed, true);
  assert.deepEqual(codes, [payload]);
});

test('camera releases tracks after handing off one QR value', async t => {
  const codes = [];
  const { el } = fixture(t, codes);
  const track = Object.assign(new EventTarget(), { stop() { this.readyState = 'ended'; } });
  navigator.mediaDevices.getUserMedia = async () => ({ getTracks: () => [track] });
  mockGlobal(t, 'BarcodeDetector', class { async detect() { return [{ rawValue: payload }]; } });
  Object.assign(el('camera'), { videoWidth: 200, videoHeight: 200, readyState: 2, async play() {} });
  await el('scan').onclick();
  assert.deepEqual(codes, [payload]);
  assert.equal(track.readyState, 'ended');
  assert.equal(el('scanner').open, false);
});

const online = { phase: 'online', paired: true, device: true };
const loaded = { loading: false, projects: [], threads: [] };

test('the first successful, idle device catalog opens once and explains missing projects', t => {
  const { el, ui } = fixture(t, []);
  ui.render(online);
  ui.setCatalog({ ...loaded, loading: true });
  ui.setCatalog({ ...loaded, error: '离线' });
  assert.equal(el('drawer').open, false);
  ui.render({ ...online, working: true });
  ui.setCatalog(loaded);
  assert.equal(el('drawer').open, false);
  ui.render(online);
  assert.equal(el('drawer').open, true);
  assert.equal(el('browse').hidden, false);
  assert.match(el('catalog-status').textContent, /发起任务.*电脑.*项目.*搜索/);
  el('close-drawer').onclick();
  ui.setCatalog(loaded);
  ui.render(online);
  assert.equal(el('drawer').open, false);
});

test('restoring a saved conversation leaves the list closed', t => {
  const { el, ui } = fixture(t, []);
  const thread = { id: 'saved', title: '原对话' };
  ui.render({ ...online, navigating: true });
  ui.setCatalog({ ...loaded, threads: [thread] });
  assert.equal(el('drawer').open, false);
  ui.setThread({ thread });
  ui.render(online);
  assert.equal(el('drawer').open, false);
  assert.equal(el('current-title').textContent, thread.title);
});

test('catalog updates preserve pending approval and the new conversation panel', t => {
  const { el, ui } = fixture(t, []);
  ui.render(online);
  ui.showApproval({ id: 'fixture', kind: 'command', command: 'fixture' });
  ui.setCatalog(loaded);
  assert.equal(el('approval').open, true);
  assert.equal(el('drawer').open, false);
  ui.hideApproval();
  el('new-thread').onclick();
  ui.setCatalog(loaded);
  assert.equal(el('drawer').open, true);
  assert.equal(el('create-panel').hidden, false);
  assert.match(el('create-reason').textContent, /发起任务.*项目/);
});

test('old fragments are removed on load and navigation without supplying pairing data', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cloud-dot-entry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await copyFile(new URL('../web/app.mjs', import.meta.url), join(root, 'app.mjs'));
  await writeFile(join(root, 'ui.mjs'), 'export const mount = () => ({toast: text => notices.push(text)});');
  await writeFile(join(root, 'phone.mjs'), 'export const createPhone = () => ({init: async (...args) => calls.push(args)});');
  await writeFile(join(root, 'scanner.mjs'), 'export const createScanner = () => ({});');
  const notices = [], calls = [], replaced = [];
  mockGlobal(t, 'notices', notices);
  mockGlobal(t, 'calls', calls);
  mockGlobal(t, 'window', new EventTarget());
  mockGlobal(t, 'location', new URL('https://example.invalid/#pair=private'));
  mockGlobal(t, 'history', { replaceState: (_, __, path) => replaced.push(path) });
  await import(pathToFileURL(join(root, 'app.mjs')));
  location.hash = '#grant=private';
  window.dispatchEvent(new Event('hashchange'));
  assert.deepEqual(replaced, ['/', '/']);
  assert.deepEqual(calls, [[]]);
  assert.equal(notices.length, 2);
  for (const text of notices) {
    assert.match(text, /新版.*配对.*二维码/);
    assert.doesNotMatch(text, /private/);
  }
});
