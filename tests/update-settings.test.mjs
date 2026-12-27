import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { deviceManager } from '../plugins/cloud-dot/device-manager.mjs';
import { credentials, openFrame, seal, secret } from '../plugins/cloud-dot/link.mjs';
import { startPairing } from '../plugins/cloud-dot/pairing.mjs';
import { panelCalls, panelCapabilities, resources } from '../plugins/cloud-dot/panel.mjs';
import { normalizeRelayOrigin } from '../plugins/cloud-dot/relay-settings.mjs';
import { scheduleCheck, stopChecks, wakeBusy } from '../plugins/cloud-dot/wake.mjs';

const { readTool, updateTool } = panelCapabilities.extensions['openai/settings'];
const origin = 'https://relay.example';

test('a running connector serves the pairing panel after its installation files are gone', t => {
  const [{ uri }] = resources('resources/list').resources;
  const reader = t.mock.method(fs, 'readFileSync', () => { throw Error('installation_removed'); });
  try {
    syncBuiltinESMExports();
    assert.match(resources('resources/read', { uri }).contents[0].text, /cloud_dot_panel_open/);
    assert.equal(reader.mock.callCount(), 0);
  } finally {
    reader.mock.restore();
    syncBuiltinESMExports();
  }
});

test('signed settings show a default-on switch and save either field without touching the other', async () => {
  let enabled = true, relayOrigin = '', status = { phase: 'idle' };
  const writes = [];
  const call = panelCalls({
    relayOrigin: async () => relayOrigin,
    async setRelayOrigin(value) {
      writes.push('relay');
      return relayOrigin = normalizeRelayOrigin(value);
    }
  }, {
    enabled: async () => enabled, status: () => status,
    async setEnabled(value) { writes.push('toggle'); enabled = value; }
  });
  const read = async () => (await call(readTool, {})).structuredContent;
  const save = async set => (await call(updateTool, { set })).structuredContent.values;
  const { schema, values, layout } = await read();
  const field = schema.properties.autoUpdate;
  assert.equal(field.title, '自动更新');
  assert.equal(field.type, 'boolean');
  assert.equal(field.default, true);
  assert.deepEqual(values, { relayOrigin: '', autoUpdate: true });
  assert.equal(layout[0].items[0].tool, 'cloud_dot_pair');
  assert.equal(layout.at(-1).items[0].property, 'autoUpdate');
  assert.deepEqual(await save({ autoUpdate: false }), { relayOrigin: '', autoUpdate: false });
  assert.match((await read()).schema.properties.autoUpdate.description, /已关闭/);
  assert.deepEqual(await save({ relayOrigin: 'relay.example' }), { relayOrigin: origin, autoUpdate: false });
  assert.deepEqual(await save({ autoUpdate: true, relayOrigin: '' }), { relayOrigin: '', autoUpdate: true });
  assert.deepEqual(writes, ['toggle', 'relay', 'relay', 'toggle']);
  for (const phase of ['checking', 'downloading', 'waiting', 'installed', 'error', 'disabled', 'rollback']) {
    status = { phase, version: 'https://site.example/?token=private', reason: 'private' };
    const next = await read();
    assert.ok(next.schema.properties.autoUpdate.description);
    assert.doesNotMatch(JSON.stringify(next), /site\.example|private/);
  }
  status = { phase: 'installed', version: '1.12.31' };
  assert.match((await read()).schema.properties.autoUpdate.description, /1\.12\.31.*下次启动/);
});

