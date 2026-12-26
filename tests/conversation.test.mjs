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

// Wire the official proxy's two pipes to an entirely in-memory fixture.
// No network listener, Codex process, actual home or user data.
process.env.CODEX_HOME = join(tmpdir(), 'cloud-dot-' + randomUUID());
const { sendTurn } = await import('../plugins/cloud-dot/conversation.mjs');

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
