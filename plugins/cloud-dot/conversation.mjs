// Each send follows one turn. Only explicitly negotiated input may steer it.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, relative } from 'node:path';
import { Duplex } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import WebSocket from './vendor/ws/wrapper.mjs';
import { command, localOptions } from './host.mjs';
import { validId } from './wake.mjs';
import { validImage } from './media.mjs';
import { visibleAnswer } from './live.mjs';

function failure(code) {
  return Object.assign(new Error(code), { code });
}

const present = value => typeof value === 'string' && Boolean(value.trim());
const commandRequest = 'item/commandExecution/requestApproval';
const fileRequest = 'item/fileChange/requestApproval';

// Only server-provided details from this turn. Never read files to build a diff.
function approvalDetails(method, params, item) {
  const { reason, availableDecisions } = params;
  if (!present(params.itemId) || (reason != null && typeof reason !== 'string') ||
      params.grantRoot != null || params.additionalPermissions != null ||
      params.networkApprovalContext != null || params.proposedNetworkPolicyAmendments != null ||
      (availableDecisions != null && (!Array.isArray(availableDecisions) ||
        !availableDecisions.includes('accept')))) return;
  const explanation = reason ? { reason } : {};
  if (method === commandRequest) {
    // Separate callback IDs can represent sandbox retries or subcommands.
    if ((params.kind != null && params.kind !== 'command') || params.approvalId != null ||
        (params.environmentId != null && params.environmentId !== 'local') ||
        (item && item.type !== 'commandExecution')) return;
    const command = params.command ?? item?.command, cwd = params.cwd ?? item?.cwd;
    if (!present(command) || !present(cwd) || (item && (item.command !== command || item.cwd !== cwd))) return;
    return { kind: 'command', command, cwd, ...explanation };
  }
  if (method !== fileRequest || item?.type !== 'fileChange' ||
      !Array.isArray(item.changes) || !item.changes.length) return;
  const files = new Set(), changes = [];
  for (const change of item.changes) {
    const { path, kind, diff } = change ?? {};
    if (!present(path) || !present(diff) || !['add', 'delete', 'update'].includes(kind?.type)) return;
    const moved = kind.move_path;
    if (moved != null && (kind.type !== 'update' || !present(moved))) return;
    files.add(path);
    if (moved) files.add(moved);
    const label = { add: '新增', delete: '删除', update: '修改' }[kind.type];
    changes.push(label + ' ' + path + (moved ? ' → ' + moved : '') + '\n' + diff);
  }
  return { kind: 'file', files: [...files], changes: changes.join('\n\n'), ...explanation };
}

export function openProxy() {
  // The official proxy speaks raw WebSocket bytes. Using its pipes also works
  // on Windows where Node's net.connect(path) can select named pipes.
  const home = localOptions.env.CODEX_HOME;
  const socket = join(home, 'app-server-control', 'app-server-control.sock');
  const proxy = spawn(command, ['app-server', 'proxy', '--sock', socket], {
    ...localOptions, stdio: ['pipe', 'pipe', 'ignore']
  });
  const pipe = Duplex.from({ readable: proxy.stdout, writable: proxy.stdin });
  const ws = new WebSocket('ws://localhost/', {
    createConnection: () => pipe, perMessageDeflate: false, followRedirects: false
  });
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    ws.terminate();
    pipe.destroy();
    if (proxy.pid && proxy.exitCode === null && proxy.signalCode === null) proxy.kill();
  }
  proxy.once('error', close);
  proxy.once('exit', close);
  pipe.on('error', close);
  ws.on('error', close);
  ws.once('close', close);
  return { ws, close };
}

function validate(threadId, text, image) {
  if (image !== undefined && !validImage(image)) throw failure('invalid_image');
  if (!validId(threadId) || typeof text !== 'string' || (!text.trim() && !image)) throw failure('invalid_input');
}

