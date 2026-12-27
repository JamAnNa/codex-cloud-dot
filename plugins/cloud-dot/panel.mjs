// Structured Settings opens an MCP App directly, without running a model turn.
import { readFileSync } from 'node:fs';
import { secret } from './link.mjs';

const uri = 'ui://cloud-dot/pair-v1-12-10.html';
const mimeType = 'text/html;profile=mcp-app';
const resource = { uri, name: '配对', title: '配对', mimeType };
const readTool = 'cloud_dot_settings_read';
const updateTool = 'cloud_dot_settings_update';
const openTool = 'cloud_dot_pair';
const extensions = { 'openai/settings': { readTool, updateTool } };
export const panelCapabilities = { resources: {}, experimental: extensions, extensions };

function object(properties = {}) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

const appOnly = { ui: { visibility: ['app'] } };
const entry = { ui: { visibility: ['app'], resourceUri: uri }, 'openai/outputTemplate': uri };
const action = (name, title, description, extra = {}) => ({
  name, title, description, inputSchema: object(), _meta: appOnly,
  annotations: { title, readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  ...extra
});

export const panelTools = [
  action(readTool, '读取设置', '读取 Cloud DOT 的设置布局。', {
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    outputSchema: object({ schema: { type: 'object' }, values: { type: 'object' },
      layout: { type: 'array', items: { type: 'object' } } })
  }),
  action(updateTool, '更新设置', '此页只提供配对操作，没有可修改的偏好项。', {
    inputSchema: object({ set: object() }), outputSchema: object({ values: object() })
  }),
  action(openTool, '配对', '在插件内打开二维码和设备授权面板。', { _meta: entry }),
  action('cloud_dot_panel_open', '初始化配对面板', '仅由配对面板调用，不需要对话上下文。'),
  action('cloud_dot_panel_control', '管理设备授权', '仅供配对面板核对或改变当前配对状态。', {
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: {
      ...object({ panelToken: { type: 'string' },
        action: { type: 'string', enum: ['status', 'refresh', 'approve', 'reject', 'revoke'] },
        code: { type: 'string', pattern: '^[0-9]{6}$' } }),
      required: ['panelToken', 'action']
    }
  })
];

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
function resourceText() {
  const style = read('./desktop/style.css');
  const sdk = read('./vendor/mcp-apps.js');
  const page = read('./desktop/page.mjs');
  const entrypoint = read('./desktop/bridge.mjs');
  if (/<\/script/i.test(sdk + page + entrypoint) || /<\/style/i.test(style)) throw Error('invalid_resource');
  return read('./desktop/index.html')
    .replace('<link rel="stylesheet" href="/style.css">', () => '<style>' + style + '</style>')
    .replace('<script type="module" src="/page.mjs"></script>', () =>
      '<script type="module">' + sdk + '\n' + page + '\n' + entrypoint + '</script>');
}

export function resources(method, params) {
  if (method === 'resources/list') return { resources: [resource] };
  if (method === 'resources/templates/list') return { resourceTemplates: [] };
  if (method === 'resources/read' && params?.uri === uri) {
    return { contents: [{ uri, mimeType, text: resourceText(),
      _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } } }] };
  }
}

// Only the app receives transient QR images and confirmation data. Never put
// them in the model-visible result, static HTML, plugin settings or logs.
const privateResult = (panelToken, state) => ({ content: [], _meta: { panelToken, state } });
const closed = error => ({ phase: 'closed', error });
const failure = () => ({ content: [], isError: true });
export function panelCalls(device) {
  const panels = new Map();
  async function open(token) {
    for (const [id, panel] of panels) if (panel.expiry < Date.now()) panels.delete(id);
    const record = { expiry: Date.now() + 30 * 60000, panel: null };
    panels.set(token, record);
    try {
      record.panel = await device.openPanel();
      return privateResult(token, record.panel.state);
    } catch {
      return privateResult(token, closed('未能连接本机 Codex，请检查登录和本机服务，再点「重新生成」。'));
    }
  }

  return async function call(name, args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return failure();
    if (name === updateTool) {
      if (Object.keys(args).length !== 1 || !args.set || typeof args.set !== 'object' ||
          Array.isArray(args.set) || Object.keys(args.set).length) return failure();
      return { content: [], structuredContent: { values: {} } };
    }
    if (name === 'cloud_dot_panel_control') {
      const { panelToken: token, action, code } = args;
      const record = panels.get(token);
      if (!record || record.expiry < Date.now()) {
        return privateResult(null, closed('请关闭并重新打开「配对」面板。已有设备授权不受影响。'));
      }
      if (Object.keys(args).some(k => !['panelToken', 'action', 'code'].includes(k))) return failure();
      record.expiry = Date.now() + 30 * 60000;
      if (action === 'refresh') return open(token);
      if (!record.panel || !['status','approve','reject','revoke'].includes(action)) return failure();
      if (['approve','reject'].includes(action) && (typeof code !== 'string' || !/^[0-9]{6}$/.test(code))) return failure();
      try {
        const state = await record.panel.control(action, code);
        return privateResult(token, state);
      } catch {
        // A stale decision must not be applied to a later QR or binding.
        return failure();
      }
    }
    if (Object.keys(args).length) return failure();
    if (name === readTool) return { content: [], structuredContent: {
      schema: object(), values: {}, layout: [{ kind: 'group', title: '设备', items: [
        { kind: 'tool', tool: openTool, description: '显示二维码，连接或管理设备。' }
      ] }]
    } };
    if (name === openTool) return { content: [] };
    if (name === 'cloud_dot_panel_open') return open(secret());
    return failure();
  };
}
