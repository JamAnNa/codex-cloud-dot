import { generateKeys, validateSubscription, sendPush } from './push-sender.mjs';

// The relay never needs a subscription endpoint or signing key. Configuration
// traverses the existing authenticated device channel, never the model or CLI.
export function notifications({ store, binding, origin, expired, send = sendPush, grace = 1800 }) {
  if (!store.readPush || !store.writePush || !store.clearPush) return;
  let keys, enabled = false, stopped = false, writes = Promise.resolve();
  const waiting = new Map();
  let reading = 0;

  function serial(fn) {
    const result = writes.then(fn);
    writes = result.catch(() => {});
    return result;
  }

  function seen(id) {
    const item = waiting.get(id);
    if (item) clearTimeout(item.timer);
    waiting.delete(id);
  }

  function cancelAll() {
    for (const id of waiting.keys()) seen(id);
  }

  function offer() {
    reading++;
    return serial(async () => {
      const id = binding();
      if (stopped) return;
      const saved = await store.readPush(id);
      const current = !stopped && await store.isCurrent(id);
      if (!current || stopped || binding() !== id) return;
      enabled = Boolean(saved);
      keys = saved?.keys || keys || generateKeys();
      return {key:keys.publicKey, enabled};
    }).finally(() => { reading--; });
  }

  function set(subscription, key) {
    return serial(async () => {
      const id = binding();
      if (!keys || stopped || !await store.isCurrent(id)) return false;
      if (stopped || binding() !== id) return false;
      if (subscription === null) {
        await store.clearPush(id);
        enabled = false;
        cancelAll();
        return true;
      }
      if (key !== keys.publicKey) return false;
      const clean = validateSubscription(subscription);
      const saved = await store.readPush(id);
      if (stopped || binding() !== id) return false;
      if (!saved || saved.keys.publicKey !== key || saved.subscription.endpoint !== clean.endpoint ||
          saved.subscription.keys.auth !== clean.keys.auth || saved.subscription.keys.p256dh !== clean.keys.p256dh) {
        if (!await store.writePush(id, {keys,subscription:clean})) return false;
      }
      if (stopped || binding() !== id) return false;
      enabled = true;
      return true;
    });
  }

  function remind(id, kind, valid = () => true) {
    // Approvals and completions can arrive while the first offer is loading.
    // The serial read below runs after that offer and checks opt-in again.
    if ((!enabled && !reading) || stopped || waiting.has(id)) return;
    const entry = {};
    waiting.set(id, entry);
    entry.timer = setTimeout(async () => {
      const current = () => waiting.get(id) === entry && enabled && !stopped && valid();
      try {
        const device = binding();
        const saved = await serial(() => current() && store.readPush(device));
        if (!saved || !current() || !await store.isCurrent(device) || !current()) return;
        const result = await send(saved.subscription, saved.keys, kind, origin);
        if (result === 'expired') await serial(async () => {
          const latest = await store.readPush(device);
          if (stopped || latest?.subscription.endpoint !== saved.subscription.endpoint) return;
          await store.clearPush(device);
          enabled = false;
          cancelAll();
          expired(keys.publicKey);
        });
      } catch {
        // Do not disclose endpoint URLs, retry expired events, or fail a task.
      } finally {
        if (waiting.get(id) === entry) waiting.delete(id);
      }
    }, grace);
    entry.timer.unref?.();
  }
  return {
    offer, set, seen, remind,
    stop() { stopped = true; enabled = false; cancelAll(); keys = null; }
  };
}
