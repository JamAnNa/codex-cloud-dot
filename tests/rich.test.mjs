import assert from 'node:assert/strict'
import test from 'node:test'
import { isInlineBitmap, renderRichText } from '../web/rich.mjs'
import { createMedia } from '../plugins/cloud-dot/media.mjs'
import { screenshot } from './fixture-image.mjs'

// No browser, clipboard or network. Strings appended here are always text.
class Element {
  constructor(tag) {
    this.tag = tag
    this.children = []
    this.classList = new Set()
    this.attributes = new Map()
  }
  set innerHTML(_) { assert.fail('Messages must never become HTML') }
  set textContent(text) { this.children = [text] }
  get textContent() {
    return this.children.map(child => typeof child === 'string' ? child : child.textContent).join('')
  }
  setAttribute(name, value) { this.attributes.set(name, value) }
  append(...nodes) { this.children.push(...nodes) }
  replaceChildren(...nodes) { this.children = nodes }
  all(tag) {
    return this.children.flatMap(child => typeof child === 'string' ? [] :
      [...(child.tag === tag ? [child] : []), ...child.all(tag)])
  }
}

function fixture(t, text, options) {
  const doc = { createElement: tag => new Element(tag) }
  const previous = globalThis.document
  globalThis.document = doc
  t.after(() => {
    if (previous) globalThis.document = previous
    else delete globalThis.document
  })
  const container = new Element('div')
  container.classList.add('message-body')
  renderRichText(container, text, options)
  assert.ok(container.classList.has('rich') && container.classList.has('message-body'))
  return container
}

test('bare and markdown links preserve balanced parentheses, queries and Chinese punctuation', t => {
  const root = fixture(t, [
    '打开（https://docs.example.org/a_(b)/c?q=1&k=2#demo），然后查看 http://example.org/list。',
    '[含括号的标题 (1)](https://example.org/v(a(b))?x=one%20two "提示")、',
    'http://[2001:db8::1] [地址](<https://example.org/resource> "说明")',
    '<https://example.org/guide> 以及 (https://example.org/a_(b)).',
  ].join('\n'))
  const links = root.all('a')
  assert.deepEqual(links.map(link => link.href), [
    'https://docs.example.org/a_(b)/c?q=1&k=2#demo',
    'http://example.org/list',
    'https://example.org/v(a(b))?x=one%20two',
    'http://[2001:db8::1]/',
    'https://example.org/resource',
    'https://example.org/guide',
    'https://example.org/a_(b)',
  ])
  for (const link of links) {
    assert.equal(link.target, '_blank')
    assert.equal(link.rel, 'noopener noreferrer nofollow')
    assert.equal(link.referrerPolicy, 'no-referrer')
  }
  assert.match(root.textContent, /demo），然后/)
  assert.match(root.textContent, /含括号的标题 \(1\)、/)
  assert.match(root.textContent, /a_\(b\)\)\.$/)
})

test('structured content, nested lists, quotes and a horizontally scrollable table', t => {
  const root = fixture(t, [
    '# 进度', '## **已完成**', '3. 审阅', '   - [记录](https://example.org/log)',
    '4. 验收', '', '> 第一行', '> 第二行 **结论**', '',
    '项目 | 计数 | 路径', ':--- | ---: | :---:', '左\\|右 | **2** | `a|b`',
    '', '结尾', '换行',
  ].join('\r\n'))
  assert.equal(root.all('h1')[0].textContent, '进度')
  assert.equal(root.all('h2')[0].textContent, '已完成')
  assert.equal(root.all('ol')[0].start, 3)
  assert.equal(root.all('ul')[0].all('a')[0].href, 'https://example.org/log')
  assert.equal(root.all('blockquote')[0].textContent, '第一行\n第二行 结论')
  assert.deepEqual(root.all('strong').map(node => node.textContent), ['已完成', '结论', '2'])
  assert.equal(root.all('th').length, 3)
  assert.deepEqual(root.all('td').map(node => node.textContent), ['左|右', '2', 'a|b'])
  assert.equal(root.all('td')[1].className, 'right')
  assert.equal(root.all('td')[2].className, 'center')
  assert.equal(root.all('div').find(node => node.className === 'rich-table').tabIndex, 0)
  assert.equal(root.all('p').at(-1).textContent, '结尾\n换行')
  renderRichText(root, '新内容')
  assert.equal(root.textContent, '新内容')
})

test('inline and fenced code are inert, copied verbatim and still selectable on denial', async t => {
  const source = 'const url = "https://example.org";\n  <a href="/data">**literal**</a>'
  const root = fixture(t, '`https://example.org`\n```js\n' + source + '\n```\n~~~\nno closer')
  assert.equal(root.all('a').length, 0)
  assert.deepEqual(root.all('code').map(node => node.textContent), ['https://example.org', source, 'no closer'])
  const copied = []
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const clipboard = { writeText: async value => copied.push(value) }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard } })
  t.after(() => {
    if (before) Object.defineProperty(globalThis, 'navigator', before)
    else delete globalThis.navigator
  })
  const button = root.all('button')[0]
  await button.onclick()
  assert.equal(button.textContent, '已复制')
  assert.deepEqual(copied, [source])
  clipboard.writeText = async () => { throw Error('unavailable') }
  await button.onclick()
  assert.match(button.textContent, /长按代码手动复制/)
  assert.equal(root.all('pre')[0].textContent, source)
})

