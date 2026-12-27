// Structured Settings opens an MCP App directly, without running a model turn.
import { readFileSync } from 'node:fs';
import { secret } from './link.mjs';

const uri = 'ui://cloud-dot/pair-v1-12-20.html';
const mimeType = 'text/html;profile=mcp-app';
const resource = { uri, name: '配对', title: '配对', mimeType };
const readTool = 'cloud_dot_settings_read';
const updateTool = 'cloud_dot_settings_update';
const openTool = 'cloud_dot_pair';
const extensions = { 'openai/settings': { readTool, updateTool } };
export const panelCapabilities = { resources: {}, experimental: extensions, extensions };

function object(properties = {}, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false };
}

const appOnly = { ui: { visibility: ['app'] } };
const originField = { type: 'string', title: '中转服务器', maxLength: 512 };
const autoField = { type: 'boolean', title: '自动更新' };
const values = object({ relayOrigin: { type: 'string' }, autoUpdate: { type: 'boolean' } }, ['relayOrigin']);
function updateHint({ phase, version } = {}) {
  // Never interpolate an update URL, a path or a server error into the settings.
  const release = typeof version === 'string' && /^\d{1,5}\.\d{1,2}\.\d{1,5}$/.test(version) ? ' ' + version : '';
  switch (phase) {
    case 'checking': return '正在检查更新。';
    case 'downloading': return '正在下载新版本' + release + '。';
    case 'waiting': return release ? '新版本' + release + '将在空闲时安装。' : '正在等待其他更新操作完成。';
    case 'installed': return '已安装新版本' + release + '，下次启动插件时生效。';
    case 'error': return '本次更新未完成。当前版本仍可使用，稍后会自动重试。';
    case 'disabled': return '暂不能自动更新。请确认已启用本地市场中的 Cloud DOT 签名安装版。';
    case 'rollback': return '已恢复原版本，可继续使用。';
    default: return '空闲时自动安装更新，下次启动插件时生效。';
  }
}
const notices = {
  invalid_relay: '请输入 HTTPS 站点根地址，可带端口。请勿包含用户名、密码、路径、查询参数或片段。',
  relay_missing: '请先在 Cloud DOT 插件设置中填写「中转服务器」并保存，再点「重新生成」。',
  relay_locked: '已配对的设备不能直接更换服务器。请先在原站解除配对，再保存新地址并重新扫码。',
  relay_settings_error: '无法读取或保存本机中转设置。请检查当前用户对 Codex 配置目录的权限。',
  device_store_unavailable: '无法确认现有配对状态，请检查本机用户的设备授权存储。'
};
const entry = { ui: { visibility: ['app'], resourceUri: uri }, 'openai/outputTemplate': uri };
const action = (name, title, description, extra = {}) => ({
  name, title, description, inputSchema: object(), _meta: appOnly,
  annotations: { title, readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  ...extra
});

export const panelTools = [
  action(readTool, '读取设置', '读取 Cloud DOT 的设置布局。', {
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    outputSchema: object({ schema: { type: 'object' }, values,
      layout: { type: 'array', items: { type: 'object' } } })
  }),
  action(updateTool, '更新设置', '保存 Cloud DOT 本机设置。', {
    inputSchema: object({ set: { ...object({ relayOrigin: originField, autoUpdate: autoField }, []), minProperties: 1 } }),
    outputSchema: object({ values })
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

// An existing MCP process can outlive the installed files of its version.
const panelHtml = resourceText();
export function resources(method, params) {
  if (method === 'resources/list') return { resources: [resource] };
  if (method === 'resources/templates/list') return { resourceTemplates: [] };
  if (method === 'resources/read' && params?.uri === uri) {
    return { contents: [{ uri, mimeType, text: panelHtml,
      _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } } }] };
  }
}

// Only the app receives transient QR images and confirmation data. Never put
// them in the model-visible result, static HTML, plugin settings or logs.
const privateResult = (panelToken, state) => ({ content: [], _meta: { panelToken, state } });
const closed = error => ({ phase: 'closed', error });
const failure = () => ({ content: [], isError: true });
const settingsError = text => ({ content: [{ type: 'text', text }], isError: true });
export function panelCalls(device, updates) {
  const panels = new Map();
  async function open(token) {
    for (const [id, panel] of panels) if (panel.expiry < Date.now()) panels.delete(id);
    const record = { expiry: Date.now() + 30 * 60000, panel: null };
    panels.set(token, record);
    try {
      record.panel = await device.openPanel();
      return privateResult(token, record.panel.state);
    } catch (error) {
      return privateResult(token, closed(notices[error.code] || '未能连接本机 Codex，请检查登录和本机服务，再点「重新生成」。'));
    }
  }

  return async function call(name, args) {
    if (name === updateTool) {
      const set = args?.set;
      if (!set || typeof set !== 'object' || Array.isArray(set) || Object.keys(args).length !== 1 ||
          !Object.hasOwn(args, 'set') || !Object.keys(set).length ||
          Object.keys(set).some(key => key !== 'relayOrigin' && key !== 'autoUpdate')) {
        return settingsError('设置项无效。请重新打开 Cloud DOT 设置，修改后再保存。');
      }
      const relay = Object.hasOwn(set, 'relayOrigin');
      const toggle = Object.hasOwn(set, 'autoUpdate');
      if (relay && typeof set.relayOrigin !== 'string') return settingsError(notices.invalid_relay);
      if (toggle && !updates) return settingsError('当前安装不支持自动更新。请使用签名安装包。');
      if (toggle && typeof set.autoUpdate !== 'boolean') return settingsError('请用「自动更新」开关选择开启或关闭。');
      let relayOrigin;
      try {
        relayOrigin = relay ? await device.setRelayOrigin(set.relayOrigin) : await device.relayOrigin();
      } catch (error) {
        return settingsError(notices[error.code] || notices.relay_settings_error);
      }
      const saved = { relayOrigin };
      if (updates) {
        try {
          if (toggle) await updates.setEnabled(set.autoUpdate);
          saved.autoUpdate = toggle ? set.autoUpdate : await updates.enabled();
        } catch {
          return settingsError((relay ? '中转服务器已保存。' : '') +
            '无法确认自动更新设置。请检查本机配置目录的读写权限后重新打开设置。');
        }
      }
      return { content: [], structuredContent: { values: saved } };
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return failure();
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
    if (name === readTool) {
      const fields = { relayOrigin: originField };
      const current = {};
      try { current.relayOrigin = await device.relayOrigin(); }
      catch { return settingsError(notices.relay_settings_error); }
      const layout = [
        { kind: 'group', title: '设备', items: [
          { kind: 'tool', tool: openTool, description: '显示二维码，连接或管理设备。' }
        ] },
        { kind: 'group', title: '连接', items: [{ kind: 'property', property: 'relayOrigin' }] }
      ];
      if (updates) {
        try {
          current.autoUpdate = await updates.enabled();
          fields.autoUpdate = { ...autoField, default: true,
            description: current.autoUpdate ? updateHint(updates.status()) : '已关闭自动更新。打开开关即可恢复。' };
        } catch {
          return settingsError('无法读取自动更新设置。请检查本机配置目录的读取权限后重试。');
        }
        layout.push({ kind: 'group', title: '更新', items: [{ kind: 'property', property: 'autoUpdate' }] });
      }
      return { content: [], structuredContent: { schema: object(fields), values: current, layout } };
    }
    if (name === openTool) return { content: [] };
    if (name === 'cloud_dot_panel_open') return open(secret());
    return failure();
  };
}
