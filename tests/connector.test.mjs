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
  // No PATH executable or per-user Windows app registration in this fixture.
  // Node can otherwise inherit USERPROFILE on Windows even with an explicit env.
  const reply = spawnSync(process.execPath, [server], {
    input: lines.join('\n') + '\n', timeout: 10000, encoding: 'utf8', windowsHide: true,
    env: { PATH: '', USERPROFILE: '', SystemRoot: process.env.SystemRoot || '', CODEX_HOME: join(tmpdir(), randomUUID()) }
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
  assert.deepEqual(responses[2].result.tools.filter(x => !x._meta?.ui?.visibility).map(x => x.name),
    ['cloud_dot_status', 'cloud_dot_wake_test', 'cloud_dot_unpair']);
  const { content, structuredContent: state } = responses[3].result;
  assert.deepEqual(JSON.parse(content[0].text), state);
  assert.equal(state.connector, 'ready');
  assert.equal(state.mobilePairing, 'relay_missing');
  assert.equal(state.localHost, 'cli_missing');
  assert.equal(state.version, responses[1].result.serverInfo.version);
});

test('settings opens 配对 without a chat, credentials, QR data or a local link', () => {
  const calls = [
    ...handshake,
    request(2, 'tools/list'),
    request(3, 'tools/call', { name: 'cloud_dot_settings_read', arguments: {} }),
    request(4, 'tools/call', { name: 'cloud_dot_pair', arguments: {} }),
    request(5, 'resources/list'),
    request(6, 'tools/call', { name: 'cloud_dot_pair', arguments: { confirm: true } }),
    request(7, 'tools/call', { name: 'cloud_dot_panel_control', arguments: { action:'approve', code:'000000' } })
  ];
  const [hello, list, settings, entry, resources, obsolete, invalid] = run(calls);
  const caps = hello.result.capabilities.experimental['openai/settings'];
  assert.deepEqual(caps, hello.result.capabilities.extensions['openai/settings']);
  const schema = settings.result.structuredContent;
  assert.equal(caps.readTool,'cloud_dot_settings_read');
  const relay = schema.schema.properties.relayOrigin;
  assert.deepEqual(relay, { type: 'string', title: '中转服务器', maxLength: 512 });
  const update = list.result.tools.find(x => x.name === caps.updateTool);
  assert.deepEqual(update.inputSchema.properties.set.properties.relayOrigin, relay);
  const set = update.inputSchema.properties.set;
  assert.equal(set.properties.autoUpdate.type, 'boolean');
  assert.equal(set.minProperties, 1);
  assert.deepEqual(set.required, []);
  assert.equal(set.additionalProperties, false);
  assert.equal('autoUpdate' in schema.schema.properties, false);
  assert.deepEqual(schema.values, { relayOrigin: '' });
  assert.equal(schema.layout[0].items[0].tool,'cloud_dot_pair');
  const tool = list.result.tools.find(x => x.name === schema.layout[0].items[0].tool);
  assert.equal(tool.title,'配对');
  assert.deepEqual(tool.inputSchema.required, []);
  assert.deepEqual(tool._meta.ui.visibility,['app']);
  assert.deepEqual(entry.result, {content:[]});
  assert.equal(resources.result.resources[0].uri,tool._meta.ui.resourceUri);
  assert.ok(obsolete.result.isError);
  assert.equal(invalid.result._meta.panelToken, null);
  const [,, resource] = run([...handshake,request(2,'ping'),
    request(3,'resources/read',{uri: tool._meta.ui.resourceUri})]);
  const {text,mimeType} = resource.result.contents[0];
  assert.equal(mimeType,'text/html;profile=mcp-app');
  assert.match(text, /<title>配对<\/title>/);
  assert.match(text,/cloud_dot_panel_open/);
  assert.doesNotMatch(text, /src="\/page.mjs"|#grant=|#pair=|\/control\b|复制手机邀请|手机配对|data:image\/gif;base64,[a-zA-Z0-9+/]{30}/);
});

test('source installations reject update toggles and unknown settings before changing the relay', () => {
  const name = 'cloud_dot_settings_update';
  const marker = 'unused-setting.example';
  const set = (id, value) => request(id, 'tools/call', { name, arguments: { set: value } });
  const [, toggle, unknown, empty, current] = run([
    ...handshake, set(2, { autoUpdate: true, relayOrigin: marker }),
    set(3, { relayOrigin: marker, extra: true }), set(4, {}),
    request(5, 'tools/call', { name: 'cloud_dot_settings_read', arguments: {} })
  ]);
  for (const { result } of [toggle, unknown, empty]) {
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /设置|自动更新/);
    assert.ok(!JSON.stringify(result).includes(marker));
  }
  assert.deepEqual(current.result.structuredContent.values, { relayOrigin: '' });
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
