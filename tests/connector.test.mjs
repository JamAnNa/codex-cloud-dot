import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const server = fileURLToPath(new URL('../plugins/cloud-dot/server.mjs', import.meta.url));
const request = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
const handshake = [
  request(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } }),
  request(undefined, 'notifications/initialized')
];

function run(lines) {
  // Exercise missing-CLI behavior without reaching any installed daemon.
  const reply = spawnSync(process.execPath, [server], {
    input: lines.join('\n') + '\n', timeout: 10000, encoding: 'utf8', windowsHide: true,
    env: { PATH: '', SystemRoot: process.env.SystemRoot || '', CODEX_HOME: join(tmpdir(), randomUUID()) }
  });
  assert.equal(reply.status, 0, reply.stderr || reply.error?.message);
  assert.equal(reply.stderr, '');
  return reply.stdout.trim().split('\n').map(line => JSON.parse(line));
}

test('status is available only after the MCP handshake and reports no phone pairing', () => {
  const responses = run([
    request(0, 'tools/list'), ...handshake, request(2, 'tools/list'),
    request('3', 'tools/call', { name: 'cloud_dot_status', arguments: {} })
  ]);
  assert.deepEqual(responses.map(x => x.id), [0, 1, 2, '3']);
  assert.equal(responses[0].error.code, -32002);
  assert.equal(responses[1].result.protocolVersion, '2025-11-25');
  assert.deepEqual(responses[2].result.tools.map(x => x.name),
    ['cloud_dot_status', 'cloud_dot_wake_test', 'cloud_dot_pair', 'cloud_dot_unpair']);
  const { content, structuredContent: state } = responses[3].result;
  assert.deepEqual(JSON.parse(content[0].text), state);
  assert.equal(state.connector, 'ready');
  assert.equal(state.mobilePairing, 'unpaired');
  assert.equal(state.localHost, 'cli_missing');
  assert.equal(state.version, responses[1].result.serverInfo.version);
});

test('wake requires host context and confirmation, never accepts text or another thread', () => {
  const name = 'cloud_dot_wake_test';
  const threadId = '01911111-2222-7333-8444-555555555555';
  const requestId = '01911111-2222-7333-8444-666666666666';
  const wake = (id, args, meta) => request(id, 'tools/call', { name, arguments: args, _meta: meta });
  const [, missing, invalid, target, content, noConsent, offline] = run([
    ...handshake,
    wake(2, { confirm: true, requestId }),
    wake(3, { confirm: true, requestId }, { threadId: 'not-an-id' }),
    wake(4, { confirm: true, requestId, threadId }, { threadId }),
    wake(5, { confirm: true, requestId, text: 'synthetic' }, { threadId }),
    wake(6, { requestId }, { threadId }),
    wake(7, { confirm: true, requestId }, { threadId })
  ]);
  for (const result of [missing, invalid, offline]) assert.equal(result.result.isError, true);
  for (const result of [target, content, noConsent]) assert.equal(result.error.code, -32602);
});

test('invalid requests fail without echoing values, then the same session recovers', () => {
  const marker = 'synthetic-private-test-string';
  const responses = run([
    ...handshake, 'malformed-' + marker,
    request(2, 'tools/call', { name: 'cloud_dot_status', arguments: { token: marker } }),
    request(3, 'tools/call', { name: marker }), request(4, marker),
    request(5, 'ping'), request(6, 'tools/call', { name: 'cloud_dot_status' })
  ]);
  assert.equal(JSON.stringify(responses).includes(marker), false);
  assert.deepEqual(responses.slice(1, 5).map(x => x.error.code), [-32700, -32602, -32602, -32601]);
  assert.deepEqual(responses[5].result, {});
  assert.equal(responses[6].result.structuredContent.connector, 'ready');
});
