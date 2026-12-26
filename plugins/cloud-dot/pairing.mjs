import { createServer } from 'node:http';
import { randomInt, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import WebSocket from './vendor/ws/wrapper.mjs';
import qrcode from './vendor/qrcode.mjs';
import { connect, credentials, secret } from './link.mjs';
import { validId } from './wake.mjs';

const origin = 'https://dot.edai.work';
const assets = new Map([['/', 'text/html'], ['/style.css', 'text/css'], ['/page.mjs', 'text/javascript']]);
const inviteLife = 180000;
const sessionLife = 12 * 3600000;

function qrImage(link) {
  const qr = qrcode(0, 'M');
  qr.addData(link);
  qr.make();
  return qr.createDataURL(6, 24);
}

// QR material stays on loopback. The chat receives only the local page URL.
async function localPage(control) {
  const grant = secret();
  let base;
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 5000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; frame-ancestors 'none'; form-action 'none'; base-uri 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const end = (status, text = '') => { res.statusCode = status; res.end(text); };
    if (!base || req.headers.host !== base.host) return end(403);
    try {
      if (req.method === 'GET' && assets.has(req.url)) {
        const name = req.url === '/' ? '/index.html' : req.url;
        const data = await readFile(new URL('./desktop' + name, import.meta.url));
        res.setHeader('Content-Type', assets.get(req.url) + '; charset=utf-8');
        return end(200, data);
      }
      if (req.method !== 'POST' || req.url !== '/control') return end(404);
      if (req.headers.origin !== base.origin || req.headers.authorization !== 'Bearer ' + grant ||
          !req.headers['content-type']?.startsWith('application/json')) return end(403);
      let raw = '';
      for await (const part of req) {
        raw += part;
        if (raw.length > 1024) return end(413);
      }
      const state = await control(JSON.parse(raw));
      res.setHeader('Content-Type', 'application/json');
      end(200, JSON.stringify(state));
    } catch { end(400); }
  });
  server.maxConnections = 16;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  base = new URL('http://127.0.0.1:' + server.address().port);
  return { url: base.href + '#grant=' + grant, stop() { server.close(); server.closeIdleConnections?.(); } };
}