test('invalid settings and denied relay changes cannot change auto-update or disclose submitted data', async () => {
  let toggles = 0, relays = 0;
  const call = panelCalls({
    async setRelayOrigin() { relays++; throw Object.assign(Error('private'), { code: 'relay_locked' }); },
    relayOrigin: async () => origin
  }, {
    async setEnabled() { toggles++; throw Error('private'); }
  });
  for (const args of [
    null, {}, { set: {} }, { set: [] }, { set: { autoUpdate: 'private', relayOrigin: origin } },
    { set: { autoUpdate: true, relayOrigin: 7 } }, { set: { autoUpdate: false, private: true } },
    { set: { autoUpdate: true }, private: true }
  ]) {
    const result = await call(updateTool, args);
    assert.equal(result.isError, true);
    assert.ok(result.content[0].text);
    assert.doesNotMatch(JSON.stringify(result), /private|relay\.example/);
  }
  assert.equal(relays, 0);
  const denied = await call(updateTool, { set: { relayOrigin: origin, autoUpdate: false } });
  assert.match(denied.content[0].text, /解除配对/);
  assert.equal(relays, 1);
  assert.equal(toggles, 0);
  const failed = await call(updateTool, { set: { autoUpdate: true } });
  assert.match(failed.content[0].text, /自动更新/);
  assert.doesNotMatch(JSON.stringify(failed), /private|relay\.example/);
});

test('queued device operations and scheduled wake tests delay an upgrade until idle', async () => {
  const device = deviceManager({}, { load: async () => null }, { read: async () => '' });
  assert.equal(device.busy, false);
  const status = device.status();
  assert.equal(device.busy, true);
  assert.equal(await status, 'relay_missing');
  assert.equal(device.busy, false);
  await assert.rejects(device.openPanel(), /relay_missing/);
  assert.equal(device.busy, false);
  device.stop();
  assert.equal(wakeBusy(), false);
  try {
    scheduleCheck(randomUUID(), randomUUID());
    assert.equal(wakeBusy(), true);
  } finally { stopChecks(); }
  assert.equal(wakeBusy(), false);
});

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await wait(10);
  }
  assert.fail('Timed out waiting for an in-memory pairing event');
}

test('pairing, verification, approvals and another connected desktop defer updates, an idle phone does not', async t => {
  const restored = { bindingId: randomUUID(), identity: 'fixture', secret: secret(), relayOrigin: origin };
  const identity = await credentials(restored.secret);
  const threadId = randomUUID(), client = randomUUID();
  const frames = [];
  const socket = { readyState: 1, close() {}, send(data) { frames.push(data); } };
  const fixture = {
    origin, socket: () => socket, store: { isCurrent: async () => true },
    createCatalog: () => ({
      identity: async () => restored.identity, close() {},
      get: async () => ({ id: threadId, cwd: '/fixture' }),
      history: async () => ({ messages: [] }),
      async send(id, text, { onApproval, signal }) {
        await onApproval({ kind: 'command', command: 'fixture' }, signal);
        return 'done';
      }
    })
  };
  const initial = await startPairing(null, fixture);
  assert.equal(initial.busy, true);
  initial.close();
  assert.equal(initial.busy, false);
  const pair = await startPairing(null, { ...fixture, restored });
  t.after(() => pair.close());
  assert.equal(pair.busy, true);
  const peer = online => socket.onmessage({ data: JSON.stringify({ type: 'peer', online }) });
  peer(false);
  await until(() => !pair.busy);
  peer(true);
  async function next(type) {
    for (;;) {
      await until(() => frames.length);
      const packet = await openFrame(identity, 'desktop', frames.shift());
      if (packet.type === type) return packet;
    }
  }
  const { challenge } = await next('challenge');
  assert.equal(pair.busy, true);
  let seq = 0;
  async function send(packet) {
    const data = await seal(identity, 'phone', { ...packet, client, challenge, seq: ++seq });
    socket.onmessage({ data });
  }
  await send({ type: 'hello', scope: 'device-v1', perThread: true });
  await next('ready');
  await until(() => !pair.busy);
  assert.equal(pair.state().online, true);
  await send({ type: 'select', id: randomUUID(), threadId });
  await next('result');
  await send({ type: 'message', id: randomUUID(), threadId, text: 'fixture' });
  const approval = await next('approval');
  assert.equal(pair.busy, true);
  await send({ type: 'decision', id: approval.id, choice: 'decline', threadId });
  await next('reply');
  await until(() => !pair.busy);
  socket.onclose({ code: 4009 });
  assert.equal(pair.state().pairedElsewhere, true);
  assert.equal(pair.busy, true);
});
