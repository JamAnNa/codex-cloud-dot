const stages = {
  connecting: ['正在连接', '正在准备二维码…', '请保持电脑联网，并让 Codex 继续运行。'],
  offering: ['等待扫码', '扫码连接这台电脑', '用自己的手机打开中转站点，点「扫描二维码」。请在 3 分钟内完成核对，不要分享二维码。'],
  confirm: ['等待确认', '核对六位码', '请与手机上的数字逐位核对。数字不同或配对并非由你发起，请拒绝。'],
  paired: ['已配对', '设备已配对', '请保持电脑唤醒、联网，并保持 Codex 运行。'],
  closed: ['未配对', '本次配对已结束', '点击「重新生成」，再用手机扫描新的二维码。'],
  interrupted: ['连接中断', '暂时无法确认配对状态', '请保持 Codex 运行。连接恢复后会自动更新状态，不会重复提交操作。'],
}
const pendingLabels = {
  refresh: '正在生成二维码',
  approve: '正在批准配对',
  reject: '正在拒绝配对',
  revoke: '正在解除配对',
}

function expired(state) {
  return Number.isFinite(state.expiresAt) && state.expiresAt <= Date.now()
}

function snapshot(next, action) {
  if (!next || !Object.hasOwn(stages, next.phase) ||
      (next.phase === 'offering' && !/^data:image\/gif;base64,[a-zA-Z0-9+/]+=*$/.test(next.qr)) ||
      (next.phase === 'confirm' && !/^\d{6}$/.test(next.code))) {
    return { phase: 'interrupted' }
  }
  if (next.phase === 'paired') return next
  if (expired(next)) return { phase: 'closed', prompt: '二维码已过期', error: next.error }
  if (next.phase !== 'closed') return next
  const prompt = { reject: '已拒绝本次配对', revoke: '已解除配对', approve: '配对未完成' }
  return { phase: 'closed', prompt: next.error ? '暂时无法确认配对状态' : prompt[action], error: next.error }
}

