import { createCatalog } from './catalog.mjs';
import { startPairing } from './pairing.mjs';
import { deviceStore } from './device-store.mjs';
import { localOptions } from './host.mjs';

// One persistent authorization per Codex profile. On process exit only the
// live channel is released. Only explicit unpair removes the protected record.
export function deviceManager(host, store = deviceStore(localOptions.env.CODEX_HOME)) {
  let active, closed = false;
  let last = Promise.resolve();

  function serial(fn) {
    const job = last.then(async () => {
      if (closed) throw Error('closed');
      return fn();
    });
    last = job.catch(() => {});
    return job;
  }

  async function open(restored) {
    let pair;
    pair = await startPairing(null, {
      store, restored, createCatalog, ensureHost: () => host.ensure(),
      onClose() { if (pair === active) active = undefined; }
    });
    if (closed) { pair.close(); throw Error('closed'); }
    active = pair;
    return active;
  }

  async function restore() {
    if (active?.bindingId && !await store.isCurrent(active.bindingId)) active.invalidate();
    if (!active && !closed) {
      const record = await store.load();
      if (record && !closed) await open(record);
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

  return {
    restore: () => serial(restore),
    status: () => serial(async () => { await restore(); return status(); }),
    openPanel: () => serial(async () => {
      if (await host.ensure() !== 'ready') throw Error('host_unavailable');
      const pair = await restore() || await open();
      // A panel can only confirm or revoke the binding it actually displayed.
      return {
        state: pair.state(),
        control: (action, code) => serial(async () => {
          if (active !== pair) return { phase: 'closed' };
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