export async function startPairing(threadId, { deliver, onClose = () => {},
  socket = url => new WebSocket(url, { perMessageDeflate: false, maxPayload: 65536, handshakeTimeout: 10000 })
} = {}) {
  if (!validId(threadId)) throw Error('missing_thread');
  const deadline = new AbortController();
  let page, channel, candidate, challenge, client, online = false, timer, pending;
  let phase = 'connecting', expiresAt = Date.now() + inviteLife;
  let invitation = secret(), link = origin + '/#pair=' + invitation, qr = qrImage(link);
  const seen = new Set();
  const approvals = new Map();
  let currentConnection = 0;
  function state() {
    const visible = phase === 'offering';
    return { phase, online, expiresAt, code: candidate?.code ?? '',
      qr: visible ? qr : '', link: visible ? link : '' };
  }

  function schedule(ms) {
    clearTimeout(timer);
    expiresAt = Date.now() + ms;
    timer = setTimeout(() => close('expired'), ms);
    timer.unref?.();
  }

  function close(reason = 'revoked') {
    if (phase === 'closed') return;
    phase = 'closed';
    deadline.abort();
    for (const item of approvals.values()) item.end();
    clearTimeout(timer);
    const old = channel;
    const end = () => old?.close();
    if (old && client) old.send({ type: reason, challenge, client }).then(end, end);
    else end();
    online = false;
    currentConnection++;
    candidate = null;
    link = qr = invitation = '';
    setTimeout(() => page?.stop(), 3200).unref();
    onClose();
  }

  function notify(payload) {
    if (!online || phase !== 'paired') return;
    channel.send({ ...payload, challenge, client }).catch(() => {});
  }

  function showNextApproval() {
    const entry = approvals.values().next().value;
    if (entry) notify(entry.packet);
  }

  function requestApproval(details, signal) {
    if (signal.aborted || deadline.signal.aborted) return Promise.reject(Error('cancelled'));
    const id = randomUUID();
    const packet = { type: 'approval', id, details, expiresAt: Date.now() + 180000 };
    // Only show complete requests. A partial diff cannot be safely approved.
    if (Buffer.byteLength(JSON.stringify(packet)) > 63000) {
      notify({ type: 'status', id: pending, state: 'desktop_only' });
      return Promise.reject(Error('desktop_only'));
    }
    return new Promise((resolve, reject) => {
      const cancel = () => end();
      const timer = setTimeout(() => end(), 180000);
      function end(choice) {
        if (!approvals.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        notify({ type: 'approval_end', id, submitted: Boolean(choice) });
        if (choice) resolve(choice);
        else reject(Error('cancelled'));
        showNextApproval();
      }
      approvals.set(id, { packet, end });
      signal.addEventListener('abort', cancel, { once: true });
      if (approvals.size === 1) showNextApproval();
    });
  }

  async function control({ action, code }) {
    if (action === 'status') return state();
    if (action === 'revoke') { close(); return state(); }
    if (phase !== 'confirm' || !candidate || candidate.code !== code ||
        !client || Date.now() >= expiresAt) throw Error('stale');
    if (action === 'reject') { close('rejected'); return state(); }
    if (action !== 'approve') throw Error('bad_action');
    const identity = candidate.identity;
    candidate = null;
    phase = 'connecting';
    try {
      await channel.send({ type: 'approved', challenge, client, code, ttl: sessionLife });
      if (phase === 'closed') return state();
      invitation = link = qr = '';
      schedule(sessionLife);
      phase = 'paired';
      attach(identity);
    } catch { close(); }
    return state();
  }

  function handleMessage(packet) {
    const { id, text } = packet;
    if (!validId(id) || typeof text !== 'string' || !text.trim() || text.length > 8000) return;
    if (seen.has(id)) return;
    if (pending) { notify({ type: 'failed', id, reason: 'thread_busy' }); return; }
    seen.add(id);
    pending = id;
    notify({ type: 'status', id, state: 'accepted' });
    Promise.resolve().then(() => deliver(threadId, text, {
      signal: deadline.signal,
      onApproval: requestApproval,
      onStatus: state => notify({ type: 'status', id, state })
    })).then(answer => {
      const max = 9500;
      const reply = answer.length > max ? answer.slice(0, max) + '\n\n（较长的回复已截断，全文请在电脑上查看。）' : answer;
      notify({ type: 'reply', id, text: reply });
    }).catch(error => {
      const allowed = ['thread_in_use', 'thread_busy', 'host_unavailable', 'resume_failed',
        'turn_failed', 'interrupted', 'no_reply', 'aborted', 'unconfirmed'];
      notify({ type: 'failed', id, reason: allowed.includes(error?.code) ? error.code : 'unconfirmed' });
    }).finally(() => {
      for (const item of approvals.values()) item.end();
      pending = null;
    });
  }

  function attach(identity) {
    channel?.close();
    const generation = ++currentConnection;
    function reset(connected) {
      online = false;
      client = challenge = null;
      candidate = null;
      if (invitation) phase = connected ? 'offering' : 'connecting';
    }
    reset(false);
    channel = connect({ url: 'wss://dot.edai.work/ws', role: 'desktop', identity, socket,
      onError() { reset(false); },
      async onPeer(present) {
        reset(true);
        if (present) {
          challenge = randomUUID();
          await channel.send({ type: 'challenge', challenge });
        }
      },
      async onData(packet) {
        if (!challenge || packet.challenge !== challenge || !validId(packet.client) ||
            phase === 'closed' || Date.now() >= expiresAt) return;
        if (invitation && packet.type === 'pair' && phase === 'offering' && !client) {
          const next = await credentials(packet.secret);
          if (generation !== currentConnection || phase !== 'offering') return;
          client = packet.client;
          candidate = { identity: next, code: String(randomInt(100000, 1000000)) };
          phase = 'confirm';
          await channel.send({ type: 'confirm', challenge, client, code: candidate.code });
          return;
        }
        if (packet.type === 'cancel' && packet.client === client && invitation) return close();
        if (phase !== 'paired') return;
        if (packet.type === 'hello' && !client) {
          client = packet.client;
          online = true;
          notify({ type: 'ready', busy: Boolean(pending) });
          showNextApproval();
          return;
        }
        if (client !== packet.client || !online) return;
        if (packet.type === 'disconnect') close();
        if (packet.type === 'decision' && ['accept', 'decline'].includes(packet.choice)) {
          const first = approvals.values().next().value;
          if (!first || first.packet.id !== packet.id || Date.now() >= first.packet.expiresAt) return;
          first.end(packet.choice);
        }
        if (packet.type === 'message') handleMessage(packet);
      }
    });
  }

  page = await localPage(control);
  try {
    schedule(inviteLife);
    attach(await credentials(invitation));
  } catch (error) { close(); throw error; }
  return { get url() { return page.url; }, state, close };
}
