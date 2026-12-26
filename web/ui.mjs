const phases = {
  unpaired: '未配对', pairing: '等待确认', connecting: '连接中',
  online: '已连接', offline: '已离线', error: '连接异常',
}

export function mount(handlers) {
  const el = id => document.getElementById(id)
  const draft = el('draft')
  const link = el('link')
  const scanner = el('scanner')
  const camera = el('camera')
  const confirm = el('confirm')
  const approval = el('approval')
  const timeline = el('timeline')
  const states = new Map()
  let view = { phase: 'unpaired', paired: false, canSend: false }
  let toastTimer
  let review
  let suspended = false

  function reason(id, text) {
    el(id).setAttribute('aria-disabled', String(Boolean(text)))
    el(id + '-reason').textContent = text
  }

  function refresh() {
    reason('pair', link.value.trim() ? '' : '请先输入电脑上生成的配对链接。')
    let blocked = ''
    if (!view.canSend) {
      blocked = view.phase === 'connecting' ? '正在连接电脑，请等连接成功后再发送。'
        : view.phase === 'online' ? (view.detail || '请等当前消息处理完成后再发送。')
        : '电脑未连接。请保持电脑在线并打开 Codex，然后点「重新连接」。'
    }
    reason('send', blocked || (draft.value.trim() ? '' : '请先输入消息。'))
  }

  function render(next) {
    const { phase, detail, paired, code } = next
    const pairing = phase === 'pairing'
    const inChat = Boolean(paired) && !pairing
    const retry = phase === 'offline' || phase === 'error'
    const status = phases[phase] || '未配对'
    document.body.dataset.phase = phase
    document.body.classList.toggle('in-chat', inChat)
    el('status').textContent = status
    el('welcome').hidden = inChat
    el('chat').hidden = !inChat
    el('unbind').hidden = !inChat
    el('start').hidden = pairing
    el('pairing').hidden = !pairing
    el('code').textContent = pairing ? (code || '') : ''
    el('code').hidden = !pairing || !code
    el('pairing-detail').textContent = pairing ? (detail || '') : ''
    el('problem').hidden = !detail || pairing || inChat
    el('problem').textContent = el('problem').hidden ? '' : detail
    el('retry').hidden = !retry
    el('connection').hidden = !inChat || (phase === 'online' && (!detail || next.canSend))
    el('chat-detail').textContent = !inChat ? '' : detail ||
      (retry ? '请检查网络，保持电脑唤醒并打开 Codex。' : '正在连接电脑…')
    if (!inChat && confirm.open) confirm.close()
    if (pairing || inChat) {
      el('manual').open = false
      link.value = ''
      hideScanner()
    }
    if (view.paired && !paired) clearMessages()
    view = { ...next }
    if (!inChat) hideApproval()
    if (review) {
      if (phase !== 'online') review.stale = true
      refreshReview()
    }
    refresh()
  }

  function clearMessages() {
    hideApproval()
    states.clear()
    el('messages').replaceChildren()
    el('empty').hidden = false
    draft.value = ''
    refresh()
  }

  function addMessage({ id, side, text, state }) {
    const atEnd = timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop < 40
    const item = document.createElement('li')
    const body = document.createElement('p')
    const label = document.createElement('small')
    item.className = side === 'me' || side === 'computer' ? side : 'system'
    body.dir = 'auto'
    body.textContent = text
    label.textContent = state || ''
    label.hidden = !state
    item.append(body, label)
    if (id != null) states.set(id, label)
    el('empty').hidden = true
    el('messages').append(item)
    if (side === 'me' || atEnd) {
      const tall = item.offsetHeight > timeline.clientHeight
      timeline.scrollTop = tall ? timeline.scrollHeight - item.offsetHeight - 18 : timeline.scrollHeight
    }
  }

  function updateMessage(id, state) {
    const label = states.get(id)
    if (!label) return
    label.textContent = state || ''
    label.hidden = !state
  }

  function toast(text) {
    clearTimeout(toastTimer)
    const notice = el('toast')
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

  function cancelScan() {
    hideScanner()
    handlers.onCancelScan()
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
    refreshReview()
    if (!confirm.open) approval.showModal()
  }

  function hideApproval() {
    if (!review) return
    review = null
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
    hideApproval()
  })
  globalThis.addEventListener?.('pageshow', () => { suspended = false })

  el('scan').onclick = () => handlers.onScan()
  el('copy-commands').onclick = async () => {
    try {
      await navigator.clipboard.writeText(el('commands').textContent)
      toast('已复制两条安装命令。')
    } catch {
      toast('浏览器无法写入剪贴板，请手动选中上方两条命令并复制。')
    }
  }
  el('cancel-scan').onclick = cancelScan
  scanner.oncancel = cancelScan
  el('cancel-pairing').onclick = () => handlers.onDisconnect()
  el('unbind').onclick = () => confirm.showModal()
  el('keep').onclick = () => confirm.close()
  el('disconnect').onclick = () => {
    confirm.close()
    handlers.onDisconnect()
  }
  el('retry').onclick = () => handlers.onRetry()
  link.oninput = refresh
  draft.oninput = refresh
  el('link-form').onsubmit = event => {
    event.preventDefault()
    const value = link.value.trim()
    if (!value || view.paired || view.phase === 'pairing') return
    link.value = ''
    refresh()
    handlers.onLink(value)
  }
  el('composer').onsubmit = event => {
    event.preventDefault()
    const text = draft.value
    if (!view.paired || !view.canSend || !text.trim()) return
    if (handlers.onSend(text) === true) {
      draft.value = ''
      draft.focus({ preventScroll: true })
    }
    refresh()
  }
  refresh()
  return { render, addMessage, updateMessage, clearMessages, toast, showScanner, hideScanner, showApproval, hideApproval }
}
