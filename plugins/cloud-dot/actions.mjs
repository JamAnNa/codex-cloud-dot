// Read-only summaries. Approval requests always use the original, complete SDK item.
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const limit = 8000;
const sensitivePath = /(?:^|[\\/\s"'=])(?:\.env(?:\.[^\\/\s"']*)?|\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ed25519|ecdsa)|(?:auth|credentials?|secrets?|tokens?)(?:\.[\w.-]+)?|[^\\/\s"']+\.(?:pem|pfx|p12|jks|key|log))(?=$|[\\/\s"'])/i;
const assignments = /(?:api[_-]?key|access[_-]?key|private[_-]?key|pass(?:word|wd|phrase)|secret|token|credential|authorization|cookie|密码|密钥|口令)[\\"']*\s*[:=：]|\b(?:bearer|basic)\s+\S|[?&#](?:sig|grant|pair|key)=|:\/\/[^\s/]+@/i;
const flags = /(?:^|[\s"'])--?[\w-]*(?:pass(?:word|wd|phrase)?|key|token|secret|auth|cookie|credential|encodedcommand|user)(?:[\s=:]|$)|\b(?:sshpass|docker\s+login|mysql)\b[^\r\n]*\s-p|\bcurl\b[^\r\n]*\s-u/i;
const environment = /(?:\$env:|\b(?:export|set|setx|env)\s+|(?:^|\s)(?:-e|--env)\s+)["']?[\w.-]+\s*=|\bsetx\s+\S+\s+\S/i;
const secrets = /-----BEGIN [^\r\n]*PRIVATE KEY-----|cloud-dot(?::|%3a)pair|data:image\/|\b(?:sk-|cpakm_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|ASIA)[\w-]{4,}|eyJ[\w-]+\.[\w-]+\.[\w-]+/i;

function local(item) {
  return item && !item.hidden && item.visible !== false && !item.delivery && !item.moderation?.moderated &&
    (!item.moderation?.display || item.moderation.display.mode === 'show') &&
    (item.environmentId == null || item.environmentId === 'local') &&
    (!item.fileEnvironment || item.fileEnvironment.environmentId === 'local');
}

function path(value, safeText) {
  if (typeof value !== 'string' || !value.trim() || /^(?:[\\/]{2}|[a-z][\w+.-]+:)|[\x00-\x1f]/i.test(value)) return;
  if (safeText(value) === value && !sensitivePath.test(value) && !secrets.test(value)) return value;
}

function body(value, safeText) {
  if (typeof value !== 'string' || !value.trim()) return;
  // Scrub the whole field before clipping. Quoted shell arguments and key blocks
  // can span lines, so don't try to guess where an unhandled credential ends.
  const text = safeText(value);
  if (typeof text !== 'string' || !text.trim()) return;
  if (sensitivePath.test(text) || assignments.test(text) || flags.test(text) || environment.test(text) || secrets.test(text)) {
    return '[已隐藏敏感内容]';
  }
  return text;
}

function clip(value, available) {
  let low = 0, high = Math.min(value.length, available);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (bytes(value.slice(0, mid)) - 2 <= available) low = mid;
    else high = mid - 1;
  }
  return value.slice(0, low).replace(/[\uD800-\uDBFF]$/, '');
}

function fit(action, budget) {
  if (bytes(action) <= budget) return action;
  if (action.kind === 'command') {
    const out = { ...action, command: '', truncated: true };
    out.command = clip(action.command, budget - bytes(out));
    return out.command ? out : null;
  }
  const out = { ...action, changes: [], truncated: true };
  let left = budget - bytes(out);
  for (const change of action.changes) {
    if (out.changes.length) left--;
    const size = bytes(change);
    if (size > left) {
      const short = { ...change, diff: '' };
      short.diff = clip(change.diff, left - bytes(short));
      if (short.diff) out.changes.push(short);
      break;
    }
    out.changes.push(change);
    left -= size;
  }
  return out.changes.length ? out : null;
}

export function describeAction(item, safeText, running = false) {
  if (!local(item) || !['commandExecution', 'fileChange'].includes(item.type)) return null;
  const { id } = item;
  if (typeof id !== 'string' || !/^[\w.:+-]{1,200}$/.test(id) || secrets.test(id) || safeText(id) !== id) return null;
  const status = running || item.status === 'inProgress' ? 'running' : item.status;
  if (!['running', 'completed', 'failed', 'declined'].includes(status)) return null;
  if (item.type === 'commandExecution') {
    // Interactive writes may contain raw stdin, including password prompts.
    if (item.source != null && !['agent', 'userShell', 'unifiedExecStartup'].includes(item.source)) return null;
    const command = body(item.command, safeText);
    const cwd = path(item.cwd, safeText);
    if (!command || (item.cwd != null && !cwd)) return null;
    return fit({ id, kind: 'command', status, command, ...(cwd && { cwd }) }, limit);
  }
  if (!Array.isArray(item.changes)) return null;
  const changes = [];
  let size = 0;
  for (const entry of item.changes) {
    if (!local(entry)) continue;
    const kind = entry.kind?.type, moved = entry.kind?.move_path;
    if (!['add', 'delete', 'update'].includes(kind)) continue;
    const name = path(entry.path, safeText), moveTo = path(moved, safeText);
    if (!name || (moved != null && (!moveTo || kind !== 'update'))) continue;
    const diff = body(entry.diff, safeText);
    if (!diff) continue;
    const change = { path: name, kind, ...(moveTo && { moveTo }), diff };
    changes.push(change);
    size += bytes(change);
    if (size > limit) break;
  }
  return changes.length ? fit({ id, kind: 'file', status, changes }, limit) : null;
}

export function turnActions(items, safeText, budget = 16000) {
  if (!Array.isArray(items) || !Number.isSafeInteger(budget) || budget < 2) return [];
  const seen = new Set(), result = [];
  let left = budget - 2;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    const action = describeAction(item, safeText);
    if (!action) continue;
    const size = bytes(action) + (result.length ? 1 : 0);
    if (size > left) {
      // Keep the newest items; mark the oldest retained summary when history was clipped.
      const first = result.pop();
      const marked = first ? fit({ ...first, truncated: true }, left + bytes(first)) : fit(action, left);
      if (marked) result.push(marked);
      else if (result.length) result.at(-1).truncated = true;
      break;
    }
    result.push(action);
    left -= size;
  }
  return result.reverse();
}
