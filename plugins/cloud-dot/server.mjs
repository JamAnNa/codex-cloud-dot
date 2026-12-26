// Cloud DOT local diagnostics. No web listener or external relay.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { checkHost, existingCheck, lastCheck, scheduleCheck, stopChecks, validId } from './wake.mjs';

const { name, version } = JSON.parse(readFileSync(new URL('./plugin.json', import.meta.url), 'utf8'));
const protocols = ['2025-11-25', '2025-06-18', '2025-03-26'];
const startedAt = new Date().toISOString();
const tool = {
  name: 'cloud_dot_status',
  description: '检查当前 Codex 进程能否与本地 Cloud DOT 连接器通信。不会配对设备、访问对话或发送网络请求。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true }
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

async function status(thread) {
  return {
    version,
    connector: 'ready',
    startedAt,
    uptimeSeconds: Math.floor(process.uptime()),
    threadContext: Boolean(thread),
    localHost: await checkHost(),
    wakeTest: lastCheck(thread),
    nextRequestId: randomUUID(),
    mobilePairing: 'not_implemented'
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
    if (method === 'notifications/initialized' && phase === 'starting') phase = 'ready';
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
      capabilities: { tools: {} },
      serverInfo: { name, version }
    });
  }
  if (phase !== 'ready') return error(-32002, 'Not initialized');
  if (method === 'tools/list') return ok({ tools: [tool, wakeTest] });
  if (method !== 'tools/call') return error(-32601, 'Method not found');
  if (params?.name !== tool.name && params?.name !== wakeTest.name) return error(-32602, 'Unknown tool');
  const args = params.arguments === undefined ? {} : params.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return error(-32602, 'Expected object');
  const thread = validId(params._meta?.threadId) ? params._meta.threadId : null;
  if (params.name === tool.name) {
    if (Object.keys(args).length) return error(-32602, 'This tool takes no arguments');
    return ok(resultContent(await status(thread)));
  }
  if (Object.keys(args).length !== 2 || args.confirm !== true || !validId(args.requestId)) {
    return error(-32602, 'Use confirm=true and the nextRequestId from cloud_dot_status. No other arguments.');
  }
  if (!thread) return ok({ isError: true, content: [{ type: 'text', text: 'Codex 未提供当前对话 ID。未发送消息，请在已保存的本地对话中重试。' }] });
  const previous = existingCheck(thread, args.requestId);
  if (previous) return ok(resultContent(previous));
  const host = await checkHost();
  if (host !== 'ready') {
    const text = host === 'cli_missing'
      ? '未找到 Codex CLI，未发送消息。请确认电脑上的 codex 命令可用，再开启新对话测试。'
      : '无法连接 Codex 本机服务，未发送消息。请先确认本机后台服务已启动，并在连接该服务的对话中重试。';
    return ok({ isError: true, content: [{ type: 'text', text }] });
  }
  return ok(resultContent(scheduleCheck(thread, args.requestId)));
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
for await (const line of lines) {
  let response;
  try {
    response = await handle(JSON.parse(line));
  } catch {
    response = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
  }
  if (response) process.stdout.write(JSON.stringify(response) + '\n');
}
stopChecks();
