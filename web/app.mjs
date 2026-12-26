import { mount } from './ui.mjs';
import { createScanner } from './scanner.mjs';
import { createPhone } from './phone.mjs';

let invite = location.hash ? location.href : null;
if (location.hash) history.replaceState(null, '', '/');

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
  onScan: () => scanner.start(), onCancelScan: () => scanner.stop(),
  onLink: value => phone.pair(value, {manual: true}), onDisconnect: () => phone.disconnect(),
  onRetry: () => phone.retry(), onSend: text => phone.submit(text),
  onSelect: id => phone.select(id), onCreate: id => phone.create(id),
  onSearch: query => phone.search(query), onMoreThreads: () => phone.more(),
  onMoreHistory: () => phone.older(),
  onDecision: (id, choice) => phone.decide(id, choice)
});
const scanner = createScanner(ui, value => phone.pair(value));
const phone = createPhone({origin: location.origin, ui, store, socket: url => new WebSocket(url)});
window.addEventListener('pagehide', () => { scanner.stop(); phone.suspend(); });
window.addEventListener('pageshow', event => { if (event.persisted) phone.retry(); });
window.addEventListener('online', () => phone.retry());
window.addEventListener('hashchange', () => {
  if (!location.hash) return;
  const value = location.href;
  history.replaceState(null, '', '/');
  void phone.pair(value);
});
void phone.init(invite).catch(() => ui.toast('连接初始化失败，请刷新后重新扫码。'));
invite = null;