function userInput(text, image) {
  const input = text.trim() ? [{ type: 'text', text }] : [];
  if (image) input.push({ type: 'image', url: image });
  return input;
}

export async function sendTurn(threadId, text, options = {}) {
  validate(threadId, text, options.image);
  if (options.signal?.aborted) throw failure('aborted');
  const proxy = openProxy();
  try {
    return await sendConnectedTurn(proxy.ws, threadId, text, options, 'initialize');
  } finally {
    proxy.close();
  }
}

// Only the creator can stream the initial reply for an unsaved thread.
export async function sendConnectedTurn(ws, threadId, text,
  { signal, onStatus, onApproval, image, onImage, allowSteer = false, onSteerReady, onClientInput, onAction, progress } = {}, mode = 'resume') {
  validate(threadId, text, image);
  if (signal?.aborted) throw failure('aborted');
  const home = localOptions.env.CODEX_HOME;
  const clientId = randomUUID();
  const requestId = stage => mode === 'initialize' ? stage : clientId + '/' + stage;
  return new Promise((resolve, reject) => {
    let done = false, sent = false, turnId, answer, matched = false, lastStatus, generated = false;
    let fileEnvironment, expectedTurnId;
    const media = [];
    let step, sequence = 0;
    const early = [];
    const items = new Map(), approvals = new Map(), seen = new Set();
    const steers = new Map(), messageIds = new Map();

    function finish(code) {
      if (done) return;
      done = true;
      clearTimeout(handshake);
      ws.off('open', initialize);
      ws.off('message', receive);
      ws.off('error', lost);
      ws.off('close', lost);
      signal?.removeEventListener('abort', abort);
      for (const id of approvals.keys()) dismiss(id);
      for (const pending of steers.values()) settle(pending, 'unconfirmed');
      messageIds.clear();
      if (code) reject(failure(code));
      else resolve(answer);
    }
    const abort = () => finish('aborted');
    const lost = () => finish(sent ? 'unconfirmed' : 'host_unavailable');
    const handshake = setTimeout(lost, 20000);
    signal?.addEventListener('abort', abort, { once: true });
    ws.on('error', lost);
    ws.once('close', lost);

    function send(method, params, id) {
      ws.send(JSON.stringify({ jsonrpc: '2.0', method, params, id }));
    }

    function status(value) {
      if (lastStatus === value) return;
      lastStatus = value;
      onStatus?.(value);
    }

    function dismiss(id) {
      const pending = approvals.get(id);
      if (!pending) return;
      approvals.delete(id);
      pending.controller.abort();
    }

    function dismissItem(itemId, changed = false) {
      for (const [id, pending] of approvals) {
        if (pending.itemId !== itemId) continue;
        dismiss(id);
        if (changed) status('desktop_only');
      }
    }

    async function review(id, method, params) {
      if (seen.has(id)) return;
      seen.add(id);
      status('approval_required');
      if (done || typeof onApproval !== 'function') return;
      // Joining an existing turn never transfers its approval authority.
      if (expectedTurnId || !matched || params.turnId !== turnId ||
          (!Number.isSafeInteger(id) && !present(id))) return status('desktop_only');
      const details = approvalDetails(method, params, items.get(params.itemId));
      if (!details) return status('desktop_only');
      const controller = new AbortController();
      approvals.set(id, { itemId: params.itemId, controller });
      let decision;
      try {
        decision = await onApproval(details, controller.signal);
      } catch {
        // An expired or disconnected phone makes no decision.
      }
      if (done || controller.signal.aborted) return;
      if (decision !== 'accept' && decision !== 'decline') {
        dismiss(id);
        return status('desktop_only');
      }
      // Only this JSON-RPC request can be answered, once. Never relay an
      // arbitrary object, session grant, policy amendment or cancellation.
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, result: { decision } }));
    }

    function request(method, params) {
      step = method;
      send(method, params, requestId(++sequence));
    }

    function initialize() {
      request('initialize', { clientInfo: { name: 'cloud_dot', version: '1' } });
    }

    function start() {
      sent = true;
      onClientInput?.(clientId);
      const params = { threadId, clientUserMessageId: clientId, input: userInput(text, image) };
      if (expectedTurnId) request('turn/steer', { ...params, expectedTurnId });
      else request('turn/start', params);
    }

    // The RPC response and the matching userMessage can arrive in either order.
    function settle(pending, code) {
      if (!code && !(pending.accepted && pending.observed)) return;
      if (!steers.delete(pending.id)) return;
      clearTimeout(pending.timer);
      if (code) {
        if (code === 'steer_failed') messageIds.delete(pending.clientId);
        pending.reject(failure(code));
      } else pending.resolve();
    }

    async function steer(text, image) {
      if (done || !matched || ws.readyState !== WebSocket.OPEN) throw failure('steer_failed');
      validate(threadId, text, image);
      const id = randomUUID(), clientId = randomUUID();
      return new Promise((resolve, reject) => {
        const pending = { id, clientId, resolve, reject };
        steers.set(id, pending);
        messageIds.set(clientId, id);
        onClientInput?.(clientId);
        pending.timer = setTimeout(() => settle(pending, 'unconfirmed'), 20000);
        try {
          send('turn/steer', { threadId, expectedTurnId: turnId, clientUserMessageId: clientId,
            input: userInput(text, image) }, id);
        } catch {
          settle(pending, 'unconfirmed');
        }
      });
    }

    function userMessage(id) {
      if (id === clientId) {
        if (matched) return;
        matched = true;
        if (expectedTurnId) status('steered');
        if (!done && allowSteer === true) onSteerReady?.(steer);
        return;
      }
      const token = messageIds.get(id);
      if (!token) return finish('unconfirmed');
      const pending = steers.get(token);
      if (!pending || pending.observed) return;
      pending.observed = true;
      answer = undefined;
      settle(pending);
    }

    function reply({ id: token, result, error }) {
      const pending = steers.get(token);
      if (pending) {
        if (error || result?.turnId !== turnId) return settle(pending, 'steer_failed');
        // A userMessage can wait for a long-running tool or stream.
        // Bound the RPC only; turn completion, loss and abort settle missing items.
        clearTimeout(pending.timer);
        pending.accepted = true;
        return settle(pending);
      }
      if (!step || token !== requestId(sequence)) return;
      const method = step;
      step = undefined;
      if (method === 'initialize') {
        if (!result?.codexHome || relative(home, result.codexHome)) return lost();
        send('initialized', {});
        request('thread/resume', { threadId, excludeTurns: true });
      } else if (method === 'thread/resume') {
        if (error?.code === -32600 && /already has an active writer/i.test(error.message)) {
          return finish('thread_in_use');
        }
        if (error || result?.thread?.id !== threadId) return finish('resume_failed');
        if (result.thread.status?.type === 'active') {
          if (allowSteer !== true) return finish('thread_busy');
          return request('thread/turns/list', {
            threadId, sortDirection: 'desc', limit: 1, itemsView: 'notLoaded'
          });
        }
        if (result.thread.status?.type !== 'idle') return finish('resume_failed');
        start();
      } else if (method === 'thread/turns/list') {
        const turns = result?.data;
        if (error || !Array.isArray(turns) || turns.length !== 1 ||
            turns[0]?.status !== 'inProgress' || !validId(turns[0].id)) return finish('steer_failed');
        expectedTurnId = turns[0].id;
        start();
      } else {
        if (method === 'turn/steer') {
          if (error || result?.turnId !== expectedTurnId) return finish('steer_failed');
          turnId = expectedTurnId;
        } else {
          if (error) return finish('turn_failed');
          turnId = result?.turn?.id;
          if (!turnId) return lost();
        }
        clearTimeout(handshake);
        status('running');
        for (const message of early) event(message);
        early.length = 0;
      }
    }

    function event({ method, params, id }) {
      if (done || params?.threadId !== threadId) return;
      // If the resumed turn ended during lookup, the new head can be a different task.
      if (!sent) {
        if (step === 'thread/turns/list' && method === 'turn/completed') finish('steer_failed');
        return;
      }
      if (id === undefined && !['turn/plan/updated', 'thread/status/changed', 'item/started', 'item/completed',
        'item/fileChange/patchUpdated', 'serverRequest/resolved', 'turn/completed'].includes(method)) return;
      // Notifications can overtake the response to turn/start or turn/steer.
      if (!turnId) {
        early.push({ method, params, id });
        return;
      }
      if (id !== undefined) {
        if (params.turnId == null || params.turnId === turnId) {
          void review(id, method, params).catch(lost);
        }
        return;
      }
      if (method === 'serverRequest/resolved') {
        seen.add(params.requestId);
        dismiss(params.requestId);
        return;
      }
      if (method === 'thread/status/changed') {
        const flags = params.status?.activeFlags;
        if (flags?.includes('waitingOnApproval') || flags?.includes('waitingOnUserInput')) {
          if (lastStatus !== 'desktop_only') status('approval_required');
        } else if (params.status?.type === 'active') {
          status('running');
        }
        return;
      }
      if (method !== 'turn/completed' && params.turnId !== turnId) return;
      if (method === 'turn/plan/updated') {
        if (!expectedTurnId || matched) progress?.plan(params);
        return;
      }
      if (method === 'item/started') {
        const { item } = params;
        if (item.status === 'inProgress' && ['commandExecution', 'fileChange'].includes(item.type)) {
          // A mid-turn resume can repeat the same item and approval request.
          // Invalidate only if the content actually differs.
          if (isDeepStrictEqual(items.get(item.id), item)) return;
          dismissItem(item.id, true);
          items.set(item.id, item);
        }
      } else if (method === 'item/fileChange/patchUpdated') {
        const item = items.get(params.itemId);
        if (item?.type !== 'fileChange') return;
        // An already displayed patch must never authorize different edits.
        dismissItem(item.id, true);
        item.changes = params.changes;
      } else if (method === 'item/completed') {
        const { item } = params;
        dismissItem(item.id);
        items.delete(item.id);
        if (item.type === 'userMessage') return userMessage(item.clientId);
        // A joined turn can still be streaming a reply to the previous input.
        if (expectedTurnId && !matched) return;
        progress?.item(item);
        if (onAction && ['commandExecution','fileChange'].includes(item.type)) onAction(item);
        if (onImage && (item.type === 'imageView' || item.type === 'imageGeneration')) {
          if (item.type === 'imageGeneration' && item.status === 'completed' && !item.failure) generated = true;
          media.push(item);
        }
        if (item.type !== 'agentMessage') return;
        fileEnvironment = item.fileEnvironment;
        answer = visibleAnswer(item) ? item.text : null;
      } else if (params.turn?.id === turnId) {
        if (params.turn.status === 'interrupted') return finish('interrupted');
        if (params.turn.status !== 'completed') return finish('turn_failed');
        if (!matched) return finish('unconfirmed');
        if (answer === null || (!generated && !present(answer))) return finish('no_reply');
        for (const item of media) {
          if (item.type === 'imageView' && fileEnvironment && fileEnvironment.environmentId !== 'local') continue;
          onImage(item);
        }
        answer ??= '';
        finish();
      }
    }

    function receive(data, binary) {
      if (done) return;
      try {
        if (binary) return lost();
        const msg = JSON.parse(data);
        if (msg.method) event(msg);
        else reply(msg);
      } catch {
        lost();
      }
    }
    ws.on('message', receive);
    if (mode === 'initialize') {
      ws.once('open', initialize);
    } else if (ws.readyState !== WebSocket.OPEN) {
      lost();
    } else if (mode === 'new') {
      start();
    } else {
      request('thread/resume', { threadId, excludeTurns: true });
    }
  });
}
