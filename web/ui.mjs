import { installCommand } from './installer.mjs'
import { isInlineBitmap, redactPairing, renderRichText } from './rich.mjs'

const phases = {
  unpaired: '未配对', pairing: '等待确认', connecting: '连接中',
  online: '已连接', offline: '已离线', error: '连接异常',
}

const stages = {
  thinking: '正在思考', writing: '正在回复', command: '正在执行命令', files: '正在修改文件',
  approval: '等待审批', working: '正在处理', finishing: '正在整理回复',
}
const actionStates = { running: '进行中', completed: '已完成', failed: '失败', declined: '已拒绝' }
const changeKinds = { add: '新增', delete: '删除', update: '修改' }
const progressKinds = { summary: '思考摘要', commentary: '进度说明', partial: '阶段回复', plan: '计划' }
const stepStates = { pending: '待处理', inProgress: '进行中', completed: '已完成' }

function node(tag, className, text) {
  const element = document.createElement(tag)
  element.className = className
  if (text) element.textContent = text
  return element
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text
}

function fileChange({ path, kind, moveTo, diff }) {
  const file = node('div', 'changed-file')
  const label = moveTo ? '移动' : changeKinds[kind] || '变更'
  const name = redactPairing(path) + (moveTo ? ' → ' + redactPairing(moveTo) : '')
  file.append(node('span', 'change-kind', label), node('code', 'change-path', name))
  if (!diff) return file
  const patch = node('pre', 'change-diff')
  patch.tabIndex = 0
  patch.setAttribute('aria-label', name + ' 的变更内容')
  // Group adjacent lines of the same color without dropping blank lines.
  const source = redactPairing(diff).replace(/\r\n?/g, '\n')
  let block = '', color
  for (const [line] of source.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const next = /^(?:@@|--- |\+\+\+ )/.test(line) ? 'diff-header'
      : kind === 'add' || (kind !== 'delete' && line[0] === '+') ? 'diff-add'
      : kind === 'delete' || line[0] === '-' ? 'diff-delete' : 'diff-context'
    if (block && next !== color) {
      patch.append(node('span', color, block))
      block = ''
    }
    color = next
    block += line
  }
  if (block) patch.append(node('span', color, block))
  file.append(patch)
  return file
}

function actionRow() {
  const item = node('div', 'turn-action')
  const title = node('p', 'action-title')
  const body = node('div', 'action-body')
  const note = node('p', 'action-note', '内容已截断，请在电脑上查看完整记录。')
  item.append(title, body, note)
  let last
  function update(action) {
    const { kind, status, command, cwd, changes = [] } = action
    const shell = kind === 'command'
    setText(title, (shell ? '命令' : '文件变更') + ' · ' + (actionStates[status] || '状态未知'))
    if (title.dataset.status !== status) title.dataset.status = status
    if (note.hidden !== !action.truncated) note.hidden = !action.truncated
    // Status-only updates must not reset a reader's selection or diff scroll position.
    const content = shell ? [command, cwd] : changes
    const signature = JSON.stringify(content)
    if (signature === last) return
    last = signature
    body.replaceChildren()
    if (shell) {
      if (cwd) body.append(node('p', 'action-cwd', '工作目录 ' + redactPairing(cwd)))
      body.append(node('pre', 'action-command', redactPairing(command) || '电脑未提供命令文本。'))
    } else if (changes.length) {
      for (const change of changes) body.append(fileChange(change))
    } else {
      body.append(node('p', 'action-note', '电脑未提供文件变更详情。'))
    }
  }
  return { item, update }
}

// Open disclosures retain existing DOM nodes by item ID. A closed history entry
// doesn't need the potentially long list of steps or diff blocks until opened.
function turnDetails(className, createRow) {
  const details = node('details', className)
  const summary = node('summary', 'activity-summary')
  details.setAttribute('aria-live', 'off')
  details.append(summary)
  let entries = []
  const rows = new Map()
  function paint() {
    if (!details.open) return
    entries.forEach((entry, index) => {
      const row = rows.get(entry.id) || createRow()
      rows.set(entry.id, row)
      row.update(entry)
      const current = details.children[index + 1]
      if (row.item !== current) details.insertBefore(row.item, current || null)
    })
  }
  details.ontoggle = paint
  function update(next, label) {
    entries = next
    const ids = new Set(entries.map(entry => entry.id))
    for (const [id, row] of rows) {
      if (ids.has(id)) continue
      row.item.remove()
      rows.delete(id)
    }
    if (details.hidden !== !entries.length) details.hidden = !entries.length
    setText(summary, label)
    paint()
  }
  return { details, update }
}

function updateActivity(row, value) {
  const actions = Array.isArray(value) ? value : []
  if (!row.tools) {
    if (!actions.length) return
    row.tools = turnDetails('turn-activity', actionRow)
    row.item.insertBefore(row.tools.details, row.progress?.details || row.body)
  }
  const commands = actions.filter(action => action.kind === 'command').length
  const files = actions.length - commands
  const failed = actions.filter(action => action.status === 'failed').length
  const declined = actions.filter(action => action.status === 'declined').length
  row.tools.update(actions, [commands && commands + ' 条命令', files && files + ' 次文件变更',
    failed && failed + ' 项失败', declined && declined + ' 项已拒绝'].filter(Boolean).join(' · '))
}

