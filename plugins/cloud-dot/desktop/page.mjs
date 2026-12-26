let grant = new URLSearchParams(location.hash.slice(1)).get('grant')
history.replaceState(null, '', location.pathname)

const el = id => document.getElementById(id)
const dialog = el('revoke-dialog')
const restart = '请回到电脑上的 Codex，发送「开启 Cloud DOT 配对」，再打开新返回的本地链接。'
const stages = {
  connecting: ['正在连接', '将手机与这台电脑配对', '请保持电脑联网，并让 Codex 继续运行。'],
  offering: ['等待扫码', '将手机与这台电脑配对', '用手机扫码，或点击下方「复制手机邀请链接」。浏览器地址栏里的本机地址只供电脑使用。'],
  confirm: ['等待确认', '确认设备授权', '请核对两端数字并阅读授权范围。批准后，手机将能访问当前 Codex 用户的全部对话。'],
  paired: ['已配对', '设备已配对', '手机首次打开时会进入发起配对的对话，也可以切换项目和对话。请保持电脑唤醒、联网，并让 Codex 继续运行。'],
  pending: ['正在提交', '设备配对', '正在等待本机 Codex 确认本次操作。'],
  interrupted: ['连接中断', '暂时无法连接本机', '请保持 Codex 运行。页面会自动重试，连接恢复前无法确认上次操作的结果。'],
  closed: ['已关闭', '本次配对已结束', '此页面不再接收配对请求。'],
}

let state = {}
let expiresAt
let request
let poll
let feedbackTimer

function text(id, value) {
  if (el(id).textContent !== value) el(id).textContent = value
}

function feedback(message) {
  clearTimeout(feedbackTimer)
  text('feedback', message)
  el('feedback').hidden = !message
  if (message) feedbackTimer = setTimeout(() => feedback(''), 5000)
}

function render(next) {
  const { phase, online, code, qr } = next
  const [status, title, intro] = stages[phase]
  const paired = phase === 'paired'
  const offering = phase === 'offering'
  const confirming = phase === 'confirm'
  if (state.phase !== phase || state.link !== next.link) feedback('')
  state = next
  document.body.dataset.phase = phase
  document.body.dataset.online = String(paired && Boolean(online))
  text('status', paired ? (next.pairedElsewhere ? '已在其他窗口连接' : online ? '手机在线' : '手机离线') : status)
  text('title', title)
  text('intro', intro)
  el('steps').hidden = !offering && !confirming && phase !== 'connecting'
  el('progress').hidden = phase !== 'connecting' && phase !== 'pending'
  text('progress', phase === 'pending' ? '正在提交操作…' : '正在准备配对…')
  el('offering').hidden = !offering
  if (offering) {
    if (el('qr').getAttribute('src') !== qr) el('qr').setAttribute('src', qr)
  } else {
    el('qr').removeAttribute('src')
  }
  el('confirm').hidden = !confirming
  text('code', confirming ? code : '')
  el('paired').hidden = !paired
  if (!paired && dialog.open) dialog.close()
  text('presence', next.pairedElsewhere ? '这台电脑的其他 Codex 窗口正在维护连接。你仍可在这里解除设备配对。' :
    online ? '手机在线，可以查看对话和发送任务。' : '手机离线。请检查手机网络，用原浏览器打开手机网页后会自动重连。')
  el('cancel').hidden = !['connecting', 'offering', 'confirm'].includes(phase)
  el('end').hidden = phase !== 'closed' && phase !== 'interrupted'
  text('end-title', next.reason || '正在重新连接')
  text('end-detail', next.detail || '若手机已解除配对或本机服务已关闭，' + restart)
  const showClock = (offering || confirming) && Number.isFinite(next.expiresAt)
  el('clock').hidden = !showClock
  const remaining = showClock ? Math.ceil((next.expiresAt - Date.now()) / 1000) : 0
  text('clock', showClock ? '配对邀请还剩 ' + Math.floor(remaining / 60) + ' 分 ' + remaining % 60 + ' 秒' : '')
}

function finish(reason, detail = restart) {
  clearInterval(poll)
  request?.controller.abort()
  request = null
  grant = null
  render({ phase: 'closed', reason, detail })
}

function expired(snapshot) {
  return Number.isFinite(snapshot.expiresAt) && snapshot.expiresAt <= Date.now()
}

async function control(action) {
  if (!grant) return
  // An explicit choice supersedes a pending poll. Never replay a user action.
  if (request) {
    if (action === 'status' || request.action !== 'status') return
    request.controller.abort()
  }
  const payload = { action }
  const previousPhase = state.phase
  if (action === 'approve' || action === 'reject') {
    if (state.phase !== 'confirm') return
    if (expired(state)) return finish('配对已过期')
    payload.code = state.code
  }
  const controller = new AbortController()
  request = { controller, action }
  const timeout = setTimeout(() => controller.abort(), 8000)
  if (action !== 'status') render({ phase: 'pending' })
  try {
    const response = await fetch('/control', {
      method: 'POST', mode: 'same-origin', credentials: 'omit',
      cache: 'no-store', redirect: 'error', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + grant },
      body: JSON.stringify(payload),
    })
    if (request?.controller !== controller) return
    if ([401, 403, 410].includes(response.status)) return finish('本地授权已失效')
    if (!response.ok) throw new Error('Unavailable')
    const next = await response.json()
    if (request?.controller !== controller) return
    if (next.phase === 'closed') {
      const reason = {
        revoke: previousPhase === 'paired' ? '已解除配对' : '已取消配对',
        reject: '已拒绝配对',
        approve: '配对未完成',
      }
      return finish(reason[action] || (expired(next) ? '配对已过期' : '配对已结束'))
    }
    if (expired(next)) return finish('配对已过期')
    if (!['connecting', 'offering', 'confirm', 'paired'].includes(next.phase) ||
        (next.phase === 'offering' && (!next.qr?.startsWith('data:image/gif') || !next.link)) ||
        (next.phase === 'confirm' && !/^\d{6}$/.test(next.code))) throw new Error('Invalid status')
    expiresAt = next.expiresAt
    render(next)
    if (action === 'reject') feedback('已拒绝本次请求。')
  } catch {
    if (request?.controller === controller) {
      if (expired({ expiresAt })) return finish('配对已过期')
      render({ phase: 'interrupted' })
    }
  } finally {
    clearTimeout(timeout)
    if (request?.controller === controller) request = null
  }
}

el('copy').onclick = async () => {
  if (state.phase !== 'offering') return
  if (expired(state)) return finish('配对已过期')
  const link = state.link
  try {
    await navigator.clipboard.writeText(link)
    if (state.link === link) feedback('已复制手机邀请链接，请在自己的手机上打开。')
  } catch {
    if (state.link === link) feedback('浏览器不允许复制。请用手机系统相机直接扫描二维码。')
  }
}
el('approve').onclick = () => control('approve')
el('reject').onclick = () => control('reject')
el('cancel').onclick = () => {
  if (['connecting', 'offering', 'confirm'].includes(state.phase)) control('revoke')
}
el('unbind').onclick = () => dialog.showModal()
el('keep').onclick = () => dialog.close()
el('revoke').onclick = () => {
  if (dialog.open && state.phase === 'paired') control('revoke')
}

if (!grant) {
  finish('此页面缺少本地授权', '请从 Codex 重新打开原始本地链接。若已失效，' + restart)
} else {
  poll = setInterval(() => control('status'), 1500)
  control('status')
}
