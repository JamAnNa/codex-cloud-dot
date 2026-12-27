import { withoutImages } from './media.mjs';

// The App Server's readable summary is distinct from its private content.
// Project only public display fields. Never copy a raw SDK item into a packet.
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const limit = 11000;
const maxChars = 12000;

function visible(item) {
  return item && !item.hidden && item.visible !== false && !item.delivery &&
    !item.moderation?.moderated && (!item.moderation?.display || item.moderation.display.mode === 'show');
}

function kind(item) {
  if (!visible(item)) return;
  if (item.type === 'reasoning') return 'summary';
  if (item.type === 'plan') return 'plan';
  if (item.type !== 'agentMessage') return;
  if (item.phase === 'commentary') return 'commentary';
  if (item.phase === 'partial_answer') return 'partial';
}

function clip(entry, budget) {
  if (bytes(entry) <= budget) return entry;
  const copy = { ...entry, truncated:true };
  if (copy.steps) {
    copy.steps = [...copy.steps];
    while (copy.steps.length && bytes(copy) > budget) copy.steps.pop();
    if (!copy.steps.length) delete copy.steps;
  }
  if (copy.text && bytes(copy) > budget) {
    const text = copy.text;
    let lo = 0, hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      copy.text = text.slice(0, mid);
      if (bytes(copy) > budget) hi = mid - 1;
      else lo = mid;
    }
    copy.text = text.slice(0, lo).replace(/[\uD800-\uDBFF]$/, '');
  }
  return (copy.text || copy.steps?.length) && bytes(copy) <= budget ? copy : null;
}

export function publicProgress(safeText) {
  const rows = new Map();
  const planKey = Symbol('plan');
  let count = 0, active, shortened = false;
  const clean = value => typeof value === 'string' ? safeText(withoutImages(value)).trim() : '';

  function put(key, type, value, steps) {
    const text = clean(value);
    if (!text && !steps?.length) return rows.delete(key);
    const row = { id:rows.get(key)?.id || 'p' + ++count, kind:type };
    if (text) row.text = text;
    if (steps?.length) row.steps = steps;
    const next = clip(row, limit - 2);
    if (!next) return rows.delete(key);
    rows.set(key, next);
    if (rows.size > 64) {
      rows.delete(rows.keys().next().value);
      shortened = true;
    }
    return true;
  }

  function item(value, started = false) {
    const key = value?.id;
    if (!key || !['reasoning','agentMessage','plan'].includes(value.type)) return false;
    if (started || active?.id === key) active = null;
    const type = kind(value);
    if (!type) return rows.delete(key);
    const parts = type === 'summary'
      ? (Array.isArray(value.summary) ? value.summary.map(p => typeof p === 'string' ? p : '') : [])
      : [typeof value.text === 'string' ? value.text : ''];
    if (started) active = {id:key, type, parts};
    return put(key, type, parts.join('\n\n'));
  }

  function delta(method, params) {
    if (!active || params.itemId !== active.id || typeof params.delta !== 'string') return false;
    const summary = active.type === 'summary';
    const expected = summary ? 'item/reasoning/summaryTextDelta' :
      active.type === 'plan' ? 'item/plan/delta' : 'item/agentMessage/delta';
    if (method !== expected) return false;
    const i = summary ? params.summaryIndex : 0;
    if (!Number.isInteger(i) || i < 0 || i >= 64) return false;
    const {parts} = active;
    parts[i] = ((parts[i] || '') + params.delta).slice(0, maxChars);
    // Sanitize one assembled value per outgoing frame, never raw fragments.
    active.dirty = true;
    return true;
  }

  function plan(update) {
    if (!visible(update) || !Array.isArray(update.plan)) return false;
    const steps = [];
    for (const row of update.plan) {
      if (!visible(row) || !['pending','inProgress','completed'].includes(row.status)) continue;
      const step = clean(row.step);
      if (step) steps.push({step,status:row.status});
    }
    return put(planKey, 'plan', update.explanation, steps);
  }

  function snapshot() {
    if (active?.dirty) {
      put(active.id, active.type, active.parts.join('\n\n'));
      active.dirty = false;
    }
    const result = [];
    let left = limit - 2, trimmed = shortened;
    for (const row of [...rows.values()].reverse()) {
      const size = bytes(row) + (result.length ? 1 : 0);
      if (size > left) { trimmed = true; break; }
      result.push(row);
      left -= size;
    }
    if (trimmed && result.length) {
      const row = result.pop();
      result.push(clip({ ...row, truncated:true }, left + bytes(row)));
    }
    return result.filter(Boolean).reverse();
  }

  return {item, delta, plan, snapshot, resetInput() { active = null; }};
}