export function mountPairing({ control, initial }) {
  const el = id => document.getElementById(id)
  const dialog = el('revoke-dialog')
  const events = new AbortController()
  const buttons = ['approve', 'reject', 'refresh', 'unbind']
  const loadOnMount = !initial
  let state = snapshot(initial)
  let poll, clock, reading, pending
  let visibility = 0

  function listen(target, event, handler) {
    target.addEventListener(event, handler, { signal: events.signal })
  }
  function text(id, value) {
    if (el(id).textContent !== value) el(id).textContent = value
  }
  function visible() {
    return !events.signal.aborted && !document.hidden
  }
  function clearInvitation() {
    el('qr').removeAttribute('src')
    text('code', '')
    text('clock', '')
  }
  function tick() {
    clearTimeout(clock)
    if (!visible()) return
    const remaining = state.expiresAt - Date.now()
    if (remaining <= 0) return update(state)
    const seconds = Math.ceil(remaining / 1000)
    text('clock', '剩余 ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'))
    clock = setTimeout(tick, remaining - (seconds - 1) * 1000)
  }
  function showPending() {
    text('status', pending ? pendingLabels[pending] : el('status').dataset.label)
    text('pending', pending ? pendingLabels[pending] + '，请等待本次操作完成后再试。' : '')
    for (const id of buttons) {
      if (pending) {
        el(id).setAttribute('aria-disabled', 'true')
        el(id).setAttribute('aria-describedby', 'pending')
      } else {
        el(id).removeAttribute('aria-disabled')
        el(id).removeAttribute('aria-describedby')
      }
    }
  }
  function render() {
    clearTimeout(clock)
    if (!visible()) return
    const { phase, online, pairedElsewhere, qr, code, error } = state
    const paired = phase === 'paired'
    const confirming = phase === 'confirm'
    const offering = phase === 'offering'
    const closed = phase === 'closed'
    let [status, prompt, detail] = stages[phase]
    if (closed && error) {
      status = '暂不可用'
      detail = ''
    } else if (paired) {
      if (pairedElsewhere) {
        status = '其他窗口已连接'
        detail = '手机正连接到另一个 Codex 进程。若更新后通知仍不可用，请等任务完成，完全退出 Codex 再打开，无需解除配对。'
      } else if (online) {
        status = '手机在线'
      } else {
        status = '手机离线'
        detail = '请检查两端网络。用原来的手机浏览器打开 Cloud DOT 后会自动重连。'
      }
    }
    document.body.dataset.phase = phase
    document.body.dataset.online = String(paired && Boolean(online) && !pairedElsewhere)
    el('status').dataset.label = status
    text('prompt', state.prompt || prompt)
    el('detail').hidden = !detail
    text('detail', detail)
    text('feedback', error || '')
    el('feedback').hidden = !error
    el('qr').hidden = !offering
    if (offering) {
      if (el('qr').getAttribute('src') !== qr) el('qr').setAttribute('src', qr)
    } else el('qr').removeAttribute('src')
    el('code').hidden = !confirming
    text('code', confirming ? code : '')
    el('devices').toggleAttribute('hidden', offering || confirming)
    el('clock').hidden = !(offering || confirming) || !Number.isFinite(state.expiresAt)
    el('actions').hidden = !confirming && !paired && !closed
    el('approve').hidden = el('reject').hidden = !confirming
    el('unbind').hidden = !paired
    el('refresh').hidden = !closed
    if (!paired && dialog.open) dialog.close()
    showPending()
    if (!el('clock').hidden) tick()
  }

  function update(next, action) {
    if (events.signal.aborted) return
    if (!action && next?.phase === 'closed' && !next.error && expired(state)) next = state
    state = snapshot(next, action)
    render()
  }

  async function readStatus() {
    try {
      update(await control('status'))
    } catch {
      update(null)
    }
  }
  function pollStatus() {
    if (!visible() || pending || reading || state.phase === 'closed') return
    reading = readStatus().finally(() => { reading = null })
  }

  // Wait for any outstanding read, then apply the choice only to the exact
  // invitation that was visible at the click. A failed write is never retried.
  async function choose(action) {
    const decision = action === 'approve' || action === 'reject'
    const required = decision ? 'confirm' : action === 'revoke' ? 'paired' : 'closed'
    if (!visible() || pending || state.phase !== required) return
    const { code, expiresAt } = state
    const atClick = visibility
    pending = action
    showPending()
    try {
      if (reading) await reading
      if (!visible() || visibility !== atClick || state.phase !== required) return
      if (decision) {
        if (expired(state)) return update(state)
        if (state.code !== code || state.expiresAt !== expiresAt) return
      }
      update(await control(action, decision ? code : undefined), action)
    } catch {
      update(action === 'refresh'
        ? { phase: 'closed', error: '未能生成二维码。请检查 Codex 连接后重试，或重新打开「配对」。' }
        : null)
    } finally {
      pending = null
      if (visible()) showPending()
    }
  }

  function onVisibility() {
    visibility++
    clearInterval(poll)
    clearTimeout(clock)
    if (!visible()) {
      if (dialog.open) dialog.close()
      clearInvitation()
      return
    }
    if (expired(state)) update(state)
    else render()
    poll = setInterval(pollStatus, 1500)
    if (visibility > 1 || loadOnMount) pollStatus()
  }
  function cleanup() {
    if (events.signal.aborted) return
    events.abort()
    onVisibility()
    state = null
  }
  for (const action of ['approve', 'reject', 'refresh']) {
    listen(el(action), 'click', () => choose(action))
  }
  listen(el('unbind'), 'click', () => {
    if (visible() && !pending && state.phase === 'paired' && !dialog.open) dialog.showModal()
  })
  listen(el('keep'), 'click', () => dialog.close())
  listen(el('revoke'), 'click', () => {
    if (!dialog.open) return
    dialog.close()
    choose('revoke')
  })
  listen(document, 'visibilitychange', onVisibility)
  listen(window, 'pagehide', cleanup)
  onVisibility()
  return cleanup
}
