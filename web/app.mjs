import { setupPwa } from './pwa.mjs';
import { mount } from './ui.mjs';
import { createScanner } from './scanner.mjs';
import { createPhone } from './phone.mjs';

function clearLegacyFragment() {
  if (!/^#(?:pair|grant)(?:=|$)/i.test(location.hash)) return;
  history.replaceState(null, '', location.pathname + location.search);
  ui.toast('旧版配对方式已停用，请在电脑的新版 Cloud DOT 插件中点「配对」，用本页扫描二维码。');
}

// Store only the non-extractable device key, relay room, scope and last selected thread ID, never a transcript.
function database(op, value) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('cloud-dot-device', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('pair');
    request.onerror = request.onblocked = () => reject(Error('storage'));
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction('pair', op === 'get' ? 'readonly' : 'readwrite');
      const table = tx.objectStore('pair');
      const item = op === 'put' ? table.put(value, 'current') : table[op]('current');
      tx.oncomplete = () => { db.close(); resolve(item.result); };
      tx.onabort = () => { db.close(); reject(Error('storage')); };
    };
  });
}
const store = {get: () => database('get'), put: v => database('put', v), remove: () => database('delete')};
const ui = mount({
  onScan: () => navigator.onLine === false ? ui.toast('请先联网，再扫描配对二维码。') : scanner.start(),
  onCancelScan: () => scanner.stop(),
  onImage: file => navigator.onLine === false ? ui.toast('请先联网，再选择配对二维码。') : scanner.scanImage(file),
  onDisconnect: () => phone.disconnect(),
  onRetry: () => phone.retry(), onSend: (text, image) => phone.submit(text, image),
  onImageLoad: id => phone.loadImage(id),
  onSelect: id => phone.select(id), onCreate: id => phone.create(id),
  onSearch: query => phone.search(query), onMoreThreads: () => phone.more(),
  onMoreHistory: () => phone.older(),
  onDecision: (id, choice) => phone.decide(id, choice)
});
const scanner = createScanner(ui, value => phone.pair(value));
const phone = createPhone({
  origin:location.origin, ui, store, socket:url => new WebSocket(url),
  onPush:(state,version) => pwa.sync(state,version), onUnpair:() => pwa.revoked(),
  foreground:() => document.visibilityState === 'visible', online:() => navigator.onLine !== false
});
const pwa = setupPwa({phone,ui});
window.addEventListener('pagehide', () => { scanner.stop(); phone.suspend(); });
window.addEventListener('pageshow', event => { if (event.persisted) phone.retry(); });
window.addEventListener('offline', () => { scanner.stop(); phone.retry(); });
window.addEventListener('online', () => phone.retry());
window.addEventListener('hashchange', clearLegacyFragment);
clearLegacyFragment();
void phone.init().catch(() => ui.toast('连接初始化失败，请刷新后重新扫码。'));
