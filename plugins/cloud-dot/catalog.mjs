// Private client for one local Codex profile. The phone never supplies RPC methods or filters.
import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve } from 'node:path';
import { openProxy, sendConnectedTurn } from './conversation.mjs';
import { localOptions } from './host.mjs';
import { validId } from './wake.mjs';
import { createMedia, withoutImages } from './media.mjs';

const sources = ['cli', 'vscode', 'appServer'];
const filter = {
  currentAccountOnly: true, archived: false, sourceKinds: sources,
  modelProviders: [], sortKey: 'updated_at', sortDirection: 'desc'
};
const budget = 45 * 1024;
const size = value => Buffer.byteLength(JSON.stringify(value));
const failure = code => Object.assign(new Error(code), { code });
const nonempty = value => typeof value === 'string' && value.trim();

function scope(home, result) {
  const { account, userId, requiresOpenaiAuth } = result;
  const login = account?.type;
  if (login === 'chatgpt' ? !nonempty(userId) :
    !['apiKey', 'amazonBedrock', 'gcp'].includes(login) &&
      !(account === null && requiresOpenaiAuth === false)) throw failure('account_changed');
  const profile = process.platform === 'win32' ? resolve(home).toLowerCase() : resolve(home);
  return createHash('sha256').update(JSON.stringify([
    'cloud-dot:profile:1', process.platform, profile, login ?? 'local',
    userId ?? null, account?.workspaceName ?? null
  ])).digest('hex');
}

