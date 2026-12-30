// Shared by the local connector and the browser. No credentials go in a WS URL.
const utf8 = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const keyPattern = /^[A-Za-z0-9_-]{43}$/;

function encode(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
export function secret() {
  return encode(crypto.getRandomValues(new Uint8Array(32)));
}
const qrPrefix = 'cloud-dot:pair:v1:';
export function qrPayload(key) {
  if (!keyPattern.test(key)) throw Error('invalid_key');
  return qrPrefix + key;
}
export function parseInvite(value) {
  if (typeof value !== 'string' || !value.startsWith(qrPrefix)) throw Error('invalid_qr');
  const key = value.slice(qrPrefix.length);
  if (!keyPattern.test(key)) throw Error('invalid_qr');
  return key;
}
export async function credentials(value) {
  if (!keyPattern.test(value)) throw Error('invalid_key');
  const raw = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='), x => x.charCodeAt(0));
  if (encode(raw) !== value) throw Error('invalid_key');
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const room = encode(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)));
  return { key, room };
}

export async function seal({ key, room }, role, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = utf8.encode(JSON.stringify(data));
  if (bytes.length > 65508) throw Error('too_large');
  const aad = utf8.encode('cloud-dot/1/' + role + '/' + room);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, bytes);
  const frame = new Uint8Array(iv.length + cipher.byteLength);
  frame.set(iv);
  frame.set(new Uint8Array(cipher), iv.length);
  return frame;
}

export async function openFrame({ key, room }, role, frame) {
  const bytes = new Uint8Array(frame);
  if (bytes.length < 28 || bytes.length > 65536) throw Error('invalid_length');
  const aad = utf8.encode('cloud-dot/1/' + role + '/' + room);
  const plain = await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: aad
  }, key, bytes.subarray(12));
  const packet = JSON.parse(decoder.decode(plain));
  if (!packet || typeof packet.type !== 'string') throw Error('invalid_payload');
  return packet;
}

// Keep the existing 64 KiB relay limit. Only the final authenticated envelope
// can commit a complete transfer to a particular request, thread and link.
const partSize = 60000;
const maxImageLength = 4 * 1024 * 1024 + 32;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export function isImage(value) {
  return typeof value === 'string' && value.length <= maxImageLength &&
    /^data:image\/(?:png|jpeg|webp);base64,/.test(value) &&
    !/[^A-Za-z0-9+/=]/.test(value.slice(value.indexOf(',') + 1));
}

function imageBuffer() {
  let partial, timeout;
  function reset() {
    clearTimeout(timeout);
    partial = null;
  }
  function receive(packet) {
    if (packet.type === 'image_part') {
      const { transfer, index, chunk } = packet;
      if (typeof transfer !== 'string' || transfer.length !== 36 ||
          typeof chunk !== 'string' || !chunk.length || chunk.length > partSize) throw Error('bad_part');
      if (index === 0) {
        reset();
        partial = { transfer, parts: [], length: 0 };
        timeout = setTimeout(reset, 60000);
      }
      if (!partial || partial.transfer !== transfer || partial.parts.length !== index ||
          partial.length !== index * partSize || partial.length + chunk.length > maxImageLength) {
        throw Error('bad_part');
      }
      partial.parts.push(chunk);
      partial.length += chunk.length;
      return null;
    }
    if (packet.transfer !== undefined) {
      if (!partial || packet.transfer !== partial.transfer || packet.bytes !== partial.length ||
          !['message','steer','image_result'].includes(packet.type)) throw Error('incomplete_image');
      packet.image = partial.parts.join('');
      reset();
      if (!isImage(packet.image)) throw Error('invalid_image');
    }
    return packet;
  }
  return { reset, receive };
}

