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

// Reconnect only the transport. Never resend a user message on reconnect.
export function connect({ url, role, identity, socket, onPeer, onData, onError }) {
  let current, closed = false, retry, timeout, attempts = 0, peer = false;
  let outgoing = Promise.resolve();
  const images = imageBuffer();
  let linkId = 0;
  const alive = ws => !closed && current === ws;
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
    ws.onmessage = event => {
      chain = chain.then(async () => {
        if (!alive(ws)) return;
        if (typeof event.data === 'string') {
          const msg = JSON.parse(event.data);
          if (msg.type !== 'peer' || typeof msg.online !== 'boolean') throw Error('protocol');
          clearTimeout(timeout);
          attempts = 0;
          linkId++;
          images.reset();
          peer = msg.online;
          await onPeer(peer);
          return;
        }
        if (!peer) return;
        const data = await openFrame(identity, role === 'phone' ? 'desktop' : 'phone', event.data);
        if (!alive(ws)) return;
        const packet = images.receive(data);
        if (packet) await onData(packet);
      }).catch(() => { if (alive(ws)) ws.close(4000); });
    };
    ws.onerror = () => {};
    ws.onclose = event => {
      if (!alive(ws)) return;
      current = null;
      peer = false;
      images.reset();
      clearTimeout(timeout);
      const duplicate = event.code === 4009;
      onError(duplicate ? 'occupied' : 'disconnected');
      if (!closed) retry = setTimeout(start, duplicate ? 8000 : Math.min(15000, 700 * 2 ** attempts++) + Math.random()*350);
    };
  }
  start();
  return {
    send(data) {
      const ws = current;
      const id = linkId;
      const result = outgoing.then(async () => {
        const valid = () => ws && peer && alive(ws) && id === linkId && ws.readyState === 1;
        async function write(value) {
          if (!valid()) throw Error('offline');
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
          if (offset) await delay(24);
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
      images.reset();
      clearTimeout(retry);
      clearTimeout(timeout);
      if (current && current.readyState < 2) current.close();
    }
  };
}
