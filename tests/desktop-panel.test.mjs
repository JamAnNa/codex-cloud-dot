import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { mountPairing } from '../plugins/cloud-dot/desktop/page.mjs';

const html = readFileSync(new URL('../plugins/cloud-dot/desktop/index.html', import.meta.url), 'utf8');
const offering = { phase: 'offering', qr: 'data:image/gif;base64,R0lGODlh' };
const confirm = { phase: 'confirm', code: '012345' };
const paired = { phase: 'paired', online: true };
const closed = { phase: 'closed' };

function fixture(t, initial, ...replies) {
  const nodes = new Map();
  for (const [tag, id] of html.matchAll(/<[^>]*\sid="([^"]+)"[^>]*>/g)) {
    const attrs = new Map(Array.from(tag.matchAll(/\s([\w-]+)="([^"]*)"/g), ([, k, v]) => [k, v]));
    nodes.set(id, Object.assign(new EventTarget(), {
      dataset: {}, textContent: '', open: false,
      hidden: /\shidden\b/.test(tag), disabled: /\sdisabled\b/.test(tag),
      getAttribute: key => attrs.get(key) ?? null,
      setAttribute: (key, value) => attrs.set(key, value),
      removeAttribute: key => attrs.delete(key),
      toggleAttribute(key, value) { this[key] = value; },
      showModal() { this.open = true; },
      close() { this.open = false; },
      click() { this.dispatchEvent(new Event('click')); }
    }));
  }
  const el = id => nodes.get(id);
  const state = {};
  const calls = [];
  const doc = Object.assign(new EventTarget(), { getElementById: el, body: { dataset: state }, hidden: false });
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = doc;
  globalThis.window = new EventTarget();
  let cleanup;
  t.after(() => {
    cleanup?.();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  cleanup = mountPairing({ initial, control(...args) { calls.push(args); return replies.shift(); } });

  function hide(hidden) {
    doc.hidden = hidden;
    doc.dispatchEvent(new Event('visibilitychange'));
  }
  function blocked(id) {
    const button = el(id);
    assert.equal(button.disabled, false);
    assert.equal(button.getAttribute('aria-disabled'), 'true');
    const tooltip = el(button.getAttribute('aria-describedby'));
    assert.equal(tooltip.getAttribute('role'), 'tooltip');
    assert.match(tooltip.textContent, /\S/);
  }
  return { el, state, calls, hide, blocked };
}

for (const [choice, result] of [['approve', paired], ['reject', closed]]) {
  test(`scanning reveals the six digits before a single ${choice} decision`, async t => {
    const expiresAt = Date.now() + 180000;
    const { el, state, calls, hide, blocked } = fixture(t, { ...offering, expiresAt }, { ...confirm, expiresAt }, result);
    assert.equal(state.phase, 'offering');
    assert.equal(el('qr').getAttribute('src'), offering.qr);
    assert.equal(el('qr').hidden, false);
    assert.equal(el('clock').hidden, false);
    assert.equal(el('actions').hidden, true);
    el(choice).click();
    assert.deepEqual(calls, []);
    hide(true);
    assert.equal(el('qr').getAttribute('src'), null);
    hide(false);
    await settle();
    assert.equal(state.phase, 'confirm');
    assert.equal(el('qr').hidden, true);
    assert.equal(el('code').textContent, confirm.code);
    for (const id of ['code', 'actions', 'approve', 'reject']) assert.equal(el(id).hidden, false);
    el(choice).click();
    blocked('approve');
    blocked('reject');
    el('approve').click();
    el('reject').click();
    await settle();
    assert.deepEqual(calls, [['status'], [choice, confirm.code]]);
    assert.equal(state.phase, result.phase);
    assert.equal(el('code').textContent, '');
    assert.equal(el('clock').hidden, true);
    const next = el(choice === 'approve' ? 'unbind' : 'refresh');
    assert.equal(next.hidden, false);
    assert.notEqual(next.getAttribute('aria-disabled'), 'true');
    assert.equal(el('pending').textContent, '');
  });
}

test('unpairing requires an open dialog and a second confirmation', async t => {
  const { el, state, calls, blocked } = fixture(t, paired, closed);
  assert.equal(state.online, 'true');
  el('unbind').click();
  assert.equal(el('revoke-dialog').open, true);
  el('keep').click();
  assert.equal(el('revoke-dialog').open, false);
  el('revoke').click();
  assert.deepEqual(calls, []);
  el('unbind').click();
  el('revoke').click();
  blocked('unbind');
  el('unbind').click();
  assert.equal(el('revoke-dialog').open, false);
  await settle();
  assert.deepEqual(calls, [['revoke', undefined]]);
  assert.equal(state.phase, 'closed');
  assert.equal(el('unbind').hidden, true);
});

test('an expired code cannot be approved and refresh opens a new invitation', async t => {
  const { el, state, calls, blocked } = fixture(t, { ...confirm, expiresAt: Date.now() - 1 }, offering);
  assert.equal(state.phase, 'closed');
  assert.equal(el('code').textContent, '');
  assert.equal(el('refresh').hidden, false);
  el('approve').click();
  el('refresh').click();
  blocked('refresh');
  el('refresh').click();
  await settle();
  assert.deepEqual(calls, [['refresh', undefined]]);
  assert.equal(state.phase, 'offering');
  assert.equal(el('qr').getAttribute('src'), offering.qr);
});

test('a pending status read cannot apply approval to a replacement or malformed code', async t => {
  const { el, state, calls, hide } = fixture(t, confirm, { ...confirm, code: '123456' }, { ...confirm, code: '12345' });
  hide(true);
  assert.equal(el('code').textContent, '');
  hide(false);
  el('approve').click();
  await settle();
  assert.equal(el('code').textContent, '123456');
  hide(true);
  hide(false);
  await settle();
  assert.equal(state.phase, 'interrupted');
  assert.equal(el('code').textContent, '');
  assert.equal(el('actions').hidden, true);
  el('approve').click();
  assert.deepEqual(calls, [['status'], ['status']]);
});
