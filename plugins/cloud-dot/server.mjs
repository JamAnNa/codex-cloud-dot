// Local diagnostics stay offline. Pairing requires a user request and local approval.
import { readFileSync } from 'node:fs';
import { randomUUID, webcrypto } from 'node:crypto';
import { createInterface } from 'node:readline';
import { createHost } from './host.mjs';
import { existingCheck, lastCheck, scheduleCheck, stopChecks, validId, wakeBusy } from './wake.mjs';
import { createUpdater } from './updater.mjs';
import { createCatalog } from './catalog.mjs';
import { deviceManager } from './device-manager.mjs';
import { panelCapabilities, panelTools, panelCalls, resources } from './panel.mjs';

globalThis.crypto ??= webcrypto;

const { name, version } = JSON.parse(readFileSync(new URL('./plugin.json', import.meta.url), 'utf8'));
const protocols = ['2025-11-25', '2025-06-18', '2025-03-26'];
const startedAt = new Date().toISOString();
const host = createHost();
const device = deviceManager(host);
const tool = {
  name: 'cloud_dot_status',
  description: '检查本地 Cloud DOT 连接器。共享服务离线时尝试启动本机 Codex 服务，不发送自检消息。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true }
};

const wakeTest = {
  name: 'cloud_dot_wake_test',
  description: '仅在用户明确要求测试唤醒时使用。两秒后向当前对话发送一条固定自检消息，可能消耗一次模型额度。请勿自动重试。',
  inputSchema: {
    type: 'object',
    properties: {
      confirm: { type: 'boolean', const: true, description: '用户已明确要求发送自检消息' },
      requestId: { type: 'string', format: 'uuid', description: '使用状态检查返回的 nextRequestId。同一次操作重试时必须复用原值。' }
    },
    required: ['confirm', 'requestId'], additionalProperties: false
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false }
};

const unpair = {
  name: 'cloud_dot_unpair',
  description: '仅在用户要求解除本设备的配对时使用。对所有对话生效，不撤销已提交的任务。',
  inputSchema: { type: 'object', properties: { confirm: { type: 'boolean', const: true } },
    required: ['confirm'], additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
};
const tools = [tool, wakeTest, unpair, ...panelTools];
const updates = createUpdater({
  version,
  busy: () => device.busy || wakeBusy(),
  async idle() {
    if (await host.ensure() !== 'ready') return false;
    const catalog = createCatalog({ signal: AbortSignal.timeout(20000) });
    try { return await catalog.idle(); }
    finally { catalog.close(); }
  }
});
const callPanel = panelCalls(device, updates);

async function status(thread) {
  return {
    version,
    connector: 'ready',
    update: updates?.status(),
    startedAt,
    uptimeSeconds: Math.floor(process.uptime()),
    threadContext: Boolean(thread),
    localHost: await host.ensure(),
    wakeTest: lastCheck(thread),
    nextRequestId: randomUUID(),
    mobilePairing: await device.status().catch(() => 'storage_unavailable'),
    scope: 'device'
  };
}

function resultContent(result) {
  return {
    content: [{ type: 'text', text: JSON.stringify(result) }],
    structuredContent: result
  };
}

let phase = 'new';
async function handle(message) {
  const { jsonrpc, id, method, params } = message ?? {};
  const error = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  const ok = result => ({ jsonrpc: '2.0', id, result });
  if (jsonrpc !== '2.0' || typeof method !== 'string') return error(-32600, 'Invalid request');
  if (id === undefined) {
    if (method === 'notifications/initialized' && phase === 'starting') {
      phase = 'ready';
      updates?.start();
      void host.ensure().then(() => device.restore()).catch(() => {});
    }
    return;
  }
  if (typeof id !== 'string' && !Number.isInteger(id)) return error(-32600, 'Invalid request id');
  if (method === 'ping') return ok({});
  if (method === 'initialize') {
    if (phase !== 'new') return error(-32600, 'Already initialized');
    if (typeof params?.protocolVersion !== 'string') return error(-32602, 'Missing protocol version');
    phase = 'starting';
    return ok({
      protocolVersion: protocols.includes(params.protocolVersion) ? params.protocolVersion : protocols[0],
      capabilities: { tools: {}, ...panelCapabilities },
      serverInfo: { name, version }
    });
  }
  if (phase !== 'ready') return error(-32002, 'Not initialized');
  if (method === 'tools/list') return ok({ tools });
  if (method.startsWith('resources/')) {
    const data = resources(method, params);
    return data ? ok(data) : error(-32602, 'Unknown resource');
  }
  if (method !== 'tools/call') return error(-32601, 'Method not found');
  if (!tools.some(t => t.name === params?.name)) return error(-32602, 'Unknown tool');
  const args = params.arguments === undefined ? {} : params.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return error(-32602, 'Expected object');
  const thread = validId(params._meta?.threadId) ? params._meta.threadId : null;
  if (params.name === tool.name) {
    if (Object.keys(args).length) return error(-32602, 'This tool takes no arguments');
    return ok(resultContent(await status(thread)));
  }
  if (panelTools.some(t => t.name === params.name)) return ok(await callPanel(params.name, args));
  if (params.name === unpair.name) {
    if (args.confirm !== true || Object.keys(args).length !== 1) return error(-32602, 'Explicit confirmation required');
    try { await device.unpair(); }
    catch { return error(-32603, '无法确认已解除，请检查当前用户的设备存储权限，再重试。'); }
    return ok(resultContent({ mobilePairing: 'unpaired' }));
  }
  if (Object.keys(args).length !== 2 || args.confirm !== true || !validId(args.requestId)) {
    return error(-32602, 'Use confirm=true and the nextRequestId from cloud_dot_status. No other arguments.');
  }
  if (!thread) return ok({ isError: true, content: [{ type: 'text', text: 'Codex 未提供当前对话 ID。未发送消息，请在已保存的本地对话中重试。' }] });
  const previous = existingCheck(thread, args.requestId);
  if (previous) return ok(resultContent(previous));
  const state = await host.ensure();
  if (state !== 'ready') {
    const text = state === 'cli_missing'
      ? '未找到 Codex CLI，未发送消息。请确认电脑上的 codex 命令可用，再开启新对话测试。'
      : '共享服务尚未就绪，未发送消息。请检查 Codex CLI 版本和当前用户的配置目录权限，然后重新检查 Cloud DOT 状态。';
    return ok({ isError: true, content: [{ type: 'text', text }] });
  }
  return ok(resultContent(scheduleCheck(thread, args.requestId)));
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
function shutdown() {
  updates?.stop();
  device.stop();
  stopChecks();
  host.close();
}
process.once('exit', shutdown);
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => process.exit(0));
// The line iterator can still have complete requests buffered after stdin ends.
// Drain those requests before releasing the device manager below.
for await (const line of lines) {
  let response;
  try {
    response = await handle(JSON.parse(line));
  } catch {
    response = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
  }
  if (response) process.stdout.write(JSON.stringify(response) + '\n');
}
shutdown();