// Only public display fields can enter the disclosure, even when it is closed.
function progressEntries(progress) {
  const entries = new Map()
  if (!Array.isArray(progress)) return []
  for (const value of progress) {
    if (!value || typeof value.id !== 'string' || !value.id ||
        typeof value.kind !== 'string' || !Object.hasOwn(progressKinds, value.kind)) continue
    const text = typeof value.text === 'string' ? redactPairing(value.text) : ''
    const steps = []
    if (value.kind === 'plan' && Array.isArray(value.steps)) {
      for (const step of value.steps) {
        if (typeof step?.step !== 'string' || !step.step.trim() ||
            typeof step.status !== 'string' || !Object.hasOwn(stepStates, step.status)) continue
        steps.push({ step: redactPairing(step.step), status: step.status })
      }
    }
    if (text.trim() || steps.length) {
      entries.set(value.id, { id: value.id, kind: value.kind, text, steps, truncated: value.truncated === true })
    }
  }
  return [...entries.values()]
}

function progressRow() {
  const item = node('div', 'progress-entry')
  const title = node('p', 'progress-title')
  const body = node('p', 'progress-text')
  const plan = node('ol', 'progress-plan')
  const note = node('p', 'action-note')
  body.dir = 'auto'
  item.append(title, body, plan, note)
  function update({ kind, text, steps, truncated }) {
    setText(title, progressKinds[kind])
    setText(body, text)
    steps.forEach(({ step, status }, index) => {
      let row = plan.children[index]
      if (!row) {
        row = node('li', 'plan-step')
        row.append(node('span', 'step-status'), node('span', 'step-text'))
        plan.append(row)
      }
      if (row.dataset.status !== status) row.dataset.status = status
      setText(row.children[0], stepStates[status])
      setText(row.children[1], step)
    })
    while (plan.children.length > steps.length) plan.children[steps.length].remove()
    setText(note, truncated ? '仅显示部分过程，请在电脑上查看完整记录。' : '')
  }
  return { item, update }
}

function updateProgress(row, progress, live) {
  const entries = progressEntries(progress)
  if (!row.progress) {
    if (!entries.length) return
    row.progress = turnDetails('turn-progress', progressRow)
    // Only set open on the first snapshot. A manual collapse lasts for this turn.
    row.progress.details.open = live
    row.item.insertBefore(row.progress.details, row.body)
  }
  if (live || progress !== undefined) {
    row.progress.update(entries, entries.length ? '过程 · ' + entries.length + ' 条' : '')
  }
  if (!live) row.progress.details.open = false
}

// Use the device, not viewport width. A touch laptop can use the desktop installer.
function desktopPlatform({ userAgentData, userAgent = '', platform = '', maxTouchPoints = 0 }) {
  if (userAgentData?.mobile || /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent)) return null
  const os = userAgentData?.platform || platform
  if (/Android|iOS|iPad|iPhone|iPod/i.test(os)) return null
  if (/Mac/i.test(os || userAgent) && maxTouchPoints > 1) return null
  if (/^Win/i.test(os) || /Windows NT/i.test(userAgent)) return 'windows'
  return /^(Mac|Linux|Chrome OS)/i.test(os) || /Macintosh|X11|CrOS/i.test(userAgent) ? 'unix' : null
}

function setupInstaller(el, platform) {
  const dialog = el('install-dialog')
  const command = el('install-command')
  const status = el('install-status')
  const assets = el('desktop-install').dataset?.packages
  let packages
  try {
    packages = JSON.parse(assets)
    installCommand(platform, packages, location.origin)
  } catch {
    el('install-unavailable').hidden = false
    return
  }
  el('install-updates').hidden = !packages.signed
  const platforms = { windows: 'PowerShell', cmd: 'CMD', unix: '终端' }
  let line
  function choose(selected) {
    line = installCommand(selected, packages, location.origin)
    command.textContent = line
    for (const name of Object.keys(platforms)) {
      el('install-' + name).setAttribute('aria-pressed', String(selected === name))
    }
    el('install-instructions').textContent = '将命令粘贴到 ' + platforms[selected] + '，按回车下载并安装插件。'
    status.textContent = ''
  }
  el('desktop-install').hidden = false
  el('desktop-install').onclick = () => {
    choose(platform)
    dialog.showModal()
  }
  el('close-install').onclick = () => dialog.close()
  for (const name of Object.keys(platforms)) {
    el('install-' + name).onclick = () => choose(name)
  }
  el('copy-install').onclick = async () => {
    const selected = line
    try {
      await navigator.clipboard.writeText(selected)
      if (selected === line) status.textContent = '已复制，请在终端粘贴并按回车。'
    } catch {
      if (selected === line) status.textContent = '浏览器无法写入剪贴板，请手动选中上方命令并复制。'
    }
  }
}

// 3 MiB of image bytes expands to 4 MiB of base64, excluding the data URL prefix.
const maxBase64Length = 4 * 1024 * 1024

async function prepareImage(file) {
  if (!/^image\/(?:png|jpeg|webp)$/i.test(file.type)) {
    throw Error('不支持此图片格式，请选择 PNG、JPEG 或 WebP 图片。')
  }
  const canvas = document.createElement('canvas')
  let bitmap
  try {
    bitmap = await createImageBitmap(file)
    const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height))
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d')
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    // Try the original format first to keep small PNG screenshots lossless.
    const encode = (type, quality) => {
      const src = canvas.toDataURL(type, quality)
      return src.length - src.indexOf(',') - 1 <= maxBase64Length && isInlineBitmap(src) ? src : null
    }
    const original = encode(file.type, .92)
    if (original) return original
    context.globalCompositeOperation = 'destination-over'
    context.fillStyle = '#fff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    for (const quality of [.84, .7, .55]) {
      const src = encode('image/jpeg', quality)
      if (src) return src
    }
  } catch {
    throw Error('图片读取失败，请重新选择一张 PNG、JPEG 或 WebP 图片。')
  } finally {
    bitmap?.close()
    canvas.width = canvas.height = 0
  }
  throw Error('压缩后的图片仍超过 3 MiB，请裁剪后重新添加。')
}

