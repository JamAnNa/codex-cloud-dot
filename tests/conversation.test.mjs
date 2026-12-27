import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { test } from 'node:test';
import { WebSocketServer } from '../plugins/cloud-dot/vendor/ws/wrapper.mjs';
import { screenshot } from './fixture-image.mjs';

// Wire the official proxy's two pipes to an entirely in-memory fixture.
// No network listener, Codex process, actual home or user data.
process.env.CODEX_HOME = join(tmpdir(), 'cloud-dot-' + randomUUID());
const { sendTurn, sendConnectedTurn } = await import('../plugins/cloud-dot/conversation.mjs');

function fakeProxy(t, run, onResponse) {
  const calls = [];
  t.mock.method(childProcess, 'spawn', (_, args) => {
    assert.deepEqual(args, ['app-server', 'proxy', '--sock',
      join(process.env.CODEX_HOME, 'app-server-control', 'app-server-control.sock')]);
    const stdin = new PassThrough(), stdout = new PassThrough();
    const socket = Duplex.from({ readable: stdin, writable: stdout });
    socket.on('error', () => {});
    const wss = new WebSocketServer({ noServer: true });
    const server = createServer();
    server.on('upgrade', (req, stream, head) => wss.handleUpgrade(req, stream, head, ws => {
      const emit = msg => ws.send(JSON.stringify(msg));
      ws.on('error', () => {});
      ws.on('message', data => {
        const message = JSON.parse(data);
        const { method, params, id } = message;
        if (method === undefined) onResponse?.(message);
        calls.push(method);
        if (method === 'initialize') emit({ id, result: { codexHome: process.env.CODEX_HOME } });
        if (method === 'thread/resume') {
          assert.deepEqual(params, { threadId: params.threadId, excludeTurns: true });
          emit({ id, result: { thread: { id: params.threadId, status: { type: 'idle' } } } });
        }
        if (method === 'turn/start') run({ emit, id, ...params, disconnect: () => ws.close() });
      });
    }));
    server.emit('connection', socket);
    return Object.assign(new EventEmitter(), { stdin, stdout });
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return calls;
}

test('only terminal assistant text in the matching turn is returned', async t => {
  const threadId = randomUUID(), turnId = randomUUID();
  const calls = fakeProxy(t, ({ emit, id, clientUserMessageId, input }) => {
    assert.deepEqual(input, [{ type: 'text', text: 'demo' }]);
    const item = (item, override = {}) =>
      emit({ method: 'item/completed', params: { threadId, turnId, item, ...override } });
    // Exercise early notifications as well as unrelated deliveries.
    item({ type: 'userMessage', clientId: clientUserMessageId });
    emit({ id, result: { turn: { id: turnId } } });
    item({ type: 'agentMessage', phase: 'commentary', text: 'progress' });
    item({ type: 'agentMessage', phase: 'final_answer', text: 'answer' });
    item({ type: 'commandExecution', text: 'internal' });
    item({ type: 'agentMessage', text: 'other thread' }, { threadId: randomUUID() });
    item({ type: 'agentMessage', text: 'other turn' }, { turnId: randomUUID() });
    emit({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
  });
  assert.equal(await sendTurn(threadId, 'demo', { signal: AbortSignal.timeout(3000) }), 'answer');
  assert.deepEqual(calls, ['initialize', 'initialized', 'thread/resume', 'turn/start']);
});

test('approval stays on the computer, cancellation sends no request or decision', async t => {
  const controller = new AbortController(), statuses = [];
  const calls = fakeProxy(t, ({ emit, id, threadId }) => {
    const turnId = randomUUID();
    emit({ id: 42, method: 'item/permissions/requestApproval', params: { threadId, turnId } });
    emit({ id, result: { turn: { id: turnId } } });
  });
  await assert.rejects(sendTurn(randomUUID(), 'demo', {
    signal: controller.signal,
    onStatus(status) {
      statuses.push(status);
      if (status === 'approval_required') controller.abort();
    }
  }), { code: 'aborted' });
  assert.deepEqual(statuses, ['running', 'approval_required']);
  assert.deepEqual(calls, ['initialize', 'initialized', 'thread/resume', 'turn/start']);
});

test('commentary alone does not become a mobile reply', async t => {
  fakeProxy(t, ({ emit, id, threadId, clientUserMessageId }) => {
    const turnId = randomUUID();
    emit({ id, result: { turn: { id: turnId } } });
    for (const item of [
      { type: 'userMessage', clientId: clientUserMessageId },
      { type: 'agentMessage', text: 'working', phase: 'commentary' }
    ]) emit({ method: 'item/completed', params: { threadId, turnId, item } });
    emit({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
  });
  await assert.rejects(sendTurn(randomUUID(), 'demo', { signal: AbortSignal.timeout(3000) }),
    { code: 'no_reply' });
});

const commandApproval = 'item/commandExecution/requestApproval';
const fileApproval = 'item/fileChange/requestApproval';
const command = { itemId: 'cmd', command: 'Get-Location', cwd: 'C:/fixture' };
const edits = [
  { path: 'new.txt', kind: { type: 'add' }, diff: '+first' },
  { path: 'old.txt', kind: { type: 'update', move_path: 'moved.txt' }, diff: '-before\n+after' }
];
function approvals(t, issue, decide, options = {}) {
  const replies = [], reviews = [], statuses = [];
  fakeProxy(t, ({ emit, id, threadId, clientUserMessageId, disconnect }) => {
    const turnId = randomUUID();
    const notify = (method, params) => emit({ method, params: { threadId, turnId, ...params } });
    const request = (id, method, params) => emit({ id, method, params: { threadId, turnId, ...params } });
    const file = (changes = edits) => notify('item/started', {
      item: { id: 'file', type: 'fileChange', status: 'inProgress', changes }
    });
    const complete = () => {
      notify('item/completed', { item: { type: 'agentMessage', text: 'done' } });
      notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
    };
    emit({ id, result: { turn: { id: turnId } } });
    notify('item/completed', { item: { type: 'userMessage', clientId: clientUserMessageId } });
    issue({ notify, request, file, complete, disconnect });
  }, reply => replies.push(reply));
  const result = sendTurn(randomUUID(), 'test', {
    signal: AbortSignal.timeout(3000),
    onStatus: value => statuses.push(value),
    onApproval: async (details, signal) => {
      reviews.push({ details, signal });
      return decide(details, signal);
    },
    ...options
  });
  return { result, replies, reviews, statuses };
}

test('a resumed command snapshot keeps the original one-time approval valid', async t => {
  const { result, replies, reviews } = approvals(t, ({ notify, request, complete }) => {
    for (let i = 0; i < 2; i++) {
      notify('item/started', { item: {
        id: 'cmd', type: 'commandExecution', status: 'inProgress', command: command.command, cwd: command.cwd
      } });
      request(0, commandApproval, { ...command, kind:'command', environmentId:'local' });
    }
    setImmediate(complete);
  }, () => 'decline');
  assert.equal(await result, 'done');
  assert.equal(reviews.length, 1);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].result.decision, 'decline');
});

test('only explicit one-time decisions answer the exact server request once', async t => {
  const { result, replies, reviews } = approvals(t, ({ notify, request, file, complete }) => {
    notify('item/started', { item: {
      id: 'cmd', type: 'commandExecution', status: 'inProgress', command: command.command, cwd: command.cwd
    } });
    for (let i = 0; i < 2; i++) request(3, commandApproval, {
      ...command, kind: 'command', environmentId: 'local', reason: 'Check directory',
      availableDecisions: ['accept', 'acceptForSession', 'cancel'],
      proposedExecpolicyAmendment: ['Get-Location']
    });
    file();
    request('file-review', fileApproval, { itemId: 'file' });
    setImmediate(complete);
  }, ({ kind }) => kind === 'command' ? 'decline' : 'accept');
  assert.equal(await result, 'done');
  assert.deepEqual(reviews.map(r => r.details), [
    { kind: 'command', command: 'Get-Location', cwd: 'C:/fixture', reason: 'Check directory' },
    { kind: 'file', files: ['new.txt', 'old.txt', 'moved.txt'],
      changes: '新增 new.txt\n+first\n\n修改 old.txt → moved.txt\n-before\n+after' }
  ]);
  assert.deepEqual(replies, [
    { jsonrpc: '2.0', id: 3, result: { decision: 'decline' } },
    { jsonrpc: '2.0', id: 'file-review', result: { decision: 'accept' } }
  ]);
  assert.ok(reviews.every(review => review.signal.aborted));
});

test('foreign or incomplete requests, broader grants and non-command prompts stay local', async t => {
  const { result, replies, reviews, statuses } = approvals(t, ({ notify, request, file, complete }) => {
    let id = 0;
    for (const fields of [
      { threadId: randomUUID() }, { turnId: randomUUID() }, { turnId: null },
      { kind: 'writeStdin' }, { approvalId: 'sandbox-retry' }, { environmentId: 'remote' },
      { networkApprovalContext: {} }, { additionalPermissions: {} }, { cwd: null },
      { command: ' ' }, { availableDecisions: ['acceptForSession'] }
    ]) request(id++, commandApproval, { ...command, ...fields });
    notify('item/started', { item: {
      id: 'cmd', type: 'commandExecution', status: 'inProgress', command: 'Get-Date', cwd: command.cwd
    } });
    request(id++, commandApproval, command);
    request(id++, 'item/permissions/requestApproval', command);
    request(id++, fileApproval, { itemId: 'unrelated' });
    file();
    request(id++, fileApproval, { itemId: 'file', grantRoot: 'C:/' });
    file([...edits, { path: 'unknown.txt', kind: { type: 'delete' } }]);
    request(id++, fileApproval, { itemId: 'file' });
    setImmediate(complete);
  }, () => 'accept');
  assert.equal(await result, 'done');
  assert.deepEqual(reviews, []);
  assert.deepEqual(replies, []);
  assert.ok(statuses.includes('desktop_only'));
});

test('a resolution, changed patch or completed item removes the prompt and blocks a late click', async t => {
  const { result, replies, reviews } = approvals(t, ({ notify, request, file, complete }) => {
    request('review', commandApproval, command);
    notify('serverRequest/resolved', { requestId: 'review' });
    request('review', commandApproval, command);
    file();
    request('old-patch', fileApproval, { itemId: 'file' });
    notify('item/fileChange/patchUpdated', { itemId: 'file', changes: edits.slice(0, 1) });
    request('new-patch', fileApproval, { itemId: 'file' });
    notify('item/completed', { item: { id: 'file', type: 'fileChange', status: 'declined' } });
    setImmediate(complete);
  }, (_, signal) => new Promise(resolve =>
    signal.addEventListener('abort', () => resolve('accept'), { once: true })));
  assert.equal(await result, 'done');
  assert.equal(reviews.length, 3);
  assert.deepEqual(reviews[2].details.files, ['new.txt']);
  assert.ok(reviews.every(review => review.signal.aborted));
  assert.deepEqual(replies, []);
});

test('expired, canceled or non-single approval values never release a request', async t => {
  const decisions = ['acceptForSession', 'cancel', { decision: 'accept' }, undefined];
  const { result, replies, reviews } = approvals(t, ({ request, complete }) => {
    for (let i = 0; i < 5; i++) request(i, commandApproval, { ...command, itemId: String(i) });
    setImmediate(complete);
  }, () => {
    if (!decisions.length) throw Error('expired');
    return decisions.shift();
  });
  assert.equal(await result, 'done');
  assert.equal(reviews.length, 5);
  assert.deepEqual(replies, []);
});

test('connection loss closes the prompt without sending an implicit choice', async t => {
  const { result, replies, reviews } = approvals(t, ({ request, disconnect }) => {
    request(7, commandApproval, command);
    disconnect();
  }, () => new Promise(() => {}));
  await assert.rejects(result, { code: 'unconfirmed' });
  assert.equal(reviews[0].signal.aborted, true);
  assert.deepEqual(replies, []);
});

// Drive both halves of the App Server exchange independently. In particular a
// userMessage may arrive before the turn/steer response or after it.
function liveTurn(mode = 'resume', options = { allowSteer: true }) {
  const ws = new EventEmitter(), controller = new AbortController();
  const threadId = randomUUID(), turnId = randomUUID();
  const calls = [], statuses = [], handles = [], images = [], approvals = [];
  ws.readyState = 1;
  ws.send = data => calls.push(JSON.parse(data));
  const result = sendConnectedTurn(ws, threadId, 'first', {
    signal: controller.signal, ...options,
    onStatus: value => statuses.push(value),
    onSteerReady: handle => handles.push(handle),
    onImage: item => images.push(item),
    onApproval: details => { approvals.push(details); return 'accept'; }
  }, mode);
  const emit = message => ws.emit('message', JSON.stringify(message));
  const reply = (result, call = calls.at(-1)) => emit({ id: call.id, result });
  const reject = message => emit({ id: calls.at(-1).id, error: { code: -32600, message } });
  const resume = (type = 'active') => reply({ thread: { id: threadId, status: { type } } });
  const active = () => reply({ data: [{ id: turnId, status: 'inProgress' }] });
  const item = (item, other = {}) => emit({ method: 'item/completed',
    params: { threadId, turnId, item, ...other } });
  const match = (call = calls.at(-1), other) =>
    item({ type: 'userMessage', clientId: call.params.clientUserMessageId }, other);
  const finish = (status = 'completed') => {
    item({ type: 'agentMessage', text: 'final' });
    emit({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status } } });
  };
  return { ws, controller, threadId, turnId, calls, statuses, handles, images, approvals,
    result, emit, reply, reject, resume, active, item, match, finish };
}

test('an active turn requires opt-in and an independent writer is never steered', async () => {
  for (const options of [{}, { allowSteer: false }, { allowSteer: 'true' }]) {
    const t = liveTurn('resume', options);
    t.resume();
    await assert.rejects(t.result, { code: 'thread_busy' });
    assert.deepEqual(t.calls.map(c => c.method), ['thread/resume']);
  }
  const t = liveTurn();
  t.reject('thread already has an active writer');
  await assert.rejects(t.result, { code: 'thread_in_use' });
  assert.deepEqual(t.calls.map(c => c.method), ['thread/resume']);
});

test('a missing, stale or rejected active turn never falls back to turn/start or a retry', async () => {
  for (const end of [
    t => t.reply({ data: [] }),
    t => { t.finish(); t.active(); }, // The previous turn ended during lookup.
    t => t.reply({ data: [{ id: t.turnId, status: 'completed' }] }),
    t => t.reply({ data: [{ id: '', status: 'inProgress' }] }),
    t => { t.active(); t.reject('no active turn to steer'); },
    t => { t.active(); t.match(); t.reply({ turnId: randomUUID() }); }
  ]) {
    const t = liveTurn();
    t.resume();
    end(t);
    await assert.rejects(t.result, { code: 'steer_failed' });
    assert.ok(t.calls.every(c => c.method !== 'turn/start'));
    assert.ok(t.calls.filter(c => c.method === 'turn/steer').length <= 1);
    assert.deepEqual(t.handles, []);
    assert.deepEqual(t.statuses, []);
  }
});

test('the steer RPC alone cannot unlock input, relay a previous reply or claim delivery', async () => {
  const t = liveTurn();
  t.resume();
  t.active();
  t.reply({ turnId: t.turnId });
  t.match(t.calls.at(-1), { turnId: randomUUID() });
  t.finish();
  await assert.rejects(t.result, { code: 'unconfirmed' });
  assert.deepEqual(t.handles, []);
  assert.deepEqual(t.statuses, ['running']);
});

test('joining uses the latest live turn, waits for both receipts and leaves desktop approvals local', async () => {
  const t = liveTurn();
  const { threadId, turnId } = t;
  t.resume();
  assert.deepEqual(t.calls.at(-1).params, { threadId, sortDirection: 'desc', limit: 1, itemsView: 'notLoaded' });
  t.active();
  const initial = t.calls.at(-1);
  assert.deepEqual(t.calls.map(c => c.method), ['thread/resume', 'thread/turns/list', 'turn/steer']);
  assert.deepEqual(initial.params, { threadId, expectedTurnId: turnId,
    clientUserMessageId: initial.params.clientUserMessageId, input: [{ type: 'text', text: 'first' }] });
  assert.ok(initial.params.clientUserMessageId);
  t.item({ type: 'imageGeneration', status: 'completed', result: 'older' });
  t.match();
  assert.deepEqual(t.handles, []);
  t.reply({ turnId });
  t.match();
  assert.deepEqual(t.statuses, ['running', 'steered']);
  assert.equal(t.handles.length, 1);
  const next = t.handles[0]('补充');
  t.reply({ turnId });
  t.match();
  await next;
  t.emit({ method: commandApproval, id: 42, params: { threadId, turnId, ...command } });
  t.finish();
  assert.equal(await t.result, 'final');
  assert.deepEqual(t.approvals, []);
  assert.ok(t.statuses.includes('desktop_only'));
  assert.deepEqual(t.images, []);
  assert.equal(t.handles.length, 1);
  assert.deepEqual(t.calls.slice(3).map(c => c.method), ['turn/steer']);
});

test('new and idle threads accept multiple same-turn steers with distinct IDs in either receipt order', async () => {
  const png = screenshot();
  for (const mode of ['new', 'resume']) {
    const t = liveTurn(mode);
    if (mode === 'resume') t.resume('idle');
    const initial = t.calls.at(-1);
    assert.equal(initial.method, 'turn/start');
    t.reply({ turn: { id: t.turnId } });
    t.match(initial, { turnId: randomUUID() });
    assert.deepEqual(t.handles, []);
    t.match(initial);
    const [steer] = t.handles;
    await assert.rejects(steer('  '), { code: 'invalid_input' });
    await assert.rejects(steer('', 'https://example.org/a.png'), { code: 'invalid_image' });
    const ids = new Set([initial.id, initial.params.clientUserMessageId]);
    for (const first of ['item', 'rpc']) {
      let confirmed = false;
      const sending = (first === 'item' ? steer('再问一次') : steer('', png)).then(() => { confirmed = true; });
      const call = t.calls.at(-1);
      assert.equal(call.method, 'turn/steer');
      assert.equal(call.params.threadId, t.threadId);
      assert.equal(call.params.expectedTurnId, t.turnId);
      assert.deepEqual(call.params.input, first === 'item' ?
        [{ type: 'text', text: '再问一次' }] : [{ type: 'image', url: png }]);
      ids.add(call.id).add(call.params.clientUserMessageId);
      t.match(call, { threadId: randomUUID() });
      t.match(call, { turnId: randomUUID() });
      const receipt = () => t.reply({ turnId: t.turnId });
      if (first === 'item') t.match(); else receipt();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(confirmed, false);
      if (first === 'item') receipt(); else t.match();
      await sending;
      t.match(); // A duplicate notification cannot grant a second handle.
    }
    assert.equal(ids.size, 6);
    assert.equal(t.handles.length, 1);
    assert.deepEqual(t.statuses, ['running']);
    t.finish();
    assert.equal(await t.result, 'final');
    await assert.rejects(steer('expired'), { code: 'steer_failed' });
    assert.equal(t.calls.filter(c => c.method === 'turn/steer').length, 2);
  }
});

test('a rejected or mismatched steer fails only that submission and is never retried', async () => {
  const t = liveTurn('new');
  t.reply({ turn: { id: t.turnId } });
  t.match();
  const [steer] = t.handles;
  const rejected = steer('rejected');
  t.reject('expected a different active turn id');
  await assert.rejects(rejected, { code: 'steer_failed' });
  const wrong = steer('wrong');
  t.reply({ turnId: randomUUID() });
  await assert.rejects(wrong, { code: 'steer_failed' });
  t.finish();
  assert.equal(await t.result, 'final');
  assert.deepEqual(t.calls.map(c => c.method), ['turn/start', 'turn/steer', 'turn/steer']);
});

test('completion, interruption, cancellation and foreign input close unresolved steering requests', async () => {
  for (const [code, end] of [
    [null, t => t.finish()],
    ['interrupted', t => t.finish('interrupted')],
    ['aborted', t => t.controller.abort()],
    ['unconfirmed', t => t.ws.emit('close')],
    ['unconfirmed', t => t.item({ type: 'userMessage', clientId: randomUUID() })]
  ]) {
    const t = liveTurn('new');
    t.reply({ turn: { id: t.turnId } });
    t.match();
    const [steer] = t.handles;
    const pending = assert.rejects(steer('pending'), { code: 'unconfirmed' });
    t.reply({ turnId: t.turnId });
    end(t);
    if (code) await assert.rejects(t.result, { code });
    else assert.equal(await t.result, 'final');
    await pending;
    await assert.rejects(steer('too late'), { code: 'steer_failed' });
    assert.equal(t.ws.listenerCount('message'), 0);
    assert.equal(t.calls.length, 2);
  }
});