test('HTML, files, non-web schemes and credential-bearing destinations remain non-interactive', t => {
  const root = fixture(t, [
    '<script>alert(1)</script><img src="https://example.org/image" onerror="alert(1)">',
    '[脚本](javascript:alert(1)) [文件](file:///C:/local.txt) [工作区](D:\\work\\a)',
    '[附件](//example.org/file) [邮箱](mailto:hello@example.org) [空白](https://a b)',
    '[账户](https://user:pass@example.org/path) ![路径](/tmp/a.png) [坏主机](http://[)',
    '![矢量](data:image/svg+xml;base64,PHN2Zy8+) [页面](data:text/html;base64,QQ==)',
    'D:\\work\\a /tmp/q file:///home/user/javascript:alert(1)',
  ].join('\n'))
  for (const tag of ['a', 'img', 'button', 'script']) assert.equal(root.all(tag).length, 0)
  assert.match(root.textContent, /<script>alert\(1\)<\/script>/)
  assert.match(root.textContent, /D:\\work\\a/)
})

test('pairing material is redacted in prose, links, code and labels', t => {
  const secret = 'unique_private_marker_'.repeat(2)
  const root = fixture(t, [
    'cloud-dot:pair:v1:' + secret,
    'https://dot.example.com/#pair=' + secret,
    '[邀请](http://127.0.0.1:12345/#grant=' + secret + ')',
    '![截图](https://example.org/%23pair%3D' + secret + ')',
    '```json', '{"panelToken":"' + secret + '"}', '```',
    '`cloud-dot%3Apair%3Av1%3A' + secret + '`',
  ].join('\n'))
  assert.equal(root.all('a').length, 0)
  assert.equal(root.all('img').length, 0)
  assert.ok(!root.textContent.includes(secret))
  assert.match(root.all('pre')[0].textContent, /已隐藏配对凭据/)
})

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='

test('embedded PNG opens the local viewer only on demand, external images never get an img src', t => {
  const calls = []
  const root = fixture(t, '![测试截图](' + png + ')\n![原图](https://example.org/a_(1).png)', {
    onPreview: value => calls.push(value),
  })
  assert.deepEqual(root.all('img').map(node => node.src), [png])
  assert.equal(root.all('a').length, 1)
  const external = root.all('a')[0]
  assert.equal(external.href, 'https://example.org/a_(1).png')
  assert.match(external.textContent, /查看原图 · example\.org/)
  assert.equal(calls.length, 0)
  root.all('button')[0].onclick()
  assert.deepEqual(calls, [{ src: png, alt: '测试截图' }])
  renderRichText(root, '![离线图](' + png + ')')
  assert.equal(root.all('img')[0].alt, '离线图')
  assert.equal(root.all('button').length, 0)
})

test('bitmap validation checks MIME, base64, file signature and size before rendering', () => {
  assert.ok(isInlineBitmap(png))
  for (const [mime, header] of [
    ['jpeg', '\xff\xd8\xff\xe0'], ['gif', 'GIF89a'], ['webp', 'RIFF1234WEBP']
  ]) assert.ok(isInlineBitmap('data:image/' + mime + ';base64,' + btoa(header)))
  const encoded = png.slice(png.indexOf(',') + 1, -4).padEnd(4 * 1024 * 1024, 'A')
  for (const invalid of [
    'data:image/png;base64,' + encoded + 'AAAA',
    null, {}, '', 'https://example.org/image.png', 'data:image/png;base64,PHN2Zy8+',
    png.replace('png', 'jpeg'), png + '#', png + 'A', png + 'A'.repeat(4 * 1024 * 1024),
    'data:image/svg+xml;base64,PHN2Zy8+',
  ]) assert.equal(isInlineBitmap(invalid), false)
})

test('history and live replies keep external links separate from controlled screenshot previews', async t => {
  const calls = []
  const media = createMedia('fixture', name => calls.push(name))
  const context = { id: 'fixture', cwd: 'work' }
  media.select(context.id)
  const image = screenshot()
  const text = '![外部](https://example.org/original_(1).png)\n![截图](' + image + ')'
  const turn = { id: 'turn', status: 'completed', items: [
    { type: 'userMessage', content: [{ type: 'text', text }] },
    { type: 'agentMessage', text },
  ] }
  const root = fixture(t, '')
  for (const live of [false, true]) {
    const messages = await media.messages(context, turn, value => value, live)
    assert.deepEqual(messages.map(message => message.side), live ? ['computer'] : ['me', 'computer'])
    for (const message of messages) {
      renderRichText(root, message.text)
      assert.equal(root.all('a')[0].href, 'https://example.org/original_(1).png')
      assert.equal(root.all('img').length, 0)
      assert.equal(message.images.length, 1)
      assert.ok(!message.text.includes('base64'))
      const src = media.get(context.id, message.images[0].id)
      assert.ok(isInlineBitmap(src) && src === image)
    }
  }
  assert.deepEqual(calls, [])
})

test('pathological punctuation falls back to bounded DOM without dropping long text', t => {
  const long = 'https://example.org/' + 'a'.repeat(24000)
  const root = fixture(t, long)
  assert.equal(root.all('a')[0].href, long)
  for (const input of ['[bad]('.repeat(35000), '('.repeat(120000), '***'.repeat(30000), '`'.repeat(10000) + 'open\nlong']) {
    renderRichText(root, input)
    assert.ok(root.children.length < 4)
    assert.equal(root.all('a').length, 0)
    if (!input.startsWith('`')) assert.equal(root.textContent, input)
  }
})
