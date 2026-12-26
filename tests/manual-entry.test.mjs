import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { mount } from '../web/ui.mjs';

// Keep the actual markup's initial visibility and accessibility attributes.
function manualForm(t) {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const nodes = new Map();
  for (const [tag, id] of html.matchAll(/<[^>]*\sid="([^"]+)"[^>]*>/g)) {
    const attributes = new Map([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, value]));
    nodes.set(id, {
      value: '', textContent: '', hidden: /\shidden\b/.test(tag), open: false,
      getAttribute: name => attributes.get(name) ?? null,
      setAttribute: (name, value) => attributes.set(name, String(value)),
      removeAttribute: name => attributes.delete(name)
    });
  }
  const previous = globalThis.document;
  globalThis.document = {
    body: { dataset: {}, classList: { toggle() {} } },
    getElementById: id => nodes.get(id)
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  return id => nodes.get(id);
}

test('manual pairing keeps invalid input editable and clears it only when pairing starts', async t => {
  const el = manualForm(t);
  const link = el('link'), pair = el('pair');
  const requests = [];
  const ui = mount({
    onLink(value) {
      requests.push(value);
      if (value === 'invalid') ui.render({ phase: 'error', paired: false, detail: '测试错误', manual: true });
    }
  });
  const input = value => {
    link.value = value;
    link.oninput({ target: link });
  };
  const submit = () => el('link-form').onsubmit({ preventDefault() {} });
  ui.render({ phase: 'unpaired', paired: false });
  el('manual').open = true;
  input('   ');
  await submit();
  assert.deepEqual(requests, []);
  assert.equal(pair.getAttribute('aria-disabled'), 'true');

  input('invalid');
  await submit();
  assert.deepEqual(requests, ['invalid']);
  assert.equal(link.value, 'invalid');
  assert.equal(pair.getAttribute('aria-disabled'), 'false');
  assert.equal(el('pair-reason').textContent, '');
  assert.equal(el('manual').open, true);
  assert.equal(el('problem').hidden, true);
  assert.equal(el('link-error').hidden, false);
  assert.equal(el('link-error').textContent, '测试错误');
  assert.equal(link.getAttribute('aria-invalid'), 'true');
  const describedBy = [link.getAttribute('aria-describedby'), link.getAttribute('aria-errormessage')].join(' ');
  assert.ok(describedBy.split(/\s+/).includes('link-error'));

  const corrected = 'https://example.invalid/#pair=sample';
  input(corrected);
  assert.equal(el('link-error').hidden, true);
  assert.equal(el('link-error').textContent, '');
  assert.notEqual(link.getAttribute('aria-invalid'), 'true');
  await submit();
  assert.deepEqual(requests, ['invalid', corrected]);
  assert.equal(link.value, corrected);
  ui.render({ phase: 'pairing', paired: false });
  assert.equal(link.value, '');
  assert.equal(el('manual').open, false);
  assert.equal(el('pairing').hidden, false);
  assert.equal(el('pairing-guide').hidden, true);
  ui.render({ phase: 'pairing', paired: false, code: '012345' });
  assert.equal(el('pairing-guide').hidden, false);
  assert.equal(el('code').textContent, '012345');
});
