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
const packages = {
  version: '1.12.16',
  hashes: {
    'win-x64': 'a'.repeat(64), 'win-arm64': 'b'.repeat(64),
    'darwin-x64': 'c'.repeat(64), 'darwin-arm64': 'd'.repeat(64),
    'linux-x64': 'e'.repeat(64), 'linux-arm64': 'f'.repeat(64)
  }
};

function mockGlobal(t, key, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, key, original);
    else delete globalThis[key];
  });
}

// In-memory markup and canvas fixtures only. No browser, camera or network.
function fixture(t, codes, device = {}) {
  const nodes = new Map();
  for (const [tag, id] of html.matchAll(/<[^>]*\sid="([^"]+)"[^>]*>/g)) {
    nodes.set(id, {
      value: '', hidden: /\shidden\b/.test(tag), open: false,
      setAttribute() {}, replaceChildren() {}, append() {}, focus() { document.activeElement = this; },
      showModal() { this.open = true; }, close() { this.open = false; }
    });
  }
  const el = id => nodes.get(id);
  el('desktop-install').dataset = { packages: JSON.stringify(packages) };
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
  mockGlobal(t, 'location', new URL('https://example.org/?ignore=private-info#old'));
  mockGlobal(t, 'jsQR', jsQR);
  mockGlobal(t, 'createImageBitmap', async file => {
    if (!file.width) throw Error('unsupported image');
    return file;
  });
  mockGlobal(t, 'navigator', { ...device, mediaDevices: {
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

function checkInstallCommand(line, shell) {
  const windows = shell !== 'unix';
  assert.doesNotMatch(line, /[\r\n\u2028\u2029]/);
  assert.match(line, /https:\/\/example\.org\/install\/cloud-dot-1\.12\.16-/);
  assert.match(line, /--site ['"]https:\/\/example\.org['"]/);
  const downloads = line.replace(/--site ['"]https:\/\/example\.org['"]/, '');
  assert.doesNotMatch(downloads, /https?:\/\/(?!example\.org\/install\/)|https?:\/\/[^\s'"]*[?#]/i);
  assert.doesNotMatch(line, /ignore=|private-info|#old/);
  assert.match(line, /runtime\/node/);
  assert.doesNotMatch(line.replace('runtime/node', ''), /github|\b(?:git|node|npm|npx)\b/i);
  assert.doesNotMatch(line, /\|\s*(?:\/bin\/)?(?:sh|bash|zsh|pwsh|powershell|iex|invoke-expression)\b/i);
  if (windows) {
    assert.match(line, /Get-Command codex\.exe/);
    assert.match(line, /Get-AppxPackage -Name OpenAI\.Codex/);
    assert.ok(line.indexOf('& $c plugin add --help') > 0);
    assert.ok(line.indexOf('& $c plugin add --help') < line.indexOf('curl.exe'));
    assert.match(line, /& \$c plugin marketplace add \$d/);
    assert.match(line, /& \$c plugin add cloud-dot@jamanna-cloud-dot\b/);
  } else {
    assert.match(line, /\bcodex plugin marketplace add\b/);
    assert.match(line, /\bcodex plugin add cloud-dot@jamanna-cloud-dot\b/);
  }
  for (const [target, sha] of Object.entries(packages.hashes)) {
    if (target.startsWith('win-') !== windows) continue;
    const digest = line.split(target)[1]?.match(/[a-f0-9]{64}/i)?.[0];
    assert.equal(digest, sha, 'SHA-256 for ' + target);
  }
  if (!windows) {
    assert.match(line, /\buname -s\b/);
    assert.match(line, /\buname -m\b/);
    assert.match(line, /Darwin/i);
    assert.match(line, /Linux/i);
    assert.match(line, /\bshasum -a 256\b/);
    assert.match(line, /\bsha256sum\b/);
  } else {
    assert.match(line, /\bSHA256\b.*\bComputeHash\b/i);
    if (shell === 'cmd') assert.match(line, /^powershell\.exe -NoProfile\b/i);
    else assert.doesNotMatch(line, /^(?:cmd|powershell)\.exe\b/i);
  }
}

test('desktop install starts hidden and targets the published plugin without a deep link', () => {
  const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
  const market = read('../.agents/plugins/marketplace.json');
  const plugin = read('../plugins/cloud-dot/plugin.json');
  assert.ok(market.plugins.some(p => p.name === plugin.name));
  assert.equal(`${plugin.name}@${market.name}`, 'cloud-dot@jamanna-cloud-dot');
  assert.match(html, /<button\b(?=[^>]*\sid="desktop-install")[^>]*\shidden\b/);
  assert.match(html, /<dialog\b[^>]*\sid="install-dialog"/);
  assert.doesNotMatch(html, /codex:\/\/plugins\/install\//);
});

for (const [name, device, shell] of [
  ['Windows', { platform: 'Win32', maxTouchPoints: 10 }, 'powershell'],
  ['Windows UA only', {userAgent:'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'}, 'powershell'],
  ['macOS', { platform: 'MacIntel' }, 'unix'],
  ['Linux', { userAgentData: { platform: 'Linux', mobile: false } }, 'unix']
]) {
  test(name + ' opens a single install command and copies only on request', async t => {
    const writes = [];
    const clipboard = { async writeText(text) { writes.push(text); } };
    const { el } = fixture(t, [], { ...device, clipboard });
    assert.equal(el('desktop-install').hidden, false);
    assert.equal(el('phone-entry').hidden, true);
    assert.equal(el('status').hidden, true);
    assert.equal(el('scan').onclick, undefined);
    assert.equal(el('album').onclick, undefined);
    assert.equal(el('qr-image').onchange, undefined);
    assert.doesNotMatch(el('start-intro').textContent, /扫码|二维码/);
    assert.equal(el('install-dialog').open, false);
    el('desktop-install').onclick();
    assert.equal(el('install-dialog').open, true);
    const line = el('install-command').textContent;
    checkInstallCommand(line, shell);
    assert.deepEqual(writes, []);
    await el('copy-install').onclick();
    assert.deepEqual(writes, [line]);
    assert.match(el('install-status').textContent, /已复制|复制成功/);
    el('close-install').onclick();
    assert.equal(el('install-dialog').open, false);
  });
}

test('switching the install platform updates both displayed and copied commands', async t => {
  const writes = [];
  const clipboard = { async writeText(text) { writes.push(text); } };
  const { el } = fixture(t, [], { platform: 'Win32', clipboard });
  el('desktop-install').onclick();
  el('install-unix').onclick();
  const unix = el('install-command').textContent;
  checkInstallCommand(unix, 'unix');
  const pendingCopy = el('copy-install').onclick();
  el('install-windows').onclick();
  await pendingCopy;
  const powershell = el('install-command').textContent;
  checkInstallCommand(powershell, 'powershell');
  assert.doesNotMatch(el('install-status').textContent, /已复制|复制成功/);
  await el('copy-install').onclick();
  el('install-cmd').onclick();
  const cmd = el('install-command').textContent;
  checkInstallCommand(cmd, 'cmd');
  await el('copy-install').onclick();
  assert.deepEqual(writes, [unix, powershell, cmd]);
});

test('denied clipboard permission keeps the command visible with manual copy instructions', async t => {
  const clipboard = { async writeText() { throw new DOMException('blocked', 'NotAllowedError'); } };
  const { el } = fixture(t, [], { platform: 'MacIntel', clipboard });
  el('desktop-install').onclick();
  const line = el('install-command').textContent;
  checkInstallCommand(line, 'unix');
  await el('copy-install').onclick();
  assert.equal(el('install-dialog').open, true);
  assert.equal(el('install-command').textContent, line);
  assert.match(el('install-status').textContent, /剪贴板.*(?:手动|选中).*复制/);
});

for (const [name, device] of [
  ['Android', { platform: 'Linux armv8l', userAgent: 'Android Mobile' }],
  ['mobile UA hints', { userAgentData: { mobile: true, platform: 'Linux' } }],
  ['iPhone', { platform: 'iPhone', userAgent: 'iPhone' }],
  ['Android tablet UA hint', {userAgent:'X11',userAgentData:{mobile:false,platform:'Android'}}],
  ['iPad desktop mode', { platform: 'MacIntel', maxTouchPoints: 5 }],
  ['unknown device', {}]
]) {
  test(name + ' keeps pairing controls without the desktop install button', t => {
    const { el } = fixture(t, [], device);
    assert.equal(el('desktop-install').hidden, true);
    assert.equal(el('phone-entry').hidden, false);
    assert.equal(el('scan').hidden, false);
    assert.equal(el('album').hidden, false);
  });
}

test('desktop installer remains the only action when a paired session ends', t => {
  const {el,ui}=fixture(t,[],{platform:'Win32'});
  ui.render({phase:'online',paired:true});
  assert.equal(el('welcome').hidden,true);
  assert.equal(el('chat').hidden,false);
  assert.equal(el('status').hidden,false);
  ui.render({phase:'unpaired',paired:false});
  assert.equal(document.activeElement,el('desktop-install'));
  assert.equal(el('phone-entry').hidden,true);
  assert.equal(el('desktop-install').hidden,false);
});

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
  await writeFile(join(root, 'pwa.mjs'), 'export const setupPwa = () => ({});');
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
