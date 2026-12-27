import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { mount } from '../web/ui.mjs'

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8')
const online = { phase: 'online', paired: true, device: true, canSend: true }
const command = { id: 'c', kind: 'command', status: 'running', cwd: 'D:\\示例',
  command: 'echo "<script>fixture</script> https://example.org/?pair=privateFixture"' }
const patch = { id: 'f', kind: 'file', status: 'completed', truncated: true, changes: [
  { path: 'before.js', moveTo: 'after.js', kind: 'update', diff: '@@ -1 +1 @@\r\n-before\r\n+after\n' },
  { path: 'add.js', kind: 'add', diff: 'new' },
  { path: 'old.js', kind: 'delete', diff: '<img src="fixture">' },
] }

// DOM operations used by mount, in memory only. No network, clipboard or command execution.
class Element {
  constructor(tag) {
    this.tag = tag
    this.children = []
    this.attrs = new Map()
    this.dataset = {}
    this.offsetHeight = 0
    this.value = ''
    this.classList = new Set()
    this.classList.toggle = () => {}
  }
  set innerHTML(_) { assert.fail('unexpected HTML') }
  setAttribute(name, value) { this.attrs.set(name, value) }
  removeAttribute(name) { this.attrs.delete(name) }
  get firstElementChild() { return this.children[0] }
  get textContent() { return this.children.map(child => child.textContent ?? child).join('') }
  set textContent(value) { this.replaceChildren(value) }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1)
    this.parent = null
  }
  insertBefore(child, before) {
    if (typeof child !== 'string') {
      child.remove()
      child.parent = this
    }
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child)
  }
  append(...nodes) { for (const child of nodes) this.insertBefore(child, null) }
  prepend(...nodes) { for (const child of nodes.reverse()) this.insertBefore(child, this.firstElementChild) }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes) }
  all(name) {
    return this.children.flatMap(child => typeof child === 'string' ? [] :
      [...(child.tag === name || child.className === name ? [child] : []), ...child.all(name)])
  }
}

function fixture(t) {
  const previous = globalThis.document
  t.after(() => {
    if (previous) globalThis.document = previous
    else delete globalThis.document
  })
  const nodes = new Map(Array.from(html.matchAll(/<(\w+)[^>]*\sid="([^"]+)"/g),
    ([, tag, id]) => [id, new Element(tag)]))
  const el = id => nodes.get(id)
  globalThis.document = { body: new Element('body'), getElementById: el, createElement: tag => new Element(tag) }
  const timeline = el('timeline')
  Object.assign(timeline, { scrollTop: 450, scrollHeight: 800, clientHeight: 350 })
  const ui = mount({ onCancelScan() {} })
  ui.render(online)
  ui.setThread({ thread: { id: 'a' } })
  return { ui, el, list: el('messages'), timeline }
}

function expand(details) {
  assert.equal(details.firstElementChild.tag, 'summary')
  details.open = true
  details.ontoggle()
}

test('one streaming reply follows the bottom, preserves scrollback, then becomes rich text in place', t => {
  const { ui, list, timeline, el } = fixture(t)
  ui.live({ stage: 'thinking', text: '', reasoning: 'privateFixture', actions: [] })
  assert.equal(list.textContent, '正在思考')
  assert.equal(el('empty').hidden, true)
  assert.equal(timeline.scrollTop, 800)
  const row = list.firstElementChild
  timeline.scrollTop = 100
  const snapshot = { stage: 'writing', text: '第一行 #pair=privateFixture', actions: [] }
  ui.live(snapshot)
  ui.live(snapshot)
  assert.equal(list.textContent, '第一行 已隐藏配对凭据正在回复')
  assert.equal(list.all('live-status').length, 1)
  assert.equal(timeline.scrollTop, 100)
  ui.addMessage({ side: 'computer', text: '**完成**' })
  ui.live(null)
  assert.equal(timeline.scrollTop, 100)
  assert.equal(list.children.length, 1)
  assert.equal(list.firstElementChild, row)
  assert.equal(list.all('strong')[0].textContent, '完成')
  assert.equal(list.all('live-status').length, 0)
})

