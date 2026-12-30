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

// In-memory App Server. Never use a real profile, listener, account or executable.
process.env.CODEX_HOME = join(tmpdir(), 'synthetic-' + randomUUID());
const { createCatalog } = await import('../plugins/cloud-dot/catalog.mjs');
const { deviceView } = await import('../plugins/cloud-dot/device-view.mjs');
const root = {
  id: randomUUID(), source: 'vscode', parentThreadId: null, updatedAt: 123,
  ephemeral: false, cwd: join(tmpdir(), 'fixture'), preview: 'Synthetic seed',
  name: null, turns: [], path: 'never transfer this', modelProvider: 'fixture'
};
const fakeUser = { account: { type: 'chatgpt', workspaceName: 'test', email: 'private@example.invalid' },
  userId: 'synthetic-account', requiresOpenaiAuth: true };

function fixture(t, respond, options) {
  const calls = [];
  t.mock.method(childProcess, 'spawn', (_, args) => {
    assert.deepEqual(args, ['app-server', 'proxy', '--sock',
      join(process.env.CODEX_HOME, 'app-server-control', 'app-server-control.sock')]);
    const stdin = new PassThrough(), stdout = new PassThrough();
    const stream = Duplex.from({ readable: stdin, writable: stdout });
    stream.on('error', () => {});
    const wss = new WebSocketServer({ noServer: true });
    const server = createServer();
    server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => {});
      ws.on('message', data => {
        const msg = JSON.parse(data);
        calls.push(msg);
        if (msg.method === 'initialized') return;
        let result;
        if (msg.method === 'initialize') result = { codexHome: process.env.CODEX_HOME };
        else result = respond(msg.method, msg.params, evt => ws.send(JSON.stringify(evt)));
        if (!result && msg.method === 'account/read') result = fakeUser;
        if (!result && msg.method === 'thread/list') result = { data: [root], nextCursor: null };
        assert.ok(result, 'Unexpected RPC: ' + msg.method);
        ws.send(JSON.stringify({ id: msg.id, result }));
      });
    }));
    server.emit('connection', stream);
    return Object.assign(new EventEmitter(), { stdin, stdout });
  });
  syncBuiltinESMExports();
  const catalog = createCatalog(options);
  t.after(() => {
    catalog.close();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { catalog, calls };
}

test('list and ID queries filter by account, interactive source and current project metadata', async t => {
  const { catalog, calls } = fixture(t, (method, params) => {
    if (method !== 'thread/list') return;
    assert.equal(params.currentAccountOnly, true);
    assert.equal(params.archived, false);
    assert.deepEqual(params.modelProviders, []);
    assert.deepEqual(params.sourceKinds, ['cli', 'vscode', 'appServer']);
    if (params.includedThreadIds) {
      assert.deepEqual(params.includedThreadIds, [root.id]);
      assert.equal(params.limit, 1);
      return { data: [root] };
    }
    assert.equal(params.limit, 30);
    assert.equal(params.sortKey, 'updated_at');
    assert.equal(params.sortDirection, 'desc');
    assert.equal(params.searchTerm, 'fixture');
    assert.equal(params.cursor, 'opaque');
    return { data: [root, { ...root, source: 'appServer', id: randomUUID() },
      { ...root, source: 'cli', id: randomUUID() }, { ...root, ephemeral: true },
      { ...root, source: 'exec' }, { ...root, source: { subAgent: 'review' } },
      { ...root, parentThreadId: randomUUID() }], nextCursor: 'older' };
  });
  const result = await catalog.list({ cursor: 'opaque', search: ' fixture ' });
  assert.equal(result.nextCursor, 'older');
  assert.equal(result.threads.length, 3);
  assert.deepEqual(result.threads[0], { id: root.id, cwd: root.cwd, title: root.preview, updatedAt: 123 });
  assert.deepEqual(await catalog.get(root.id), result.threads[0]);
  assert.match(await catalog.identity(), /^[a-f0-9]{64}$/);
  assert.ok(calls.filter(c => c.method === 'account/read').every(c => c.params.refreshToken === false));
});

test('untrusted IDs cannot request turns, resume or use an unlisted thread', async t => {
  const { catalog, calls } = fixture(t, () => {});
  const foreign = randomUUID();
  await assert.rejects(catalog.history(foreign), { code: 'thread_unavailable' });
  await assert.rejects(catalog.send(foreign, 'test'), { code: 'thread_unavailable' });
  await assert.rejects(catalog.get('invalid'), { code: 'thread_unavailable' });
  assert.ok(!calls.some(c => ['thread/read', 'thread/resume', 'turn/start', 'thread/turns/list'].includes(c.method)));
});

test('selection and pagination each use a single authorized lookup and keep private metadata local', async t => {
  const row = { ...root, cwd: join(tmpdir(), 'private-path', 'workspace', 'project'), name: 'first' };
  const { catalog, calls } = fixture(t, (method, params) => {
    if (method === 'thread/list') {
      assert.deepEqual(params.includedThreadIds, [row.id]);
      assert.equal(params.currentAccountOnly, true);
      assert.equal(params.archived, false);
      return { data: [row] };
    }
    if (method === 'thread/turns/list') {
      assert.equal(params.threadId, row.id);
      assert.equal(params.cursor, row.name === 'first' ? undefined : 'private-cursor');
      return { data: [], nextCursor: params.cursor ? null : 'private-cursor' };
    }
  });
  const view = deviceView(catalog);
  await catalog.identity();
  const expected = ['account/read', 'thread/list', 'account/read', 'thread/turns/list', 'account/read', 'account/read'];
  for (const type of ['select', 'older']) {
    const start = calls.length;
    const result = await view.navigate({ type, threadId: row.id, cursor: 'fake', thread: { title: 'fake' } });
    assert.deepEqual(calls.slice(start).map(c => c.method), expected);
    assert.equal(result.thread.title, row.name);
    assert.equal(result.thread.project, 'workspace / project');
    assert.equal(result.more, type === 'select');
    assert.doesNotMatch(JSON.stringify(result), /private-path|private-cursor|never transfer|cwd|modelProvider|fake/);
    row.name = 'updated';
  }
  const count = calls.length;
  await assert.rejects(view.navigate({type:'older', threadId:row.id}), {code:'list_changed'});
  assert.equal(calls.length, count);
});

test('navigation rejects a changed account before exposing history or selecting the thread', async t => {
  let account = fakeUser;
  const { catalog, calls } = fixture(t, method => {
    if (method === 'account/read') return account;
    if (method === 'thread/turns/list') {
      account = { ...fakeUser, userId: 'other' };
      return { data: [] };
    }
  });
  const view = deviceView(catalog);
  await assert.rejects(view.navigate({type:'select', threadId:root.id}), {code:'account_changed'});
  assert.equal(view.loaded, false);
  assert.equal(view.selected, undefined);
  assert.equal(calls.filter(c => c.method === 'thread/list').length, 1);
});

test('a new unsaved draft still checks its local identity and never requests turns', async t => {
  const draft = { ...root, preview: '', status: { type: 'idle' } };
  const { catalog, calls } = fixture(t, method => {
    if (method === 'thread/list') return { data: [] };
    if (method === 'thread/start' || method === 'thread/read') return { thread: draft };
  });
  await catalog.create(root.cwd);
  const start = calls.length;
  const result = await deviceView(catalog).navigate({ type:'select', threadId:root.id });
  assert.equal(result.thread.id, root.id);
  assert.equal(result.more, false);
  assert.deepEqual(result.messages, []);
  assert.deepEqual(calls.slice(start).map(c => c.method), ['account/read','thread/list','thread/read','account/read']);
  assert.deepEqual(await catalog.history(root.id), { messages: [], nextCursor: null });
});

test('an account change during a list discards all results and blocks subsequent operations', async t => {
  let account = fakeUser;
  const { catalog, calls } = fixture(t, method => {
    if (method === 'account/read') return account;
    if (method === 'thread/list') account = { ...fakeUser, userId: 'other' };
  });
  await assert.rejects(catalog.list(), { code: 'account_changed' });
  const before = calls.length;
  await assert.rejects(catalog.create(root.cwd), { code: 'account_changed' });
  await assert.rejects(catalog.history(root.id), { code: 'account_changed' });
  assert.equal(calls.length, before);
});

test('unidentifiable ChatGPT owner cannot open an account-scoped catalog', async t => {
  const { catalog, calls } = fixture(t, method =>
    method === 'account/read' && { ...fakeUser, userId: null });
  await assert.rejects(catalog.list(), { code: 'account_changed' });
  assert.equal(calls.some(c => c.method === 'thread/list'), false);
});

test('full history preserves same-turn follow-ups but excludes tool output, control content and credentials', async t => {
  const user = text => ({ type: 'userMessage', content: [{ type: 'text', text }] });
  const agent = (text, phase) => ({ type: 'agentMessage', text, phase });
  const turn = (...items) => ({ status: 'completed', items });
  const secret = 'cpakm_fixtureonly';
  const { catalog } = fixture(t, (method, params) => {
    if (method === 'thread/list') return { data: [{ ...root, name: secret }] };
    if (method !== 'thread/turns/list') return;
    assert.deepEqual(params, { threadId: root.id, sortDirection: 'desc', itemsView: 'full',
      limit: 12, cursor: 'previous' });
    return { data: [
      turn(user('next'), agent('working', 'commentary'), user('added from phone'),
        {type: 'reasoning', text: 'internal'}, agent('final', 'final_answer')),
      turn(user('<environment_context>system'), user('# AGENTS.md instructions'),
        { type: 'commandExecution', text: 'internal' }, agent('do not show', 'partial_answer')),
      turn(user('hello https://localhost/#grant=private'), agent(secret + ' #pair=forbidden')),
      turn(user('first'), agent('earlier'))
    ], nextCursor: 'older' };
  });
  const page = await catalog.history(root.id, { cursor: 'previous' });
  assert.equal(page.nextCursor, 'older');
  assert.deepEqual(page.messages, [
    { side: 'me', text: 'first' }, { side: 'computer', text: 'earlier' },
    { side: 'me', text: 'hello [已隐藏授权链接]' }, { side: 'computer', text: '[已隐藏凭据] [已隐藏授权链接]' },
    { side: 'me', text: 'next' }, { side: 'me', text: 'added from phone' }, { side: 'computer', text: 'final' }
  ]);
  assert.equal((await catalog.get(root.id)).title, '[已隐藏凭据]');
});

test('oversize UTF-8 or escaped messages fit the transfer budget and retain the cursor', async t => {
  const { catalog } = fixture(t, method => method === 'thread/turns/list' && {
    data: [{ status: 'completed', items: [
      { type: 'agentMessage', text: '合成🟢\n"'.repeat(10000), phase: 'final_answer' }
    ] }], nextCursor: 'before' });
  const page = await catalog.history(root.id);
  assert.equal(page.nextCursor, 'before');
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 45 * 1024);
  assert.match(page.messages[0].text, /完整内容/);
});

test('saved public progress is opt-in, filtered, ordered and distinct from the final answer', async t => {
  const items = [
    {id:'s1',type:'reasoning',summary:['检查示例'],content:['private']},
    {id:'a1',type:'agentMessage',phase:'commentary',text:'正在核对'},
    {id:'a2',type:'agentMessage',phase:'partial_answer',text:'阶段结果'},
    {id:'s2',type:'reasoning',summary:['private'],moderation:{display:{mode:'hide'}}},
    {id:'a3',type:'agentMessage',phase:'final_answer',text:'完成'}
  ];
  const {catalog}=fixture(t, method => method==='thread/turns/list' && {
    data:[{id:'turn',items,status:'completed'}],nextCursor:null
  });
  const page = await catalog.history(root.id,{progress:true});
  assert.equal(page.messages.length,1);
  const [answer] = page.messages;
  assert.equal(answer.text,'完成');
  assert.deepEqual(answer.progress.map(x=>x.text),['检查示例','正在核对','阶段结果']);
  assert.doesNotMatch(JSON.stringify(page),/private/);
  assert.equal((await catalog.history(root.id)).messages[0].progress,undefined);
});
