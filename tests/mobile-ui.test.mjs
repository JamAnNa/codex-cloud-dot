import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { mount } from '../web/ui.mjs';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const online = { phase: 'online', paired: true, device: true, canSend: true };
const projects = [{ id: 1, name: '项目甲' }, { id: 2, name: '项目乙' }];
const threads = projects.map(({ id, name }) => ({
  id: 'thread-' + id, title: '对话' + id, projectId: id, project: name
}));

// Keep the actual control IDs and accessibility links, with only in-memory events and data.
function element(tag, markup = '') {
  const attrs = new Map(Array.from(markup.matchAll(/\s([\w-]+)="([^"]*)"/g), ([, key, value]) => [key, value]));
  return {
    tag, children: [], value: '', open: false,
    hidden: /\shidden\b/.test(markup), disabled: /\sdisabled\b/.test(markup),
    getAttribute: key => attrs.get(key),
    setAttribute: (key, value) => attrs.set(key, value),
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    set textContent(value) { this.children = [value]; },
    get textContent() { return this.children.map(n => n.textContent ?? n).join(''); },
    focus() { document.activeElement = this; },
    showModal() { this.open = true; },
    close() { this.open = false; }
  };
}

function fixture(t, handlers = {}) {
  t.mock.getter(globalThis, 'navigator', () => ({userAgent:'Android Mobile', platform:'Linux armv8l'}));
  const nodes = new Map();
  for (const [markup, tag, id] of html.matchAll(/<(\w+)[^>]*\sid="([^"]+)"[^>]*>/g)) {
    nodes.set(id, element(tag, markup));
  }
  const el = id => nodes.get(id);
  const previous = globalThis.document;
  globalThis.document = {
    getElementById: el, createElement: element,
    body: { dataset: {}, classList: { toggle() {} } }
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  const ui = mount({ onCancelScan() {}, ...handlers });
  ui.render({ ...online, canSend: false });
  function blocked(id) {
    const button = el(id);
    assert.equal(button.disabled, false);
    assert.equal(button.getAttribute('aria-disabled'), 'true');
    const hint = el(button.getAttribute('aria-describedby'));
    assert.equal(hint.getAttribute('role'), 'tooltip');
    assert.match(hint.textContent, /\S/);
    return hint.textContent;
  }
  return { ui, el, blocked };
}

function buttons(node) {
  if (node.tag === 'button') return [node];
  return node.children?.flatMap(buttons) ?? [];
}

test('project filtering switches conversations and keeps their drafts separate', t => {
  const selected = [];
  const { ui, el } = fixture(t, { onSelect(id) { selected.push(id); return true; } });
  ui.setCatalog({ projects, threads, loading: false });
  function choose(thread) {
    assert.equal(el('drawer').open, true);
    const filter = el('project-filter');
    filter.value = String(thread.projectId);
    filter.onchange();
    const choices = buttons(el('thread-groups'));
    assert.equal(choices.length, 1);
    assert.ok(choices[0].textContent.includes(thread.title));
    choices[0].onclick();
    assert.equal(selected.pop(), thread.id);
    assert.equal(el('drawer').open, false);
    ui.setThread({ thread });
    ui.render(online);
    assert.equal(el('current-title').textContent, thread.title);
    assert.equal(el('current-project').textContent, thread.project);
  }
  choose(threads[0]);
  el('draft').value = '未发草稿';
  el('draft').oninput();
  el('open-threads').onclick();
  choose(threads[1]);
  assert.equal(el('draft').value, '');
  el('open-threads').onclick();
  choose(threads[0]);
  assert.equal(el('draft').value, '未发草稿');
});

test('creating a conversation requires a project and passes its original ID', t => {
  const created = [];
  const { ui, el, blocked } = fixture(t, { onCreate(id) { created.push(id); return true; } });
  ui.setCatalog({ projects, threads, loading: false });
  el('drawer-new').onclick();
  blocked('create');
  el('create').onclick();
  assert.deepEqual(created, []);
  el('new-project').value = String(projects[1].id);
  el('new-project').onchange();
  assert.equal(el('create').getAttribute('aria-disabled'), 'false');
  el('create').onclick();
  assert.deepEqual(created, [projects[1].id]);
  assert.equal(el('drawer').open, false);
});

test('empty and offline submissions explain the block and retain text until sent', t => {
  const sent = [];
  const { ui, el, blocked } = fixture(t, { onSend(text) { sent.push(text); return true; } });
  const submit = () => el('composer').onsubmit(new Event('submit'));
  ui.setThread({ thread: threads[0] });
  ui.render(online);
  const empty = blocked('send');
  submit();
  el('draft').value = '待发送消息';
  el('draft').oninput();
  ui.render({ ...online, phase: 'offline', canSend: false });
  assert.notEqual(blocked('send'), empty);
  submit();
  assert.deepEqual(sent, []);
  assert.equal(el('draft').value, '待发送消息');
  ui.render(online);
  assert.equal(el('send').getAttribute('aria-disabled'), 'false');
  submit();
  assert.deepEqual(sent, ['待发送消息']);
  assert.equal(el('draft').value, '');
  blocked('send');
});

test('navigation stays available while a task runs and only confirmed steering enables the composer', t => {
  const sent = [];
  const { ui, el, blocked } = fixture(t, { onSend(text) { sent.push(text); return true; } });
  ui.setThread({thread: threads[0]});
  const working = { ...online, working: true, perThread: true, canSend: false };
  el('draft').value = '补充说明';
  ui.render(working);
  blocked('send');
  assert.equal(el('new-thread').getAttribute('aria-disabled'), 'false');
  ui.render({...working, appending: true, canSend: true});
  assert.match(el('draft').placeholder, /追加/);
  assert.equal(el('send').getAttribute('aria-disabled'), 'false');
  el('composer').onsubmit(new Event('submit'));
  assert.deepEqual(sent, ['补充说明']);
});

test('deferring approval sends nothing and each request accepts exactly one decision', t => {
  const decisions = [];
  const { ui, el, blocked } = fixture(t, { onDecision: (...args) => decisions.push(args) });
  ui.showApproval({ id: 'one', kind: 'command', command: 'fixture-command' });
  assert.equal(el('approval').open, true);
  assert.match(el('approval-fields').textContent, /fixture-command/);
  el('later').onclick();
  assert.equal(el('approval').open, false);
  assert.deepEqual(decisions, []);
  el('review').onclick();
  el('accept').onclick();
  blocked('accept');
  blocked('decline');
  el('decline').onclick();
  assert.deepEqual(decisions, [['one', 'accept']]);
  ui.hideApproval();
  ui.showApproval({ id: 'two', kind: 'file', files: ['sample.txt'] });
  assert.doesNotMatch(el('approval-fields').textContent, /fixture-command/);
  el('decline').onclick();
  assert.deepEqual(decisions, [['one', 'accept'], ['two', 'decline']]);
});

test('only confirming unpairing disconnects and clears the selected conversation', t => {
  const disconnect = t.mock.fn();
  const { ui, el } = fixture(t, { onDisconnect: disconnect });
  ui.setThread({ thread: threads[0] });
  el('draft').value = '未发草稿';
  el('unbind').onclick();
  assert.equal(el('confirm').open, true);
  el('keep').onclick();
  assert.equal(el('confirm').open, false);
  assert.equal(disconnect.mock.callCount(), 0);
  assert.equal(el('draft').value, '未发草稿');
  el('unbind').onclick();
  el('disconnect').onclick();
  assert.equal(disconnect.mock.callCount(), 1);
  ui.render({ phase: 'unpaired', paired: false });
  assert.equal(el('chat').hidden, true);
  assert.equal(el('welcome').hidden, false);
  assert.equal(el('current-title').textContent, '');
  assert.equal(el('draft').value, '');
  assert.equal(document.activeElement, el('scan'));
});

test('reconnect shows messages without building a hidden catalog; opening uses the latest page',t=>{
  const {ui,el}=fixture(t)
  ui.setThread({thread:threads[0]})
  ui.setCatalog({projects,threads,loading:false})
  ui.setCatalog({projects,threads:[threads[1]],loading:false})
  assert.equal(el('drawer').open,false)
  assert.equal(buttons(el('thread-groups')).length,0)
  el('open-threads').onclick()
  const choices=buttons(el('thread-groups'))
  assert.equal(choices.length,1)
  assert.ok(choices[0].textContent.includes(threads[1].title))
})