test('expanded read-only commands and diff blocks survive follow-ups, state changes and final delivery', t => {
  const { ui, list } = fixture(t)
  ui.live({ stage: 'command', text: '', actions: [command] })
  const details = list.all('details')[0]
  assert.equal(details.children.length, 1)
  expand(details)
  const pre = details.all('action-command')[0]
  assert.match(pre.textContent, /<script>fixture<\/script>/)
  assert.match(details.textContent, /D:\\示例/)
  ui.addMessage({ side: 'me', text: '追加', actions: [command] })
  assert.equal(list.children[0].className, 'me')
  assert.equal(list.children[1].className, 'computer')
  const actions = [{ ...command, status: 'failed' }, patch]
  ui.live({ stage: 'files', text: '进行中', actions })
  const diff = details.all('change-diff')[0]
  assert.equal(diff.textContent, '@@ -1 +1 @@\n-before\n+after\n')
  assert.equal(diff.all('diff-add')[0].textContent, '+after\n')
  assert.equal(diff.all('diff-delete')[0].textContent, '-before\n')
  assert.match(details.textContent, /移动before.js → after.js/)
  assert.match(details.textContent, /新增add.js/)
  assert.match(details.textContent, /删除old.js/)
  assert.match(details.textContent, /内容已截断/)
  assert.match(details.firstElementChild.textContent, /1 项失败/)
  ui.addMessage({ side: 'computer', text: '完成', actions: structuredClone(actions) })
  assert.equal(list.all('details').length, 1)
  assert.equal(list.all('details')[0], details)
  assert.equal(details.open, true)
  assert.equal(details.all('action-command')[0], pre)
  assert.equal(details.all('change-diff')[0], diff)
  assert.doesNotMatch(list.textContent, /privateFixture/)
  for (const tag of ['button', 'a', 'script', 'img']) assert.equal(details.all(tag).length, 0)
})

test('replacement, cancellation, switching and clearing discard only the intended rows', t => {
  const { ui, list, el } = fixture(t)
  const snapshot = { stage: 'working', text: '', actions: [patch, command] }
  ui.live(snapshot)
  const details = list.all('details')[0]
  expand(details)
  ui.live({ stage: 'finishing', text: '稍候', actions: [patch] })
  assert.equal(details.all('action-command').length, 0)
  ui.live(null)
  assert.equal(list.children.length, 0)
  assert.equal(el('empty').hidden, false)
  ui.live(snapshot)
  ui.setThread({ thread: { id: 'b' } })
  assert.equal(list.children.length, 0)
  ui.live(snapshot)
  ui.clearMessages()
  ui.live({ stage: 'approval', text: '', actions: [] })
  assert.equal(list.textContent, '等待审批')
  ui.prependMessages([{ side: 'computer', text: '上轮', actions: [{ ...command, status: 'declined' }] }])
  ui.live(null)
  const prior = list.firstElementChild
  expand(prior.all('details')[0])
  assert.match(prior.textContent, /已拒绝/)
  assert.equal(list.children.length, 1)
  assert.equal(el('empty').hidden, true)
})

test('resetting the preview for a phone follow-up retains both deliveries and only the latest reply', t => {
  const { ui, list, el } = fixture(t)
  ui.addMessage({ id: 'first', side: 'me', text: '发起任务', state: '发送中' })
  ui.render({ ...online, working: true, appending: true, live: true, detail: 'Codex 正在回复' })
  assert.equal(el('connection').hidden, true)
  ui.live({ stage: 'writing', text: '旧预览', actions: [command] })
  ui.live(null)
  ui.addMessage({ id: 'second', side: 'me', text: '补充说明', state: '发送中' })
  ui.updateMessage('second', '已追加')
  for (let n = 1; n <= 100; n++) ui.live({ stage: 'writing', text: '新'.repeat(n * 95), actions: [] })
  assert.equal(list.children.length, 3)
  assert.equal(list.all('live-status').length, 1)
  assert.equal(list.textContent, '发起任务发送中补充说明已追加' + '新'.repeat(9500) + '正在回复')
  ui.updateMessage('first', '已送达')
  ui.addMessage({ side: 'computer', text: '已完成' })
  ui.live(null)
  assert.equal(list.textContent, '发起任务已送达补充说明已追加已完成')
})