// A direct path belongs to one authenticated relay generation only. This
// layer never exposes the pairing key to the native adapter. A direct ACK
// means transport receipt, not application acceptance or approval.
function directSession({ direct, identity, role, origin, challenge, client, valid, deliver, enqueue,
  relay, authorize, disconnect, drained, retryMs }) {
  const pending = new Map(), waiting = new Map();
  const windowSize = 8;
  let current, recovering = Promise.resolve(), retryTimer, ackTimer;
  let emitted = 0, received = 0, round = 0, failures = 0, retired = false;
  const live = attempt => !!attempt && current === attempt && valid();
  const fast = () => live(current) && current.ready;
  const bound = packet => packet.challenge === challenge && packet.client === client;
  const envelope = fields => ({ ...fields, challenge, client });
  const remote = role === 'phone' ? 'desktop' : 'phone';
  const arm = (callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return timer;
  };
  function finish() {
    const attempt = current;
    current = null;
    clearTimeout(ackTimer);
    if (!attempt) return;
    clearTimeout(attempt.timer);
    attempt.life.abort();
    try { Promise.resolve(attempt.transport?.close()).catch(() => {}); } catch {}
  }
  function reset() {
    retired = true;
    clearTimeout(retryTimer);
    pending.clear();
    waiting.clear();
    finish();
  }
  async function control(kind, id, payload) {
    const frame = await seal(identity, role, envelope({type:'path_control', kind, round:id, payload}));
    if (valid() && !retired) relay(frame);
  }
  function scheduleRetry() {
    if (role !== 'desktop' || !valid() || retired || current) return;
    retryTimer = arm(async () => {
      try {
        if (retired || !valid() || !await authorize() || retired || !valid()) return;
        await control('retry', round + 1);
        if (!retired && valid()) begin();
      } catch { scheduleRetry(); }
    }, Math.min(300000, retryMs * 2 ** Math.min(3,failures++)));
  }
  function fallback(tell = true) {
    if (!current) return recovering;
    const retry = Array.from(pending.values());
    pending.clear();
    finish();
    // Replay only the same ciphertext within the same challenge. The peer
    // drops positions it has already accepted, even if an ACK was lost.
    recovering = (async () => {
      if (tell && valid()) await control('fallback', round);
      for (const frame of retry) {
        if (!valid() || retired) return;
        relay(frame);
        if (retry.length > 1) await delay(24);
      }
    })();
    recovering.then(scheduleRetry,disconnect);
    return recovering;
  }
  const fail = () => { fallback(); };
  function armAck() {
    clearTimeout(ackTimer);
    if (pending.size) ackTimer = arm(fail, 3000);
  }
  function ack(n) {
    if (!Number.isSafeInteger(n) || n < 1 || n > emitted) return;
    const count = pending.size;
    for (const pos of pending.keys()) if (pos <= n) pending.delete(pos);
    if (pending.size !== count) armAck();
  }
  async function receipt(n) {
    const attempt = current;
    const frame = await seal(identity, role, envelope({type:'path_ack',n}));
    if (live(attempt)) await attempt.transport.send(frame);
  }
  async function receive(packet, source) {
    if (!valid() || !bound(packet) || (source && !live(source))) return;
    if (packet.type === 'path_control') {
      if (source || retired) return;
      if (packet.kind === 'retry') {
        if (role !== 'phone' || current || packet.round !== round + 1) return;
        await recovering;
        if (valid() && !retired) begin();
        return;
      }
      if (!current || packet.round !== round) return;
      if (packet.kind === 'fallback') { fallback(false); return; }
      current.control(packet);
      return;
    }
    if (packet.type !== 'path_data') return;
    const {n, payload} = packet;
    if (!Number.isSafeInteger(n) || n < 1 || typeof payload?.type !== 'string') return fail();
    if (n > received + 1 && !waiting.has(n) && waiting.size >= windowSize) {
      if (source) return fail();
      throw Error('out_of_order');
    }
    if (n <= received && source) receipt(received).catch(source.fail);
    if (n > received && !waiting.has(n)) waiting.set(n, { payload, source });
    while (valid() && waiting.has(received + 1)) {
      const next = waiting.get(++received);
      waiting.delete(received);
      if (live(next.source)) receipt(received).catch(next.source.fail);
      await deliver(next.payload);
    }
  }
  // A new attempt never resets the message counters or reopens an old room.
  // All callbacks capture a token so late native events are harmless.
  function begin() {
    const id = ++round;
    const attempt = current = {life:new AbortController(), ready:false};
    const alive = () => live(attempt);
    const stop = attempt.fail = () => { if (alive()) fallback(); };
    let queued = 0, inbound = 0, opened = false, remoteOpen = false, confirmed = false;
    let signals = Promise.resolve(), reports = Promise.resolve();
    function report(kind, payload) {
      reports = reports.then(() => alive() && control(kind,id,payload)).catch(stop);
      return reports;
    }
    function activate() {
      if (!alive() || !opened || !attempt.transport || !remoteOpen || !confirmed || attempt.ready) return;
      clearTimeout(attempt.timer);
      failures = 0;
      attempt.ready = true;
      try { Promise.resolve(attempt.transport.setActive?.(true)).catch(stop); } catch { stop(); }
    }
    async function accept(frame) {
      if (!alive()) return;
      if (++inbound > 4 * windowSize || !(frame instanceof Uint8Array || frame instanceof ArrayBuffer)
          || frame.byteLength > 65536) return stop();
      try {
        const packet = await openFrame(identity, remote, frame);
        if (!alive() || !bound(packet)) return;
        // ACKs cannot wait behind an application handler sending a large
        // screenshot on the opposite stream.
        if (packet.type === 'path_ack') ack(packet.n);
        else if (packet.type === 'path_data') await enqueue(() => receive(packet, attempt));
        else stop();
      } catch { stop(); }
      finally { inbound--; }
    }
    attempt.timer = arm(stop, 45000);
    const initialized = drained().then(async () => {
      if (!alive() || !await authorize() || !alive()) return stop();
      const adapter = await direct({
        room: identity.room, origin, role, challenge, client, signal:attempt.life.signal,
        sendSignal: payload => report('signal',payload),
        onFrame: accept, onClose: stop,
        onOpen() {
          if (!alive() || opened) return;
          opened = true;
          if (attempt.transport) report('open');
          activate();
        }
      });
      if (!alive()) { await adapter?.close(); return; }
      attempt.transport = adapter;
      if (typeof adapter?.send !== 'function' || typeof adapter.receiveSignal !== 'function') return stop();
      if (opened) report('open');
      activate();
      return adapter;
    }).catch(stop);
    attempt.control = packet => {
      if (packet.kind === 'open') {
        if (!remoteOpen) report('confirmed');
        remoteOpen = true;
        return activate();
      }
      if (packet.kind === 'confirmed') {
        confirmed = true;
        return activate();
      }
      if (packet.kind !== 'signal' || ++queued > 12) return stop();
      // Do not await adapter startup on the relay input queue.
      signals = signals.then(async () => {
        const adapter = await initialized;
        if (!alive() || !adapter) return;
        if (!await authorize() || !alive()) return stop();
        await adapter.receiveSignal(packet.payload);
      }).catch(stop).finally(() => queued--);
    };
  }
  begin();
  async function write(value) {
    const terminal = ['disconnect','revoked','expired','rejected','locked'].includes(value.type);
    if (terminal) { clearTimeout(retryTimer); fallback(); retired = true; }
    const deadline = Date.now() + 3000;
    while (fast() && (pending.size >= windowSize || current.transport.bufferedAmount > 512 * 1024)) {
      if (Date.now() >= deadline) { fail(); break; }
      await delay(12);
    }
    if (!valid()) throw Error('offline');
    let frame;
    if (current) {
      try {
        frame = await seal(identity, role, envelope({ type:'path_data', n:emitted + 1, payload:value }));
      } catch (error) {
        if (error.message !== 'too_large') throw error;
        // An otherwise valid legacy frame may use the full 64 KiB budget.
        fallback();
      }
    }
    if (!valid()) throw Error('offline');
    if (!frame || !current) {
      await recovering;
      return relay(await seal(identity, role, value));
    }
    const pos = ++emitted;
    if (!fast()) return relay(frame);
    pending.set(pos, frame);
    if (pending.size === 1) armAck();
    const {life,transport} = current;
    let stop;
    const timer=arm(fail, 3000);
    try {
      const ended = new Promise(resolve => {
        stop = resolve;
        life.signal.addEventListener('abort', stop, {once:true});
      });
      await Promise.race([transport.send(frame), ended]);
    } catch { fail(); }
    finally { clearTimeout(timer); life.signal.removeEventListener('abort', stop); }
    if (!valid()) throw Error('offline');
    if (!current) await recovering;
  }
  return { fast, write, receive, reset };
}