export function mount(handlers) {
  const el = id => document.getElementById(id)
  const desktop = desktopPlatform(globalThis.navigator ?? {})
  el('phone-entry').hidden = Boolean(desktop)
  if (desktop) {
    el('start-title').textContent = '在电脑上安装 Cloud DOT'
    el('start-intro').textContent = '安装后，在 Codex 的插件页打开 Cloud DOT，即可用手机连接这台电脑。'
    setupInstaller(el, desktop)
  }
  el('start').hidden = false
  const draft = el('draft')
  const fileInput = el('attachment-file')
  const preview = el('image-preview')
  const previewImage = el('preview-image')
  const imageRequests = new Map()
  let imageObserver
  let nextImageId = 0
  let attachment
  let pickerThread
  const imageInput = el('qr-image')
  const scanner = el('scanner')
  const camera = el('camera')
  const confirm = el('confirm')
  const approval = el('approval')
  const timeline = el('timeline')
  const messages = el('messages')
  let liveRow
  const drawer = el('drawer')
  const search = el('search')
  const filter = el('project-filter')
  const project = el('new-project')
  const states = new Map()
  const drafts = new Map()
  let catalog = { threads: [], projects: [] }
  let selection = { thread: null }
  let listDirty = false
  let offerList = true
  let rows = []
  let searchTimer
  let editingSearch = false
  let view = { phase: 'unpaired', paired: false, canSend: false }
  let toastTimer
  let review
  let suspended = false

  function reason(id, text) {
    el(id).setAttribute('aria-disabled', String(Boolean(text)))
    el(id + '-reason').textContent = text
  }

  function composerBlock() {
    if (view.phase === 'connecting') return '正在连接电脑，请等连接成功后再发送。'
    if (!view.paired || view.phase !== 'online') return '电脑未连接。请保持电脑在线并打开 Codex，然后点「重新连接」。'
    if (view.navigating || selection.loading) return '正在加载对话，请等加载完成后再发送。'
    if (review) return '当前任务等待审批，请先处理这条对话的审批请求。'
    if (view.working && !view.appending) return view.perThread
      ? '正在等待电脑确认。确认后可继续追加，也可以先切换对话。'
      : '电脑正在处理上一条消息，请等本轮结束后再发送。'
    if (isDevice() && !selection.thread) return projectHint() || '请先从对话列表选择或新建一个对话。'
    return view.canSend ? '' : view.detail || '请等当前消息处理完成后再发送。'
  }

  function imageBlock() {
    if (!view.images || !isDevice()) return '当前连接不支持图片。请更新电脑端 Cloud DOT，等任务完成后重启 Codex，再刷新手机页面。'
    return ''
  }

  function attachBlock() {
    if (attachment) return '每次可发送一张图片，请先移除或发送当前图片。'
    return imageBlock() || (typeof globalThis.createImageBitmap !== 'function' ? '此浏览器无法处理图片，请更新浏览器后重试。' : '')
  }

  function sendBlock() {
    if (!attachment) return draft.value.trim() ? '' : view.images ? '请先输入消息或添加图片。' : '请先输入消息。'
    if (attachment.thread !== selection.thread?.id) return '对话已切换，请移除图片后重新添加。'
    return imageBlock() || (attachment.src ? '' : '正在处理图片，请稍候，或移除图片后发送文字。')
  }

  function refresh() {
    const blocked = composerBlock()
    const attachReason = blocked || attachBlock()
    reason('attach', attachReason)
    el('attach').title = attachReason ? '' : '添加图片，也可以在输入框粘贴截图'
    reason('send', blocked || sendBlock())
  }

  function clearAttachment() {
    pickerThread = undefined
    if (!attachment) return
    attachment = undefined
    el('attachment').hidden = true
    el('preview-attachment').hidden = true
    el('attachment-image').removeAttribute('src')
    el('attachment-status').textContent = ''
    refresh()
  }

  async function attachImage(file) {
    const blocked = composerBlock() || attachBlock()
    if (blocked) return toast(blocked)
    const pending = attachment = { thread: selection.thread.id }
    el('attachment').hidden = false
    el('attachment-status').textContent = '正在处理图片…'
    refresh()
    try {
      const src = await prepareImage(file)
      if (attachment !== pending) return
      pending.src = src
      el('attachment-image').src = src
      el('preview-attachment').hidden = false
      el('attachment-status').textContent = '点图可预览，切换对话会移除图片。'
      refresh()
    } catch (error) {
      if (attachment !== pending) return
      clearAttachment()
      toast(error.message)
    }
  }

  function render(next) {
    const { phase, detail, paired, code } = next
    const pairing = phase === 'pairing'
    const inChat = Boolean(paired) && !pairing
    const retry = phase === 'offline' || phase === 'error'
    const status = phases[phase] || '未配对'
    document.body.dataset.phase = phase
    document.body.classList.toggle('in-chat', inChat)
    el('status').hidden = Boolean(desktop) && !pairing && !inChat
    el('status').textContent = status
    el('welcome').hidden = inChat
    if ((pairing || inChat) && el('install-dialog').open) el('install-dialog').close()
    el('chat').hidden = !inChat
    el('unbind').hidden = !inChat
    el('start').hidden = pairing
    el('pairing').hidden = !pairing
    el('code').textContent = pairing ? (code || '') : ''
    el('code').hidden = !pairing || !code
    el('pairing-detail').textContent = pairing ? (detail || '') : ''
    el('pairing-title').textContent = code ? '请在电脑上确认' : '正在连接电脑'
    el('pairing-guide').hidden = !pairing || !code
    scanProblem(pairing || inChat ? '' : detail)
    el('retry').hidden = !retry
    el('connection').hidden = !inChat || (phase === 'online' &&
      (!detail || (next.canSend && !next.appending) || (next.live && next.appending)))
    el('chat-detail').textContent = !inChat ? '' : detail ||
      (retry ? '请检查网络，保持电脑唤醒并打开 Codex。' : '正在连接电脑…')
    if (!inChat && confirm.open) confirm.close()
    if (pairing || inChat) handlers.onCancelScan()
    if (pairing && view.phase !== 'pairing') el('pairing-title').focus()
    if (!pairing && !inChat && (view.phase === 'pairing' || view.paired)) {
      el(desktop ? 'desktop-install' : 'scan').focus()
    }
    const wasDevice = isDevice()
    const wasPaired = view.paired
    view = { ...next }
    el('send').setAttribute('aria-label', view.appending ? '追加到当前任务' : '发送')
    draft.placeholder = view.appending ? '追加到当前任务…' : view.images ? '输入消息或粘贴截图…' : '给 Codex 发消息…'
    if ((wasPaired && !paired) || (wasDevice && !isDevice())) {
      clearNavigation()
      clearMessages()
    }
    el('thread-bar').hidden = !isDevice()
    el('legacy').hidden = !inChat || isDevice()
    el('confirm-detail').textContent = isDevice()
      ? '解除后，这台手机将无法继续访问电脑上的对话和工作区。再次连接需要重新配对。'
      : '解除后，这台手机将无法继续向该对话发消息。再次连接需要重新配对。'
    if (isDevice()) {
      refreshNavigation()
      refreshThread()
      offerInitialList()
    }
    if (!inChat) hideApproval()
    if (review) {
      if (phase !== 'online') review.stale = true
      refreshReview()
    }
    for (const request of imageRequests.values()) request.refresh()
    refresh()
  }

  function clearMessages() {
    if (!isDevice()) hideApproval()
    closePreview()
    imageObserver?.disconnect()
    imageRequests.clear()
    states.clear()
    liveRow = null
    messages.replaceChildren()
    el('empty').hidden = false
    if (!isDevice()) draft.value = ''
    else refreshThread()
    refresh()
  }

  function closePreview() {
    if (!preview.open) return
    preview.close()
    previewImage.removeAttribute('src')
    previewImage.alt = ''
  }

  function onPreview({ src, alt }) {
    if (!isInlineBitmap(src) || approval.open) return
    previewImage.alt = alt || '对话图片'
    previewImage.src = src
    if (!preview.open) preview.showModal()
  }

  el('close-preview').onclick = preview.oncancel = closePreview
  preview.onclick = event => { if (event.target === preview) closePreview() }

  function messageImage({ id, alt, src, unavailable }) {
    const container = document.createElement('div')
    container.className = 'message-attachment'
    const button = document.createElement('button')
    const hint = document.createElement('span')
    const title = alt || '对话图片'
    button.type = 'button'
    hint.setAttribute('role', 'tooltip')
    hint.id = 'load-image-reason-' + ++nextImageId
    container.append(button, hint)
    let loading = false
    let failed = ''

    function placeholder(message) {
      container.className = 'message-unavailable'
      container.textContent = title + ' · ' + message
    }

    function show(value) {
      const image = document.createElement('img')
      image.alt = title
      image.onerror = () => {
        if (!container.isConnected) return
        if (!id) return placeholder('无法显示，请在电脑上查看原图。')
        failed = '无法显示图片。'
        watch()
      }
      button.className = 'message-image'
      button.setAttribute('aria-label', '放大查看' + title)
      button.setAttribute('aria-haspopup', 'dialog')
      button.setAttribute('aria-controls', 'image-preview')
      button.setAttribute('aria-disabled', 'false')
      button.onclick = () => onPreview({ src: value, alt: title })
      hint.textContent = ''
      button.replaceChildren(image)
      image.src = value
    }

    function blocked() {
      if (loading) return '图片正在加载，请稍候。'
      if (view.phase !== 'online') return offlineReason()
      if (view.navigating) return '正在加载对话，请等加载完成后查看图片。'
      return imageBlock() || (typeof handlers.onImageLoad !== 'function' ? '此版本无法读取图片，请刷新页面后重试。' : '')
    }

    function refresh() {
      const reason = blocked()
      button.setAttribute('aria-disabled', String(Boolean(reason)))
      hint.textContent = reason
      button.textContent = loading ? '正在加载图片…' : failed ? failed + ' 点此重试' : '加载图片 · ' + title
      if (reason || failed) imageObserver?.unobserve(button)
      else imageObserver?.observe(button)
    }

    async function load() {
      if (blocked() || !imageRequests.has(button)) return
      loading = true
      refresh()
      try {
        const value = await handlers.onImageLoad(id)
        if (!imageRequests.has(button)) return
        if (!isInlineBitmap(value)) throw Error('图片格式不受支持。')
        imageRequests.delete(button)
        show(value)
      } catch (error) {
        if (!imageRequests.has(button)) return
        failed = error?.message || '图片加载失败。'
        loading = false
        refresh()
      }
    }

    function watch() {
      if (!imageObserver && globalThis.IntersectionObserver) {
        imageObserver = new IntersectionObserver(entries => {
          for (const entry of entries) {
            if (entry.isIntersecting) imageRequests.get(entry.target)?.load()
          }
        }, { root: timeline, rootMargin: '120px 0px' })
      }
      loading = false
      button.className = 'image-request'
      button.removeAttribute('aria-label')
      button.removeAttribute('aria-haspopup')
      button.removeAttribute('aria-controls')
      button.setAttribute('aria-describedby', hint.id)
      button.onclick = load
      imageRequests.set(button, { refresh, load })
      refresh()
    }

    if (isInlineBitmap(src)) show(src)
    else if (unavailable || !id) placeholder(typeof unavailable === 'string' ? unavailable : '图片不可用，请在电脑上查看。')
    else watch()
    return container
  }

  function messageRow(side) {
    const item = node('li', side === 'me' || side === 'computer' ? side : 'system')
    const body = node('div', 'message-body')
    body.dir = 'auto'
    item.append(body)
    return { item, body }
  }

  function atBottom() {
    return timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <= 4
  }

  function live(snapshot) {
    if (!snapshot) {
      if (!liveRow) return
      liveRow.item.remove()
      liveRow = null
      el('empty').hidden = Boolean(messages.firstElementChild || selection.loading || selection.error)
      return
    }
    if (!view.paired || view.phase === 'pairing') return
    const follow = atBottom()
    if (!liveRow) {
      liveRow = messageRow('computer')
      liveRow.body.className = 'message-body live-text'
      // Announce stage changes, not the entire growing reply on each update.
      liveRow.body.setAttribute('aria-live', 'off')
      liveRow.status = node('p', 'live-status')
      liveRow.status.setAttribute('role', 'status')
      liveRow.item.append(liveRow.status)
      el('empty').hidden = true
      messages.append(liveRow.item)
    }
    // Text deltas reuse these arrays. Update expanded tools and progress only
    // when the phone receives a replacement snapshot for that section.
    if (liveRow.lastActions !== snapshot.actions) {
      updateActivity(liveRow, snapshot.actions)
      liveRow.lastActions = snapshot.actions
    }
    if (liveRow.lastProgress !== snapshot.progress) {
      updateProgress(liveRow, snapshot.progress, true)
      liveRow.lastProgress = snapshot.progress
    }
    setText(liveRow.body, redactPairing(snapshot.text))
    setText(liveRow.status, stages[snapshot.stage] || stages.working)
    if (follow) timeline.scrollTop = timeline.scrollHeight
  }

  function messageItem({ id, side, text, state, images, actions, progress }, row = messageRow(side)) {
    const { item, body } = row
    if (row.status) {
      row.status.remove()
      body.className = 'message-body'
      body.removeAttribute('aria-live')
    }
    if (side === 'computer') {
      updateActivity(row, actions)
      updateProgress(row, progress, false)
    }
    renderRichText(body, text || '', { onPreview })
    if (Array.isArray(images)) {
      for (const image of images) if (image) body.append(messageImage(image))
    }
    const label = document.createElement('small')
    label.textContent = state || ''
    label.hidden = !state
    item.append(label)
    if (id != null) states.set(id, label)
    return item
  }

  function prependMessages(messages) {
    if (!isDevice() || !messages.length) return
    const list = el('messages')
    const initial = !list.firstElementChild
    const before = timeline.scrollHeight
    const top = timeline.scrollTop
    el('empty').hidden = true
    list.prepend(...messages.map(message => messageItem(message)))
    timeline.scrollTop = initial ? timeline.scrollHeight : top + timeline.scrollHeight - before
  }

  function addMessage(message) {
    if (message.side === 'computer' && liveRow) {
      const follow = atBottom()
      messageItem(message, liveRow)
      liveRow = null
      if (follow) timeline.scrollTop = timeline.scrollHeight
      return
    }
    const atEnd = timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop < 40
    const item = messageItem(message)
    el('empty').hidden = true
    if (liveRow) messages.insertBefore(item, liveRow.item)
    else messages.append(item)
    if (message.side === 'me' || atEnd) {
      const tall = item.offsetHeight > timeline.clientHeight
      timeline.scrollTop = tall ? timeline.scrollHeight - item.offsetHeight - 18 : timeline.scrollHeight
    }
  }

  function updateMessage(id, state) {
    const label = states.get(id)
    if (!label) return false
    label.textContent = state || ''
    label.hidden = !state
  }

  function isDevice() {
    return view.device === true && view.paired && view.phase !== 'pairing'
  }

  function clearNavigation() {
    clearAttachment()
    clearTimeout(searchTimer)
    if (drawer.open) drawer.close()
    drafts.clear()
    catalog = { threads: [], projects: [] }
    selection = { thread: null }
    listDirty = false
    offerList = true
    rows = []
    editingSearch = false
    search.value = ''
    filter.replaceChildren()
    project.replaceChildren()
    el('thread-groups').replaceChildren()
    el('history').hidden = true
    el('open-threads').setAttribute('aria-label', '切换项目和对话')
    for (const id of ['current-title', 'current-project', 'history-status', 'catalog-status', 'create-note']) {
      el(id).textContent = ''
    }
    el('empty-title').textContent = '给 Codex 发消息'
    el('empty-detail').textContent = '消息会发到配对时选定的对话。'
  }

  function offlineReason() {
    if (view.phase === 'connecting') return '正在连接电脑，连接成功后即可操作。'
    return view.phase === 'online' ? '' : '电脑未连接。请在对话页面重新连接后再操作。'
  }

  function navigationReason() {
    const offline = offlineReason()
    if (offline) return offline
    if (view.navigating) return '正在打开对话，请等加载完成后再新建或切换。'
    if (view.working && !view.perThread) return review && !review.sent
      ? '任务正在等待审批。请返回对话处理审批，等任务结束后再新建或切换。'
      : '电脑正在处理消息，请等本轮结束后再新建或切换。'
    return ''
  }

  function chosenProject() {
    return catalog.projects.find(item => String(item.id) === project.value)
  }

  function projectHint() {
    if (catalog.loading !== false || catalog.error || catalog.query || catalog.more ||
        catalog.projects.length || catalog.threads.length) return ''
    return '发起任务需要一个项目。请先在电脑的 Codex 中打开项目并新建对话，再回到对话列表点「搜索」刷新。'
  }

  function refreshNavigation() {
    const blocked = navigationReason()
    const offline = offlineReason()
    const pick = chosenProject()
    const createReason = blocked || (pick ? '' : catalog.projects.length ? '请先选择一个已有项目。'
      : catalog.loading ? '正在读取项目，请稍候。' : projectHint() || '还没有可选项目。请返回列表，清除搜索或加载更多对话。')
    reason('new-thread', blocked)
    reason('drawer-new', blocked)
    reason('create', createReason)
    reason('submit-search', offline)
    reason('more-threads', offline || (catalog.loading ? '正在读取对话，请等待本页加载完成。' : ''))
    reason('more-history', offline || (selection.loading || view.navigating ? '正在读取历史消息，请等本页加载完成。' : ''))
    el('create-note').textContent = createReason || '新对话将使用所选项目的工作区。'
    el('navigation-note').textContent = blocked
    el('navigation-note').hidden = !blocked
    if (!drawer.open || listDirty) return
    for (const { button, info, item, date, timestamp } of rows) {
      date.textContent = view.activity?.get(item.id) || timestamp
      button.setAttribute('aria-disabled', String(Boolean(blocked)))
      button.setAttribute('aria-current', item.id === selection.thread?.id ? 'page' : 'false')
      info.textContent = blocked
    }
  }

  function refreshThread() {
    const { thread, more, loading, error } = selection
    const before = el('history').offsetHeight
    const top = timeline.scrollTop
    el('current-project').textContent = thread?.project || '项目与对话'
    el('current-title').textContent = thread?.title || (thread ? '未命名对话' : loading ? '正在打开对话…' : '选择对话')
    el('open-threads').setAttribute('aria-label', '切换项目和对话，' +
      el('current-project').textContent + '，' + el('current-title').textContent)
    el('history').hidden = !more && !error && !loading
    el('history-action').hidden = !more
    el('history-status').hidden = !loading && !error
    el('history-status').textContent = error || (loading ? '正在读取历史消息…' : '')
    if (top > 0) timeline.scrollTop = top + el('history').offsetHeight - before
    el('empty').hidden = Boolean(el('messages').firstElementChild || loading || error)
    el('empty-title').textContent = thread ? '给 Codex 发消息' : '选择一个对话'
    el('empty-detail').textContent = thread
      ? '消息会发到上方选定的项目和对话。'
      : projectHint() || '点上方的「选择对话」查看项目，或在已有项目中新建对话。'
  }

  function setThread(next) {
    if (!isDevice()) return
    const oldId = selection.thread?.id
    if (oldId !== next.thread?.id) {
      live(null)
      clearAttachment()
      closePreview()
      if (oldId != null && draft.value) drafts.set(oldId, draft.value)
      draft.value = drafts.get(next.thread?.id) || ''
      drafts.delete(next.thread?.id)
    }
    selection = next
    if (selection.thread) offerList = false
    refreshThread()
    refreshNavigation()
    refresh()
  }

  function fillProjects(select, prompt) {
    const previous = select.value
    const option = (value, name) => {
      const node = document.createElement('option')
      node.value = value
      node.textContent = name
      return node
    }
    select.replaceChildren(option('', prompt), ...catalog.projects.map(p => option(p.id, p.name)))
    if (catalog.projects.some(p => String(p.id) === previous)) select.value = previous
  }

  function threadRow(item) {
    const row = document.createElement('div')
    const button = document.createElement('button')
    const name = document.createElement('span')
    const info = document.createElement('span')
    row.className = 'thread-row'
    button.className = 'thread-choice'
    button.type = 'button'
    name.textContent = item.title || '未命名对话'
    button.append(name)
    const date = document.createElement('small')
    if (Number.isFinite(item.updatedAt) && item.updatedAt > 0) {
      const time = new Date(item.updatedAt * 1000)
      const today = new Date()
      date.textContent = time.toDateString() === today.toDateString()
        ? time.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
        : time.toLocaleDateString('zh-CN', { year: time.getFullYear() === today.getFullYear() ? undefined : 'numeric', month: 'numeric', day: 'numeric' })
    }
    button.append(date)
    button.onclick = () => {
      if (!isDevice() || navigationReason()) return
      if (handlers.onSelect(item.id) === true) {
        if (item.id !== selection.thread?.id) clearAttachment()
        drawer.close()
      }
    }
    info.id = 'thread-reason-' + rows.length
    info.setAttribute('role', 'tooltip')
    button.setAttribute('aria-describedby', info.id)
    rows.push({ button, info, item, date, timestamp: date.textContent })
    row.append(button, info)
    return row
  }

  function renderList() {
    rows = []
    const groups = new Map()
    for (const item of catalog.threads) {
      if (filter.value && String(item.projectId) !== filter.value) continue
      if (!groups.has(item.projectId)) groups.set(item.projectId, [])
      groups.get(item.projectId).push(item)
    }
    const list = el('thread-groups')
    list.replaceChildren()
    for (const [id, threads] of groups) {
      const section = document.createElement('section')
      const heading = document.createElement('h3')
      heading.textContent = threads[0].project || catalog.projects.find(p => p.id === id)?.name || '未归入项目'
      section.append(heading, ...threads.map(threadRow))
      list.append(section)
    }
    const empty = catalog.more ? '当前列表中没有这个项目的对话，请继续加载。'
      : catalog.query || filter.value ? '没有匹配的对话，请更换关键词或项目。'
      : projectHint() || '还没有对话，可以选择已有项目新建。'
    const status = catalog.error || (catalog.loading ? '正在加载对话…' : rows.length ? '' : empty)
    el('catalog-status').hidden = !status
    el('catalog-status').textContent = status
    el('catalog-action').hidden = !catalog.more
    refreshNavigation()
  }

  function setCatalog(next) {
    if (!isDevice()) return
    const query = next.query || ''
    if (query !== catalog.query) el('results').scrollTop = 0
    catalog = { ...next, threads: next.threads || [], projects: next.projects || [], query }
    if (!editingSearch || search.value.trim() === query) {
      search.value = query
      editingSearch = false
    }
    // A catalog refresh must not rebuild off-screen thread rows while
    // history or a streaming reply is arriving.
    listDirty = true
    if (drawer.open) paintCatalog()
    if (!selection.thread) refreshThread()
    offerInitialList()
  }

  function paintCatalog() {
    listDirty = false
    fillProjects(filter, '全部项目')
    fillProjects(project, '请选择项目')
    renderList()
  }

  function offerInitialList() {
    if (!offerList || !isDevice() || navigationReason() || selection.thread || selection.loading ||
        catalog.loading !== false || catalog.error || suspended || review || approval.open ||
        confirm.open || drawer.open) return
    openDrawer(false)
  }

  function openDrawer(create) {
    if (!isDevice() || (create && navigationReason())) return
    offerList = false
    if (listDirty) paintCatalog()
    el('browse').hidden = create
    el('create-panel').hidden = !create
    el('drawer-title').textContent = create ? '新建对话' : '项目与对话'
    if (create) {
      const preferred = filter.value || String(selection.thread?.projectId ?? '')
      project.value = catalog.projects.some(p => String(p.id) === preferred) ? preferred : ''
    }
    if (!drawer.open) drawer.showModal()
    else el('drawer-title').focus()
    refreshNavigation()
  }

  function runSearch() {
    clearTimeout(searchTimer)
    if (isDevice() && !offlineReason()) handlers.onSearch(search.value.trim())
  }

  el('open-threads').onclick = () => openDrawer(false)
  el('new-thread').onclick = el('drawer-new').onclick = () => openDrawer(true)
  el('back-to-list').onclick = () => openDrawer(false)
  el('close-drawer').onclick = () => drawer.close()
  el('create').onclick = () => {
    const selected = chosenProject()
    if (!isDevice() || !selected || navigationReason()) return
    if (handlers.onCreate(selected.id) === true) {
      clearAttachment()
      drawer.close()
    }
  }
  project.onchange = refreshNavigation
  filter.onchange = () => {
    el('results').scrollTop = 0
    renderList()
  }
  el('search-form').onsubmit = event => {
    event.preventDefault()
    runSearch()
  }
  search.oninput = event => {
    editingSearch = true
    clearTimeout(searchTimer)
    if (!event.isComposing) searchTimer = setTimeout(runSearch, 300)
  }
  el('more-threads').onclick = () => {
    if (isDevice() && catalog.more && !catalog.loading && !offlineReason()) handlers.onMoreThreads()
  }
  el('more-history').onclick = () => {
    if (isDevice() && selection.more && !selection.loading && !view.navigating && !offlineReason()) handlers.onMoreHistory()
  }

  function toast(text) {
    clearTimeout(toastTimer)
    const notice = el('toast')
    const parent = drawer.open ? drawer : document.body
    if (notice.parentElement !== parent) parent.append(notice)
    notice.textContent = text
    notice.hidden = false
    toastTimer = setTimeout(() => { notice.hidden = true }, 4500)
  }

  function showScanner(stream) {
    camera.srcObject = stream
    if (!scanner.open) scanner.showModal()
    return camera
  }

  function hideScanner() {
    if (scanner.open) scanner.close()
    if (camera.srcObject) {
      for (const track of camera.srcObject.getTracks()) track.stop()
      camera.srcObject = null
    }
  }

  function scanProblem(message) {
    el('problem').hidden = !message
    el('problem').textContent = message || ''
  }

  function reviewBlock() {
    if (view.phase === 'connecting') return '正在连接电脑，请等连接恢复后再审批。'
    if (view.phase !== 'online') return '当前离线，无法审批。请先恢复连接，再查看电脑发来的请求。'
    if (review.stale) return '正在重新核对审批请求，请等电脑重新发来请求。'
    if (review.sent) return '已提交选择，正在等待电脑回执，请勿重复提交。'
    return ''
  }

  function refreshReview() {
    const blocked = reviewBlock()
    reason('accept', blocked)
    reason('decline', blocked)
    el('approval-status').textContent = blocked
    el('approval-status').hidden = !blocked
    el('review-label').textContent = review.sent ? '查看审批回执状态'
      : review.kind === 'command' ? '查看命令审批请求' : '查看文件变更审批请求'
  }

  function showApproval(data) {
    if (suspended || !view.paired || view.phase === 'pairing') return
    if (review && review.id === data.id && !review.stale) return
    hideApproval()
    review = { id: data.id, kind: data.kind, sent: false, stale: view.phase !== 'online' }
    const command = data.kind === 'command'
    el('approval-title').textContent = command ? '允许执行命令？' : '允许变更文件？'
    el('approval-hint').textContent = command
      ? '命令将在已配对的电脑上运行。请核对目录和完整命令。'
      : '此操作会修改电脑上的文件。请核对文件路径和变更内容。'
    const fields = el('approval-fields')
    function field(name, values) {
      const label = document.createElement('dt')
      label.textContent = name
      fields.append(label)
      for (const value of values) {
        const entry = document.createElement('dd')
        entry.textContent = value
        fields.append(entry)
      }
    }
    if (data.cwd) field('工作目录', [data.cwd])
    if (command || data.command) field('命令', [data.command || '电脑未提供命令文本，请先在电脑上核实。'])
    if (data.files?.length) field('涉及文件', data.files)
    if (!command || data.changes) field('变更内容', [data.changes || '电脑未提供变更详情，请先在电脑上核实。'])
    if (data.reason) field('请求原因', [data.reason])
    el('deadline').textContent = Number.isFinite(data.expiresAt)
      ? '请在 ' + new Date(data.expiresAt).toLocaleString('zh-CN', { hour12: false }) + ' 前处理' : ''
    el('review-scroll').scrollTop = 0
    el('review').hidden = false
    closePreview()
    refreshReview()
    refresh()
    if (drawer.open) drawer.close()
    if (!confirm.open) approval.showModal()
  }

  function hideApproval() {
    if (!review) return
    review = null
    refresh()
    if (approval.open) approval.close()
    el('review').hidden = true
    el('approval-fields').replaceChildren()
    for (const id of ['approval-title', 'approval-hint', 'deadline', 'approval-status', 'review-label']) {
      el(id).textContent = ''
    }
  }

  function decide(value) {
    if (!review || !approval.open || !view.paired || reviewBlock()) return
    review.sent = true
    refreshReview()
    handlers.onDecision(review.id, value)
  }

  el('review').onclick = () => { if (review && !approval.open) approval.showModal() }
  el('later').onclick = () => approval.close()
  el('decline').onclick = () => decide('decline')
  el('accept').onclick = () => decide('accept')
  globalThis.addEventListener?.('pagehide', () => {
    suspended = true
    clearTimeout(searchTimer)
    closePreview()
    if (drawer.open) drawer.close()
    hideApproval()
  })
  globalThis.addEventListener?.('pageshow', () => { suspended = false })

  if (!desktop) {
    el('scan').onclick = () => {
      scanProblem('')
      return handlers.onScan()
    }
    el('album').onclick = () => imageInput.click()
    imageInput.onchange = () => {
      const file = imageInput.files?.[0]
      imageInput.value = ''
      if (!file || view.paired || view.phase === 'pairing') return
      scanProblem('')
      return handlers.onImage(file)
    }
  }
  el('cancel-pairing').onclick = () => handlers.onDisconnect()
  el('unbind').onclick = () => confirm.showModal()
  el('keep').onclick = () => confirm.close()
  el('disconnect').onclick = () => {
    confirm.close()
    handlers.onDisconnect()
  }
  el('retry').onclick = () => handlers.onRetry()
  el('attach').onclick = () => {
    const blocked = composerBlock() || attachBlock()
    if (blocked) return toast(blocked)
    pickerThread = selection.thread.id
    fileInput.click()
  }
  fileInput.onchange = () => {
    const file = fileInput.files?.[0]
    fileInput.value = ''
    const thread = pickerThread
    pickerThread = undefined
    if (!file) return
    if (!thread || thread !== selection.thread?.id) return toast('对话已切换，请在当前对话重新添加图片。')
    return attachImage(file)
  }
  draft.onpaste = event => {
    const clipboard = event.clipboardData
    const files = Array.from(clipboard?.files || []).filter(file => file.type.startsWith('image/'))
    if (!files.length) {
      for (const item of clipboard?.items || []) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile()
          if (file) files.push(file)
        }
      }
    }
    if (!files.length) return
    event.preventDefault()
    if (files.length > 1) return toast('每次可发送一张图片，请只粘贴一张截图。')
    return attachImage(files[0])
  }
  el('preview-attachment').onclick = () => {
    if (attachment?.src) onPreview({ src: attachment.src, alt: '待发送图片' })
  }
  el('remove-attachment').onclick = () => {
    clearAttachment()
    draft.focus({ preventScroll: true })
  }
  draft.oninput = refresh
  el('composer').onsubmit = event => {
    event.preventDefault()
    const text = draft.value
    if (composerBlock() || sendBlock()) return
    if (handlers.onSend(text, attachment?.src) === true) {
      clearAttachment()
      draft.value = ''
      draft.focus({ preventScroll: true })
    }
    refresh()
  }
  refresh()
  return {
    render, addMessage, updateMessage, clearMessages, prependMessages, live, setCatalog, setThread,
    toast, showScanner, hideScanner, scanProblem, showApproval, hideApproval,
  }
}