// Apply the same filtering to previews and message text. Never transfer pairing
// fragments, bearer credentials, API key assignments or private-key blocks.
function safeText(value) {
  if (!nonempty(value)) return '';
  if (/<(?:system|developer|environment_context|codex_delegation|permissions instructions|app-context|skills_instructions|INSTRUCTIONS)\b/i.test(value) ||
      /^\s*#\s*AGENTS\.md instructions\b/i.test(value)) return '';
  return value
    .replace(/cloud-dot(?::|%3a)pair(?::|%3a)v\d+(?::|%3a)[\w.%~+-]+/gi, '[已隐藏配对凭据]')
    .replace(/-----BEGIN [^\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\r\n]*PRIVATE KEY-----|$)/gi, '[已隐藏密钥]')
    .replace(/(?:https?:\/\/[^\s#?]*)?(?:[#?&]|%23)(?:grant|pair|device|token|secret|access_token)(?:=|%3D)[^\s]+/gi, '[已隐藏授权链接]')
    .replace(/\b(?:(?:cpakm_|sk-|gh[pousr]_|github_pat_|xox[baprs]-)[a-zA-Z0-9+_./=-]+|(?:Bearer|Basic)\s+[a-zA-Z0-9+_./=-]+)/gi, '[已隐藏凭据]')
    .replace(/(?:api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|password|secret|密码|密钥)["']?\s*[:=：]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '[已隐藏凭据]');
}

function visible(t) {
  return validId(t?.id) && !t.parentThreadId && t.ephemeral === false &&
    sources.includes(t.source) && nonempty(t.cwd) && Number.isFinite(t.updatedAt);
}

function brief(t) {
  const title = (safeText(withoutImages(t.name || '')) || safeText(withoutImages(t.preview || '')) ||
    '新对话').replace(/\s+/g, ' ').trim();
  return { id: t.id, title: title.slice(0, 160), cwd: t.cwd, updatedAt: t.updatedAt };
}

// Keep server cursors intact. Only an individual oversize turn ever needs truncation.
function fitTurn(page) {
  const suffix = '\n（本轮内容较长，完整内容请在电脑查看。）';
  let low = 0, high = budget;
  const { messages } = page;
  const clipped = length => ({
    ...page, messages: messages.map(({ text, ...rest }) => ({
      ...rest, text: text.length <= length ? text : text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '') + suffix
    }))
  });
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (size(clipped(mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  if (!low) throw failure('history_failed');
  return clipped(low);
}

export function createCatalog({ signal, expectedIdentity } = {}) {
  const home = localOptions.env.CODEX_HOME;
  const pending = new Map(), fresh = new Set(), sending = new Set();
  const media = createMedia(home, request);
  let owner = expectedIdentity, seq = 0, ready, proxy, closed;
  const abort = () => stop('aborted');

  function stop(code) {
    if (closed) return;
    closed = code;
    signal?.removeEventListener('abort', abort);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(failure(code));
    }
    pending.clear();
    fresh.clear();
    media.select(null);
    proxy?.close();
  }
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });

  function request(method, params, code = 'host_unavailable') {
    if (closed) return Promise.reject(failure(closed));
    return new Promise((resolve, reject) => {
      const id = 'catalog/' + ++seq;
      const timer = setTimeout(() => stop('host_unavailable'), 20000);
      pending.set(id, { resolve, reject, timer, code });
      try {
        proxy.ws.send(JSON.stringify({ jsonrpc: '2.0', method, params, id }));
      } catch { stop('host_unavailable'); }
    });
  }

  function receive(data, binary) {
    if (closed || binary) return;
    let msg;
    try { msg = JSON.parse(data); } catch { return stop('host_unavailable'); }
    if (msg.method === 'account/updated' && owner && msg.params?.reason !== 'workspaceRoutingReady') {
      void identity().catch(() => stop('account_changed'));
    }
    if (msg.method || !pending.has(msg.id)) return;
    const entry = pending.get(msg.id);
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (!msg.result || msg.error) entry.reject(failure(entry.code));
    else entry.resolve(msg.result);
  }

  async function initialize() {
    proxy = openProxy();
    const { ws } = proxy;
    ws.on('message', receive);
    ws.once('close', () => stop('host_unavailable'));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => stop('host_unavailable'), 15000);
      ws.once('close', () => { clearTimeout(timer); reject(failure(closed)); });
      ws.once('open', () => { clearTimeout(timer); resolve(); });
    });
    const hello = await request('initialize', { clientInfo: { name: 'cloud_dot', version: '1' } });
    if (!nonempty(hello.codexHome) || relative(home, hello.codexHome)) {
      stop('host_unavailable');
      throw failure(closed);
    }
    ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }));
  }

  async function identity() {
    if (closed) throw failure(closed);
    await (ready ??= initialize());
    const result = await request('account/read', { refreshToken: false });
    if (closed) throw failure(closed);
    try {
      const current = scope(home, result);
      if (owner != null && current !== owner) throw failure('account_changed');
      owner = current;
      return current;
    } catch {
      stop('account_changed');
      throw failure(closed);
    }
  }

  async function list({ cursor, search } = {}) {
    await identity();
    const page = await request('thread/list', { ...filter, limit: 30, cursor,
      searchTerm: nonempty(search) ? search.trim() : undefined });
    await identity();
    const threads = page.data.filter(visible).map(brief);
    for (const thread of threads) fresh.delete(thread.id);
    return { threads, nextCursor: page.nextCursor ?? null };
  }

  async function get(id) {
    if (!validId(id)) throw failure('thread_unavailable');
    await identity();
    const page = await request('thread/list', { ...filter, limit: 1, includedThreadIds: [id] },
      'thread_unavailable');
    let thread = page.data.find(t => t.id === id && visible(t));
    if (thread) fresh.delete(id);
    // Unsaved drafts cannot appear in the index. Only this exact connection's
    // own newly created, still-empty threads qualify for the exception.
    if (!thread && fresh.has(id) && !page.data.length) {
      const draft = await request('thread/read', { threadId: id, includeTurns: false }, 'thread_unavailable');
      const t = draft.thread;
      if (t?.id === id && visible(t) && !t.preview && t.status?.type === 'idle') thread = t;
    }
    await identity();
    if (!thread) throw failure('thread_unavailable');
    return brief(thread);
  }

  async function history(id, { cursor } = {}) {
    const thread = await get(id);
    media.select(id);
    if (fresh.has(id)) return { messages: [], nextCursor: null };
    for (let limit = 12; limit > 0; limit = Math.floor(limit / 2)) {
      // The SDK summary omits follow-up user messages in the same turn.
      // Only messages()'s filtered projection may leave the computer.
      const page = await request('thread/turns/list', {
        threadId: id, sortDirection: 'desc', itemsView: 'full', limit, cursor
      }, 'history_failed');
      await identity();
      const out = { messages: [], nextCursor: page.nextCursor ?? null };
      for (const turn of page.data.reverse()) out.messages.push(...await media.messages(thread, turn, safeText));
      await identity();
      if (size(out) <= budget) return out;
      if (page.data.length === 1) return fitTurn(out);
    }
    throw failure('history_failed');
  }

  async function image(threadId, imageId) {
    if (!validId(imageId)) throw failure('image_unavailable');
    await get(threadId);
    const result = media.get(threadId, imageId);
    if (!result) throw failure('image_unavailable');
    return result;
  }

  async function create(cwd) {
    if (!nonempty(cwd) || !isAbsolute(cwd)) throw failure('create_failed');
    await identity();
    const { thread } = await request('thread/start', { cwd }, 'create_failed');
    await identity();
    if (!visible(thread) || relative(thread.cwd, cwd)) throw failure('create_failed');
    fresh.add(thread.id);
    media.select(thread.id);
    return brief(thread);
  }

  async function send(id, text, options = {}) {
    if (sending.has(id)) throw failure('thread_busy');
    sending.add(id);
    try {
      // Do not reset another thread's image cache after an asynchronous lookup.
      media.select(id);
      const thread = await get(id);
      const { onApproval, onSteerReady } = options;
      const exposeSteer = onSteerReady && (steer => onSteerReady(async (text, image) => {
        await get(id);
        if (signal?.aborted || closed) throw failure('aborted');
        await steer(text, image);
      }));
      const guarded = onApproval && (async (details, canceled) => {
        await identity();
        if (canceled.aborted) return;
        const decision = await onApproval(details, canceled);
        await identity();
        return decision;
      });
      const items = [];
      const answer = await sendConnectedTurn(proxy.ws, id, text,
        { ...options, onSteerReady: exposeSteer, onApproval: guarded, onImage: item => items.push(item) },
        fresh.has(id) ? 'new' : 'resume');
      fresh.delete(id);
      await identity();
      items.push({ type: 'agentMessage', text: answer });
      const [message] = await media.messages(thread, { items, status: 'completed' }, safeText, true);
      await identity();
      if (!message) throw failure('no_reply');
      return message.images ? { text: message.text, images: message.images } : message.text;
    } catch (error) {
      if (closed === 'account_changed') throw failure(closed);
      throw error;
    } finally { sending.delete(id); }
  }

  return { identity, list, get, history, image, create, send, close: abort };
}
