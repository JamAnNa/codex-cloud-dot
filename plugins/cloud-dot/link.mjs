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
export function parseInvite(value, origin) {
  const input = value.trim();
  if (/^[0-9]{6}$/.test(input)) throw Error('comparison_code');
  const wrapped = input.match(/^(?:<([^<>]+)>|\[[^\]\r\n]*\]\(([^()]+)\))$/);
  const text = (wrapped?.[1] || wrapped?.[2] || input).trim();
  if (/^#grant=/i.test(text)) throw Error('desktop_link');
  let url;
  try { url = new URL(text); } catch { throw Error('invalid_link'); }
  if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || /^#grant=/i.test(url.hash)) {
    throw Error('desktop_link');
  }
  if (url.origin !== origin || url.username || url.password || url.pathname !== '/' || url.search) {
    throw Error('invalid_link');
  }
  const key = url.hash.slice(6);
  if (!url.hash.startsWith('#pair=') || !keyPattern.test(key)) throw Error('incomplete_link');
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

// Reconnect only the transport. Never resend a user message on reconnect.
export function connect({ url, role, identity, socket, onPeer, onData, onError }) {
  let current, closed = false, retry, timeout, attempts = 0, peer = false;
  let outgoing = Promise.resolve();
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
          peer = msg.online;
          await onPeer(peer);
          return;
        }
        if (!peer) return;
        const data = await openFrame(identity, role === 'phone' ? 'desktop' : 'phone', event.data);
        if (alive(ws)) await onData(data);
      }).catch(() => { if (alive(ws)) ws.close(4000); });
    };
    ws.onerror = () => {};
    ws.onclose = event => {
      if (!alive(ws)) return;
      current = null;
      peer = false;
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
        if (!ws || !peer || !alive(ws) || id !== linkId || ws.readyState !== 1) throw Error('offline');
        const frame = await seal(identity, role, data);
        if (!alive(ws) || !peer || id !== linkId || ws.readyState !== 1) throw Error('offline');
        ws.send(frame);
      });
      outgoing = result.catch(() => {});
      return result;
    },
    close() {
      closed = true;
      clearTimeout(retry);
      clearTimeout(timeout);
      if (current && current.readyState < 2) current.close();
    }
  };
}
