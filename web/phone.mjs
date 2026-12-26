import { connect, credentials, parseInvite, secret } from './link.mjs';

const failures = {
  thread_in_use:'当前对话由其他 Codex 进程占用，消息未投递。请等电脑端结束本轮并释放对话后再试。',
  thread_busy:'对话正在执行任务，本条未投递。请等任务结束后再发送。',
  host_unavailable:'电脑上的共享服务不可用。请在电脑上检查 Cloud DOT 的连接状态。',
  resume_failed:'无法继续这条对话，消息未投递。请在电脑上确认原对话仍可用。',
  interrupted:'电脑端已中断本轮。',
  no_reply:'本轮没有可显示的最终文本，请查看电脑端。',
  turn_failed:'本轮未完成，请在电脑端查看原因。'
};
const uncertain = '未能确认结果，请先查看电脑端，避免重复发送。';

export function createPhone({ origin, ui, store, socket }) {
  let channel, client, challenge, pairing, saved, phase = 'unpaired', code;
  let generation = 0, timer, pending, busy = false, connected = false;
  let approval, approvalTimer;

  function clearApproval() {
    clearTimeout(approvalTimer);
    approval = null;
    ui.hideApproval();
  }

  function render(next, detail = '') {
    phase = next;
    ui.render({ phase, detail, code, paired: Boolean(saved), canSend: Boolean(saved) &&
      phase === 'online' && connected && !busy && !pending });
  }

  function lost() {
    clearApproval();
    if (pending) ui.updateMessage(pending, uncertain);
    busy = connected = false;
    code = client = challenge = null;
  }

  function reset(detail = '') {
    generation++;
    lost();
    pending = null;
    clearTimeout(timer);
    channel?.close();
    channel = pairing = saved = null;
    store.remove().catch(() => {});
    ui.clearMessages();
    render(detail ? 'error' : 'unpaired', detail);
  }

  function send(data) {
    if (!challenge || !client || !channel) return Promise.reject(Error('offline'));
    return channel.send({ ...data, challenge, client });
  }

  function attach() {
    if (!saved && !pairing) return;
    clearTimeout(timer);
    channel?.close();
    lost();
    const ticket = ++generation;
    const ttl = (saved || pairing).expiresAt - Date.now();
    const expired = () => reset('配对已过期。请在电脑的原对话中重新开启 Cloud DOT 配对。');
    if (ttl <= 0) return expired();
    timer = setTimeout(expired, ttl);
    render(pairing ? 'pairing' : 'connecting', '正在连接电脑…');
    channel = connect({ url: new URL('/ws', origin).href.replace(/^https:/, 'wss:'),
      role: 'phone', socket, identity: (saved || pairing).identity,
      onError(reason) {
        lost();
        const note = reason === 'occupied' ? '已有其他标签页连接，请关闭另一页。' : '网络断开，正在重新连接…';
        render(pairing ? 'pairing' : 'offline', note);
      },
      onPeer(present) {
        lost();
        if (pairing) render('pairing', present ? '正在核对配对信息…' : '未找到电脑，请检查配对码是否过期，或重新扫码。');
        else render(present ? 'connecting' : 'offline', present ?
          '正在验证连接…' : '电脑暂时离线。请保持 Codex 运行，若电脑已重启，请重新配对。');
      },
      async onData(data) {
        if (ticket !== generation) return;
        if (data.type === 'challenge' && typeof data.challenge === 'string') {
          client = crypto.randomUUID();
          challenge = data.challenge;
          if (pairing) await send({ type: 'pair', secret: pairing.next });
          else await send({ type: 'hello' });
          return;
        }
        if (!client || data.client !== client || data.challenge !== challenge) return;
        if (['rejected', 'revoked', 'expired'].includes(data.type)) return reset(
          data.type === 'rejected' ? '电脑已拒绝本次配对。' : '配对已结束，请在电脑上重新开启。');
        if (pairing) {
          if (data.type === 'confirm' && /^[0-9]{6}$/.test(data.code)) {
            code = data.code;
            render('pairing', '请在电脑端的配对页面核对以下数字。');
          } else if (data.type === 'approved' && code && code === data.code) {
            const identity = await credentials(pairing.next);
            if (ticket !== generation) return;
            saved = { identity, expiresAt: Date.now() + Math.min(43200000, data.ttl) };
            pairing = null;
            store.put(saved).catch(() => ui.toast('浏览器未保存配对，请保持此页面打开。'));
            attach();
          }
          return;
        }
        if (data.type === 'ready') {
          connected = true;
          if (pending && !data.busy) pending = null;
          if (pending) ui.updateMessage(pending, '已重连，等待本轮回复');
          busy = Boolean(data.busy) && !pending;
          render('online', busy ? '电脑正在处理上一条消息，请稍候。' : '');
          return;
        }
        if (!connected) return;
        if (data.type === 'approval') {
          if (data.expiresAt <= Date.now() || !['command', 'file'].includes(data.details?.kind)) return;
          if (approval?.id === data.id) return;
          clearApproval();
          approval = { ...data.details, id: data.id, expiresAt: data.expiresAt };
          ui.showApproval(approval);
          approvalTimer = setTimeout(() => {
            clearApproval();
            ui.toast('手机审批已过期，请在电脑上核对。');
          }, Math.min(180000, approval.expiresAt - Date.now()));
          return;
        }
        if (data.type === 'approval_end' && data.id === approval?.id) {
          clearApproval();
          ui.toast(data.submitted ? '电脑已收到选择。' : '审批已结束或过期。');
          return;
        }
        if (busy && !pending && (data.type === 'reply' || data.type === 'failed')) {
          busy = false;
          render('online');
          return;
        }
        if (!pending || data.id !== pending) return;
        if (data.type === 'status') {
          const status = {accepted:'电脑已接收', running:'Codex 正在回复', approval_required:'等待操作确认', desktop_only:'审批内容不完整、过长或涉及额外权限。请在电脑核对并处理。'};
          ui.updateMessage(pending, status[data.state] || '正在处理');
        } else if (data.type === 'reply' || data.type === 'failed') {
          if (data.type === 'reply') {
            ui.updateMessage(pending, '已送达');
            ui.addMessage({ side: 'computer', text: data.text });
          } else ui.updateMessage(pending, failures[data.reason] || uncertain);
          pending = null;
          render('online');
        }
      }
    });
  }

  async function pair(value) {
    if (saved || pairing) return;
    const ticket = ++generation;
    try {
      const identity = await credentials(parseInvite(value.trim(), origin));
      if (ticket !== generation) return;
      pairing = {identity, next: secret(), expiresAt: Date.now() + 180000};
      attach();
    } catch {
      if (ticket === generation) render('error', '链接无效，请扫描 Cloud DOT 的配对二维码。');
    }
  }

  function submit(text) {
    if (!text.trim() || phase !== 'online' || !connected || pending || busy) return false;
    if (text.length > 8000) { ui.toast('单条消息最多 8000 个字符，请分开发送。'); return false; }
    const id = crypto.randomUUID();
    pending = id;
    ui.addMessage({id, side:'me', text, state:'发送中'});
    render('online', '等待本轮回复…');
    send({type:'message', id, text}).catch(() => {
      if (pending !== id) return;
      pending = null;
      ui.updateMessage(id, uncertain);
      render('offline', '连接已断开，请重新连接。');
    });
    return true;
  }

  return {
    async init(value) {
      if (!globalThis.crypto?.subtle) return render('error', '请用支持加密的浏览器通过 HTTPS 打开此页。');
      const ticket = generation;
      const cached = await store.get().catch(() => null);
      if (ticket !== generation) return;
      if (cached && cached.expiresAt > Date.now() && cached.identity?.key) saved = cached;
      else if (cached) store.remove().catch(() => {});
      if (saved) {
        attach();
        if (value) ui.toast('已配对。连接其他电脑前，请先解除当前配对。');
      } else if (value) await pair(value);
      else render('unpaired');
    },
    pair, submit, retry: attach,
    async decide(id, choice) {
      if (!approval || approval.id !== id || approval.sent || !connected ||
          !['accept', 'decline'].includes(choice) || Date.now() >= approval.expiresAt) return;
      approval.sent = true;
      try { await send({ type: 'decision', id, choice }); }
      catch {
        clearApproval();
        ui.toast('未能确认投递，请重新连接查看审批状态。');
      }
    },
    async disconnect() {
      const ticket = generation;
      if (client && channel) await send({type: saved ? 'disconnect' : 'cancel'}).catch(() => {});
      if (ticket === generation) reset();
    },
    suspend() { generation++; clearTimeout(timer); channel?.close(); lost(); }
  };
}
