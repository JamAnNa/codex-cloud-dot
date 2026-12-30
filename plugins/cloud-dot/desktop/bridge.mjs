// Included in the same ES module as the official MCP Apps SDK and mountPairing.
const app = new CloudDotMcp.App({ name: 'Cloud DOT', version: '1.12.30' }, {});
let dispose, panelToken, finished = false;

let activeTheme;
let appliedVariables = [];
function theme(context) {
  const next = context?.theme;
  const variables = context?.styles?.variables;
  const changed = (next === 'dark' || next === 'light') && next !== activeTheme;
  if (changed) {
    activeTheme = next;
    CloudDotMcp.applyDocumentTheme(next);
  }
  // A theme-only notification must not leave the previous palette in place.
  if (changed || context?.styles) {
    for (const key of appliedVariables) document.documentElement.style.removeProperty(key);
    appliedVariables = Object.keys(variables ?? {});
    if (variables) CloudDotMcp.applyHostStyleVariables(variables);
  }
}

async function callPanel(action, code) {
  const opening = !panelToken;
  if (opening && action !== 'refresh') throw Error('panel_closed');
  const reply = await app.callServerTool({
    name: opening ? 'cloud_dot_panel_open' : 'cloud_dot_panel_control',
    arguments: opening ? {} : { panelToken, action, ...(code ? { code } : {}) }
  });
  if (finished || reply.isError || !reply._meta?.state) throw Error('panel_unavailable');
  panelToken = reply._meta.panelToken;
  return reply._meta.state;
}

app.onhostcontextchanged = theme;
app.onteardown = async () => {
  finished = true;
  dispose?.();
  panelToken = null;
  return {};
};

async function launchPairing() {
  let initial;
  try {
    await app.connect();
    theme(app.getHostContext());
    if (finished) return;
    initial = await callPanel('refresh');
  } catch {
    initial = { phase: 'closed', error: '未能打开配对面板。请确认 Cloud DOT 已启用并更新 Codex，再重新打开。' };
  }
  if (!finished) dispose = mountPairing({ control: callPanel, initial });
}

void launchPairing();
