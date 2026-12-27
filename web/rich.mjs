// Messages are data. Only explicit web links and locally embedded raster
// images may set a URL attribute. Code, labels and unknown syntax stay text.
const maxBase64 = 4 * 1024 * 1024 // 3 MiB of bitmap bytes
const maxBitmap = maxBase64 + 32
const redacted = '已隐藏配对凭据'
const pairing = /(?:cloud-dot(?::|%3a)pair(?::|%3a)v\d+(?::|%3a)|(?:[#?&]|%23|%3f|%26)(?:pair|grant|panelToken)(?:=|%3d)|["']?panelToken["']?\s*:\s*["']?)[\w.%~+-]+/gi

export function redactPairing(text) {
  return String(text ?? '').replace(pairing, redacted)
}

export function isInlineBitmap(src) {
  if (typeof src !== 'string' || src.length > maxBitmap) return false
  const prefix = /^data:image\/(png|jpe?g|gif|webp);base64,/i.exec(src)
  if (!prefix) return false
  const data = src.slice(prefix[0].length)
  if (data.length > maxBase64 || data.length % 4 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) return false
  // Read just the signature, never decode a whole screenshot to inspect it.
  const head = atob(data.slice(0, 16))
  switch (prefix[1].toLowerCase()) {
    case 'png': return head.startsWith('\x89PNG\r\n\x1a\n')
    case 'gif': return head.startsWith('GIF87a') || head.startsWith('GIF89a')
    case 'webp': return head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP'
    default: return head.startsWith('\xff\xd8\xff')
  }
}

function element(name, text, className) {
  const node = document.createElement(name)
  if (text) node.textContent = text
  if (className) node.className = className
  return node
}

function webUrl(address) {
  if (!/^https?:\/\/[^/]/i.test(address) || /[\s\\<>"\x00-\x1f\x7f]/.test(address) ||
      address.includes(redacted)) return
  try {
    const url = new URL(address)
    if (!url.username && !url.password) return url
  } catch {
    // Keep invalid locations readable as ordinary text.
  }
}

function anchor(url, label, image) {
  const link = element('a', label)
  link.href = url.href
  link.target = '_blank'
  link.rel = 'noopener noreferrer nofollow'
  link.referrerPolicy = 'no-referrer'
  if (image) {
    link.className = 'rich-external'
    link.append(element('span', '查看原图 · ' + url.host))
  }
  return link
}

function bitmap(src, alt, onPreview) {
  const image = element('img')
  image.alt = alt || '图片'
  image.loading = 'lazy'
  image.decoding = 'async'
  const thumbnail = onPreview ? element('button', '', 'message-image') : image
  if (onPreview) {
    thumbnail.type = 'button'
    thumbnail.setAttribute('aria-label', '放大查看' + image.alt)
    thumbnail.setAttribute('aria-haspopup', 'dialog')
    thumbnail.onclick = () => onPreview({ src, alt: image.alt })
    thumbnail.append(image)
  }
  image.onerror = () => thumbnail.replaceWith(image.alt + '（图片损坏，请在电脑上查看原图）')
  image.src = src
  return thumbnail
}

// Pair delimiters once, so an unfinished link or long run of unmatched
// brackets never makes the parser re-scan the rest of a line at each opener.
function delimiters(line) {
  const pairs = new Map()
  if (!line.includes('](') && !line.includes('`')) return pairs
  const labels = [], targets = [], ticks = new Map()
  for (const match of line.matchAll(/\\.|[()[\]]|`+/g)) {
    const mark = match[0], i = match.index
    if (mark === '[') labels.push(i)
    if (mark === '(') targets.push(i)
    if (mark === ']' && labels.length) pairs.set(labels.pop(), i)
    if (mark === ')' && targets.length) pairs.set(targets.pop(), i)
    if (mark[0] === '`') {
      if (ticks.has(mark)) pairs.set(ticks.get(mark), i)
      ticks.set(mark, i)
    }
  }
  return pairs
}

function destination(value) {
  const raw = value.trim()
  const space = raw.search(/\s/)
  const url = space >= 0 && /^["'].*["']$/.test(raw.slice(space).trim()) ? raw.slice(0, space) : raw
  if (url.startsWith('<') && url.endsWith('>')) return url.slice(1, -1)
  return url.replace(/\\([()])/g, '$1')
}

function bareEnd(line, start) {
  let end = start, depth = 0, square = 0
  for (; end < line.length; end++) {
    const c = line[end]
    if (/[\s<>"'`\\，。、！？：；（）《》【】“”‘’「」]/.test(c)) break
    if (c === '(') depth++
    if (c === ')') {
      if (!depth) break
      depth--
    }
    if (c === '[') square++
    if (c === ']') {
      if (!square) break
      square--
    }
  }
  while (end > start && /[.,;:!?}]/.test(line[end - 1])) end--
  return end
}

function inline(parent, line, onPreview, bold = true) {
  const pairs = delimiters(line)
  const marks = /\\[\\`*_[\]()|]|`+|\*\*|__|!?\[|<?https?:\/\//gi
  let cursor = 0, match
  while ((match = marks.exec(line))) {
    const start = match.index, token = match[0]
    let end = marks.lastIndex, child
    if (token[0] === '\\') {
      child = token[1]
    } else if (token[0] === '`') {
      const close = pairs.get(start)
      if (close == null) continue
      child = element('code', line.slice(end, close))
      end = close + token.length
    } else if (token === '**' || token === '__') {
      if (!bold) continue
      const close = line.indexOf(token, end)
      if (close <= end) continue
      child = element('strong')
      inline(child, line.slice(end, close), onPreview, false)
      end = close + 2
    } else if (token.endsWith('[')) {
      const labelEnd = pairs.get(end - 1)
      if (labelEnd == null || line[labelEnd + 1] !== '(') continue
      const close = pairs.get(labelEnd + 1)
      if (close == null) continue
      const label = line.slice(end, labelEnd)
      const target = destination(line.slice(labelEnd + 2, close))
      const image = token === '!['
      const url = webUrl(target)
      end = close + 1
      if (url) child = anchor(url, label || (image ? '图片' : target), image)
      else if (image && isInlineBitmap(target)) child = bitmap(target, label, onPreview)
      else if (/^data:/i.test(target)) child = (label || '附件') + '（不支持此内嵌格式）'
      else child = line.slice(start, end)
    } else {
      const angle = token.startsWith('<')
      if (!angle && start && /[\w@/\\=:"']/.test(line[start - 1])) continue
      const from = start + Number(angle)
      end = bareEnd(line, from)
      const address = line.slice(from, end)
      const url = webUrl(address)
      if (url && (!angle || line[end] === '>')) {
        child = anchor(url, address)
        if (angle) end++
      } else {
        child = line.slice(start, end)
      }
    }
    if (cursor < start) parent.append(line.slice(cursor, start))
    parent.append(child)
    cursor = marks.lastIndex = end
  }
  if (cursor < line.length) parent.append(line.slice(cursor))
}

function codeBlock(source, language) {
  const block = element('div', '', 'rich-code')
  const header = element('div', '', 'rich-code-header')
  const copy = element('button', '复制代码')
  copy.type = 'button'
  copy.setAttribute('aria-live', 'polite')
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(source)
      copy.textContent = '已复制'
    } catch {
      copy.textContent = '复制受限，请长按代码手动复制'
    }
  }
  header.append(element('span', language || '代码'), copy)
  const pre = element('pre')
  pre.tabIndex = 0
  pre.append(element('code', source))
  block.append(header, pre)
  return block
}

function cells(line) {
  const row = line.trim()
  const columns = []
  let start = 0, ticks = ''
  for (const match of row.matchAll(/\\.|`+|\|/g)) {
    const token = match[0]
    if (token[0] === '`') ticks = ticks === token ? '' : ticks || token
    if (token !== '|' || ticks) continue
    if (match.index) columns.push(row.slice(start, match.index).trim())
    start = match.index + 1
  }
  if (start < row.length) columns.push(row.slice(start).trim())
  return columns
}

function table(container, lines, i, onPreview) {
  const rules = cells(lines[i + 1])
  if (!rules.length || !rules.every(rule => /^:?-+:?$/.test(rule))) return i
  const labels = cells(lines[i])
  if (labels.length !== rules.length) return i
  const scroll = element('div', '', 'rich-table')
  scroll.tabIndex = 0
  scroll.setAttribute('role', 'region')
  scroll.setAttribute('aria-label', '表格，可左右滑动')
  const grid = element('table'), head = element('thead'), body = element('tbody')
  function addRow(section, values, tag) {
    const row = element('tr')
    values.forEach((value, n) => {
      const cell = element(tag)
      if (tag === 'th') cell.scope = 'col'
      if (rules[n]?.endsWith(':')) cell.className = rules[n].startsWith(':') ? 'center' : 'right'
      inline(cell, value, onPreview)
      row.append(cell)
    })
    section.append(row)
  }
  addRow(head, labels, 'th')
  i += 2
  while (lines[i]?.includes('|')) addRow(body, cells(lines[i++]), 'td')
  grid.append(head, body)
  scroll.append(grid)
  container.append(scroll)
  return i
}

const bullet = /^([ \t]{0,16})(?:[-+*]|(\d{1,9})[.)])[ \t]+(.+)$/
function list(container, lines, i, onPreview) {
  const stack = []
  let match
  while (i < lines.length && (match = bullet.exec(lines[i]))) {
    const [, indent, number, content] = match
    const depth = indent.replaceAll('\t', '    ').length
    const tag = number ? 'ol' : 'ul'
    while (stack.length && (stack.at(-1).depth > depth ||
      (stack.at(-1).depth === depth && stack.at(-1).tag !== tag))) stack.pop()
    if (!stack.length || stack.at(-1).depth < depth) {
      const group = element(tag)
      if (number) group.start = Number(number)
      const parent = stack.at(-1)?.item || container
      parent.append(group)
      stack.push({ depth, tag, group })
    }
    const current = stack.at(-1)
    current.item = element('li')
    inline(current.item, content, onPreview)
    current.group.append(current.item)
    i++
  }
  return i
}

// The transport normally limits messages to one frame. Large embedded photos
// are mostly base64; limit markup complexity independently of image size.
function complex(text) {
  if (text.length > maxBitmap + 65536) return true
  const syntax = /[()\n]|`+|\\.|!?\[|\||\*\*|__|https?:\/\//gi
  let count = 0
  while (syntax.test(text)) if (++count > 4096) return true
  return false
}

export function renderRichText(container, text, { onPreview } = {}) {
  container.classList.add('rich')
  container.replaceChildren()
  const safe = redactPairing(String(text ?? '').replace(/\r\n?|[\u2028\u2029]/g, '\n'))
  if (complex(safe)) {
    container.append(element('p', safe))
    return
  }
  const lines = safe.split('\n')
  let paragraph = null
  for (let i = 0; i < lines.length;) {
    const line = lines[i]
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+)$/.exec(line)
    if (!line.trim()) {
      i++
    } else if (fence) {
      const start = ++i
      while (i < lines.length && !(lines[i].trim().startsWith(fence[1]) &&
        /^(?:`+|~+)$/.test(lines[i].trim()))) i++
      container.append(codeBlock(lines.slice(start, i).join('\n'), fence[2].trim().split(/\s+/, 1)[0]))
      i++
    } else if (heading) {
      const title = element('h' + heading[1].length)
      inline(title, heading[2], onPreview)
      container.append(title)
      i++
    } else if (bullet.test(line)) {
      i = list(container, lines, i, onPreview)
    } else if (/^ {0,3}>/.test(line)) {
      const quote = element('blockquote')
      while (/^ {0,3}>/.test(lines[i])) {
        inline(quote, lines[i++].replace(/^ {0,3}> ?/, ''), onPreview)
        if (/^ {0,3}>/.test(lines[i])) quote.append('\n')
      }
      container.append(quote)
    } else {
      const next = line.includes('|') && lines[i + 1]?.includes('|') ? table(container, lines, i, onPreview) : i
      if (next === i) {
        if (paragraph) paragraph.append('\n')
        else {
          paragraph = element('p')
          container.append(paragraph)
        }
        inline(paragraph, line, onPreview)
        i++
        continue
      }
      i = next
    }
    paragraph = null
  }
}
