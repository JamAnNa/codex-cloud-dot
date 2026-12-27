import { createCatalog } from './catalog.mjs';
import { startPairing } from './pairing.mjs';
import { deviceStore } from './device-store.mjs';
import { localOptions } from './host.mjs';
import { normalizeRelayOrigin, relaySettings } from './relay-settings.mjs';
import { problem } from './device-view.mjs';

// One persistent authorization per Codex profile. On process exit only the
// live channel is released. Only explicit unpair removes the protected record.
export function deviceManager(host, store = deviceStore(localOptions.env.CODEX_HOME),
  settings = relaySettings(localOptions.env.CODEX_HOME)) {
  let active, activeOrigin, closed = false;
  let last = Promise.resolve();
  let pending = 0;

  function serial(fn) {
    pending++;
    const job = last.then(async () => {
      if (closed) throw Error('closed');
      return fn();
    }).finally(() => { pending--; });
    last = job.catch(() => {});
    return job;
  }

  async function open(origin, restored) {
    let pair;
    pair = await startPairing(null, {
      origin, store, restored, createCatalog, ensureHost: () => host.ensure(),
      onClose() { if (pair === active) active = undefined; }
    });
    if (closed) { pair.close(); throw Error('closed'); }
    activeOrigin = origin;
    active = pair;
    return active;
  }

  async function restore(origin = undefined) {
    origin ??= await settings.read();
    if (active && activeOrigin !== origin) active.close();
    if (active?.bindingId && !await store.isCurrent(active.bindingId)) active.invalidate();
    if (origin && !active && !closed) {
      const record = await store.load();
      if (record && !closed) await open(origin, record);
    }
    return active;
  }

  function status() {
    const state = active?.state();
    if (!state) return 'unpaired';
    if (state.phase !== 'paired') return 'awaiting_confirmation';
    if (state.pairedElsewhere) return 'connected_elsewhere';
    return state.online ? 'online' : 'offline';
  }

  // Older releases stored a binding but no relay address. Allow revocation
  // without connecting that binding to an unverified replacement server.
  function offlinePanel(bindingId) {
    const state = { phase: 'paired', online: false, expiresAt: null,
      error: '已有设备授权，当前没有匹配的中转地址。更换站点前请先解除旧配对。' };
    return { state, control: action => serial(async () => {
      if (!await store.isCurrent(bindingId)) return { phase: 'closed' };
      if (action === 'status') return state;
      if (action !== 'revoke') throw problem('relay_locked');
      await store.remove(bindingId);
      return { phase: 'closed' };
    }) };
  }

  return {
    get busy() { return pending > 0 || Boolean(active?.busy); },
    relayOrigin: () => settings.read(),
    setRelayOrigin: value => serial(async () => {
      const origin = normalizeRelayOrigin(value);
      if (origin === await settings.read()) return origin;
      const record = await store.load();
      if (record && record.relayOrigin !== origin) throw problem('relay_locked');
      const saved = await settings.write(origin);
      if (active && activeOrigin !== saved) active.close();
      return saved;
    }),
    restore: () => serial(restore),
    status: () => serial(async () => {
      const origin = await settings.read();
      if (!origin) return 'relay_missing';
      await restore(origin);
      return status();
    }),
    openPanel: () => serial(async () => {
      const origin = await settings.read();
      if (!active) {
        const record = await store.load();
        if (record && (!origin || (record.relayOrigin && record.relayOrigin !== origin))) {
          return offlinePanel(record.bindingId);
        }
      }
      if (!origin) throw problem('relay_missing');
      if (await host.ensure() !== 'ready') throw Error('host_unavailable');
      const pair = await restore(origin) || await open(origin);
      // A panel can only confirm or revoke the binding it actually displayed.
      return {
        state: pair.state(),
        control: (action, code) => serial(async () => {
          if (active !== pair) return { phase: 'closed' };
          if (await settings.read() !== origin) {
            pair.close();
            return { phase: 'closed', error: '中转服务器已更改，请重新生成二维码。' };
          }
          return pair.control({ action, code });
        })
      };
    }),
    unpair: () => serial(async () => {
      if (active) await active.revoke();
      else {
        const record = await store.load();
        if (record) await store.remove(record.bindingId);
      }
      if (await store.load()) throw Error('binding_changed');
    }),
    stop() {
      closed = true;
      active?.close();
    }
  };
}