// Reconnect only the transport. Never resend a user message on reconnect.
export function connect({ url, role, identity, socket, onPeer, onData, onError, direct, directRetryMs = 60000 }) {
  let current, closed = false, retry, timeout, attempts = 0, peer = false;
  let outgoing = Promise.resolve();
  const images = imageBuffer();
  let linkId = 0, path, enqueue;
  const alive = ws => !closed && current === ws;
  function resetPath() {
    path?.reset();
    path = null;
    images.reset();
  }
  function deliver(data) {
    const packet = images.receive(data);
    if (packet) return onData(packet);
  }
  function start() {
    if (closed) return;
    const ws = socket(url);
    current = ws;
    ws.binaryType = 'arraybuffer';
    let chain = Promise.resolve();
    timeout = setTimeout(() => { if (alive(ws)) ws.close(); }, 14000);
    ws.onopen = () => {
      if (alive(ws)) ws.send(JSON.stringify({ type: 'join', role, room: identity.room }));
    };
    enqueue = operation => {
      chain = chain.then(operation).catch(() => { if (alive(ws)) ws.close(4000); });
      return chain;
    };
    ws.onmessage = event => {
      if (!alive(ws)) return;
      enqueue(async () => {
        if (!alive(ws)) return;
        if (typeof event.data === 'string') {
          const msg = JSON.parse(event.data);
          if (msg.type !== 'peer' || typeof msg.online !== 'boolean') throw Error('protocol');
          clearTimeout(timeout);
          attempts = 0;
          linkId++;
          resetPath();
          peer = msg.online;
          await onPeer(peer);
          return;
        }
        if (!peer) return;
        const data = await openFrame(identity, role === 'phone' ? 'desktop' : 'phone', event.data);
        if (!alive(ws)) return;
        if (['path_control','path_data','path_ack'].includes(data.type)) {
          await path?.receive(data, false);
        } else await deliver(data);
      });
    };
    ws.onerror = () => {};
    ws.onclose = event => {
      if (!alive(ws)) return;
      current = null;
      peer = false;
      resetPath();
      clearTimeout(timeout);
      const duplicate = event.code === 4009;
      onError(duplicate ? 'occupied' : 'disconnected');
      if (!closed) retry = setTimeout(start, duplicate ? 8000 : Math.min(15000, 700 * 2 ** attempts++) + Math.random()*350);
    };
  }
  start();
  return {
    enableDirect({challenge, client, authorize = () => true}) {
      if (path || !peer || !current || typeof direct !== 'function' || !challenge || !client) return;
      const ws = current, id = linkId;
      const origin = new URL(url);
      origin.protocol = 'https:';
      const valid = () => alive(ws) && peer && id === linkId && ws.readyState === 1;
      path = directSession({
        identity, role, origin:origin.origin, direct, challenge, client, valid, enqueue, deliver, authorize,
        drained:() => outgoing, retryMs:directRetryMs,
        relay(frame) { if (!valid()) throw Error('offline'); ws.send(frame); },
        disconnect() { if (valid()) ws.close(4000); }
      });
    },
    get direct() { return path?.fast() === true; },
    send(data) {
      const ws = current;
      const id = linkId;
      const route = path;
      const result = outgoing.then(async () => {
        const valid = () => ws && peer && alive(ws) && id === linkId && ws.readyState === 1;
        async function write(value) {
          if (!valid()) throw Error('offline');
          if (route) return route.write(value);
          const frame = await seal(identity, role, value);
          if (!valid()) throw Error('offline');
          ws.send(frame);
        }
        if (data.image === undefined) return write(data);
        const { image, ...envelope } = data;
        if (!isImage(image)) throw Error('invalid_image');
        const transfer = crypto.randomUUID();
        const deadline = Date.now() + 55000;
        for (let offset = 0; offset < image.length; offset += partSize) {
          // Stay below the relay's connection budget and bound queued socket memory.
          if (offset && !route?.fast()) await delay(24);
          while (valid() && ws.bufferedAmount > 512 * 1024 && Date.now() < deadline) await delay(40);
          if (Date.now() >= deadline) throw Error('image_timeout');
          await write({ type: 'image_part', transfer, index: offset / partSize, chunk: image.slice(offset, offset + partSize) });
        }
        await write({ ...envelope, transfer, bytes: image.length });
      });
      outgoing = result.catch(() => {});
      return result;
    },
    close() {
      closed = true;
      resetPath();
      clearTimeout(retry);
      clearTimeout(timeout);
      if (current && current.readyState < 2) current.close();
    }
  };
}
