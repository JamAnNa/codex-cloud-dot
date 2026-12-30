import { connect, credentials, isImage, parseInvite, secret } from './link.mjs';

const failures = {
  thread_in_use:'其他 Codex 进程正在占用这条对话，消息未投递。可切换到其他对话，或等原进程释放后重试。',
  steer_failed:'未能追加到原任务，可能已结束。请查看最新对话后再发送。',
  thread_busy:'对话正在执行任务，本条未投递。请等任务结束后再发送。',
  host_unavailable:'电脑上的共享服务不可用。请在电脑上检查 Cloud DOT 的连接状态。',
  resume_failed:'无法继续这条对话，消息未投递。请在电脑上确认原对话仍可用。',
  interrupted:'电脑端已中断本轮。',
  no_reply:'本轮没有可显示的最终文本，请查看电脑端。',
  thread_unavailable:'这条对话已不可用，请打开对话列表重新选择。',
  history_failed:'暂时无法读取历史，请重新选择这条对话。',
  image_unavailable:'这张图片暂时不可用，请重新打开对话再试。',
  invalid_image:'截图未发送。请使用不超过 3 MB 的 PNG、JPEG 或 WebP 图片。',
  invalid_input:'未发送，请检查文字和图片后重试。',
  list_changed:'列表已更新，请刷新后继续。',
  project_unavailable:'这个项目已不可用，请刷新后重新选择。',
  create_failed:'未能新建对话，请确认电脑上的项目仍然可用。',
  account_changed:'电脑登录账号已改变，请切回配对时的账号或解除配对。',
  turn_failed:'本轮未完成，请在电脑端查看原因。'
};
const uncertain = '未能确认结果，请先查看电脑端，避免重复发送。';
export function createPhone({ origin, ui, store, socket, onPush, onUnpair, foreground, online = () => true, direct }) {
  let pushRequest, pushOffered = false, pushEnabled = false, canCheckPush = false;
  let pushCheck, connectorVersion, deferredOffer;

  function syncPush(offer, version) {
    connectorVersion = typeof version === 'string' && /^\d{1,6}\.\d{1,2}\.\d{1,8}$/.test(version) ? version : undefined;
    deferredOffer = offer?.pending && typeof offer.id === 'string' ? offer.id : null;
    pushOffered = isDevice() && typeof offer?.key === 'string' && !!offer.key;
    pushEnabled = pushOffered && offer.enabled === true;
    if (onPush && isDevice()) onPush(offer || {}, connectorVersion);
  }

  function finishCheck(ok) {
    if (!pushCheck) return;
    clearTimeout(pushCheck.timer);
    pushCheck.resolve(ok);
    pushCheck = null;
  }

  function checkPush() {
    if (!connected || !isDevice() || deferredOffer || pushRequest || pushCheck) return Promise.resolve(false);
    // An older connector only sends its capabilities on hello. Reconnect
    // without resetting the saved binding or replaying user input.
    if (!canCheckPush) {
      if (tasks.size || approval || switching) return Promise.resolve(false);
      attach();
      return Promise.resolve(true);
    }
    const id = crypto.randomUUID();
    return new Promise(resolve => {
      pushCheck = {id, resolve, timer:setTimeout(() => finishCheck(false), 8000)};
      send({type:'push_check',id}).catch(() => { if (pushCheck?.id === id) finishCheck(false); });
    });
  }
  function finishPush(ok) {
    if (!pushRequest) return;
    const request = pushRequest;
    pushRequest = null;
    clearTimeout(request.timer);
    if (ok) { pushEnabled = request.enabled; request.resolve(); }
    else request.reject(Error('subscription_update_failed'));
  }

  function setPush(subscription, key, refresh = false) {
    if (!connected || !isDevice() || !pushOffered || pushRequest) return Promise.reject(Error('unavailable'));
    const id = crypto.randomUUID();
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => finishPush(false), 15000);
      pushRequest = {id, timer, resolve, reject, enabled:subscription !== null};
      send({type:'push_set', id, subscription, key, refresh}).catch(() => {
        if (pushRequest?.id === id) finishPush(false);
      });
    });
  }

  // A foreground receipt suppresses a redundant system notification. It is
  // deliberately separate from the action that accepts or declines approval.
  function seen(id) {
    if ((deferredOffer || (pushEnabled && pushOffered)) && foreground?.()) send({type:'push_seen',id}).catch(() => {});
  }

  function openNotification() {
    if (!isDevice()) return;
    if (!connected) { if (phase !== 'connecting') attach(); return; }
    const waiting = [...tasks.values()].find(job => job.reviewing);
    if (waiting && !switching) request('select',{threadId:waiting.threadId});
  }

  let channel, client, challenge, pairing, saved, phase = 'unpaired', code;
  let generation = 0, timer, connected = false;
  let perThread = false, legacyBusy = false;
  let realtime = false, subscription, preview;
  function clearLive() {
    preview = null;
    ui.live?.(null);
  }

  function receiveLive(data) {
    if (!realtime || !subscription || data.subscription !== subscription ||
        !selected || data.threadId !== selected.id || !data.turnId) return;
    if (data.type === 'desktop_input') {
      if (data.message?.side === 'me') ui.addMessage(data.message);
      return;
    }
    if (data.type === 'desktop_end') {
      if (preview && preview.turnId !== data.turnId) return;
      if (data.message?.side === 'computer') ui.addMessage(data.message);
      else if (data.status === 'interrupted' || data.status === 'failed') {
        ui.addMessage({side:'system', text:data.status === 'interrupted' ? failures.interrupted : failures.turn_failed});
      }
      clearLive();
      render('online');
      return;
    }
    const first = preview?.turnId !== data.turnId;
    if (first) {
      clearLive();
      preview = { turnId:data.turnId, text:'', actions:[] };
    }
    if (typeof data.delta !== 'string' || !Number.isInteger(data.offset) ||
        data.offset < 0 || data.offset > preview.text.length) return;
    preview.text = preview.text.slice(0, data.offset) + data.delta;
    preview.stage = data.stage;
    if (Array.isArray(data.actions)) preview.actions = data.actions;
    if (Array.isArray(data.progress)) preview.progress = data.progress;
    ui.live?.(preview);
    if (first) render('online');
  }
  // Keep only routing and delivery state in memory. Never replay an uncertain request.
  const tasks = new Map(), notices = new Map();
  const taskKey = () => perThread ? selected?.id : '';
  const currentTask = () => tasks.get(taskKey());
  const canAppend = task => Boolean(perThread && task?.canSteer && !task.followId && !task.reviewing && !approval);
  let approval, approvalTimer;
  let imageSupport = false, fetching = null;
  const imageQueue = new Map();

  function cancelImages() {
    clearTimeout(fetching?.timer);
    fetching = null;
    for (const job of imageQueue.values()) job.reject(new Error('图片加载已取消，请在原对话中重试。'));
    imageQueue.clear();
  }

  function finishImage(data) {
    const job = fetching;
    if (!job || job.id !== data.id) return false;
    clearTimeout(job.timer);
    fetching = null;
    imageQueue.delete(job.imageId);
    if (data.type === 'image_result' && data.threadId === selected?.id &&
        job.threadId === data.threadId && job.imageId === data.imageId && isImage(data.image)) {
      job.resolve(data.image);
    } else job.reject(new Error(failures[data.reason] || failures.image_unavailable));
    pumpImages();
    return true;
  }

  function pumpImages() {
    if (fetching || !imageQueue.size) return;
    const job = imageQueue.values().next().value;
    fetching = job;
    const {id, threadId, imageId} = job;
    const failed = () => finishImage({ id, reason: 'image_unavailable' });
    job.timer = setTimeout(failed, 60000);
    send({type:'image_get', id, threadId, imageId}).catch(failed);
  }

  function loadImage(imageId) {
    if (!imageSupport || !connected || !selected || !imageId || lockNotice) {
      return Promise.reject(new Error('图片暂时无法读取，请检查电脑连接后重试。'));
    }
    const cached = imageQueue.get(imageId);
    if (cached) return cached.result;
    const job = {id: crypto.randomUUID(), imageId, threadId: selected.id};
    job.result = new Promise((resolve, reject) => { Object.assign(job,{resolve,reject}); });
    imageQueue.set(imageId, job);
    pumpImages();
    return job.result;
  }


  const scope = 'device-v1';
  let seq = 0, selected = null, pref, lockNotice = false;
  let catalog = { threads: [], more: false, query: '' };
  let older = false, listing, switching;
  const projects = new Map();

  function isDevice() { return saved?.scope === scope; }
  function remember(row) {
    if (row?.projectId) projects.set(row.projectId, { id: row.projectId, name: row.project });
    return row;
  }
  function publishCatalog(error = '') {
    ui.setCatalog?.({ ...catalog, projects: [...projects.values()], loading: Boolean(listing), error });
  }
  function publishThread(error = '') {
    ui.setThread?.({ thread: selected, more: older, loading: Boolean(switching), error });
  }
  function cancelNavigation(clear = false) {
    clearTimeout(listing?.timer);
    clearTimeout(switching?.timer);
    listing = switching = null;
    if (clear) {
      projects.clear();
      selected = pref = null;
      older = false;
      catalog = { threads: [], more: false, query: '' };
    }
  }
  function failure(id, reason) {
    const error = failures[reason] || '连接未确认，请刷新列表后再试。';
    if (listing?.id === id) {
      clearTimeout(listing.timer);
      listing = null;
      publishCatalog(error);
    } else if (switching?.id === id) {
      clearTimeout(switching.timer);
      const switchingTarget = switching.type !== 'older';
      switching = null;
      // A lost response can mean the desktop switched but this page did not.
      if (switchingTarget && reason === 'unconfirmed') {
        selected = null;
        older = false;
        ui.clearMessages();
      }
      publishThread(error);
      render('online', selected ? '' : '请打开对话列表重新选择。');
    }
  }
  function request(type, extra = {}) {
    if (!isDevice() || !connected || lockNotice) return false;
    const list = type === 'catalog';
    if (!list && (switching || (!perThread && (tasks.size || legacyBusy) && type !== 'older'))) return false;
    if (list && extra.more && (listing || !catalog.more)) return false;
    const id = crypto.randomUUID();
    const timer = setTimeout(() => failure(id, 'unconfirmed'), 30000);
    if (list) {
      clearTimeout(listing?.timer);
      listing = { id, timer, more: extra.more };
      publishCatalog();
    } else {
      if (type !== 'older') cancelImages();
      switching = { id, timer, type };
      publishThread();
      render('online', type === 'create' ? '正在新建对话…' : '正在加载对话…');
    }
    send({ type, id, ...extra }).catch(() => failure(id, 'unconfirmed'));
    return true;
  }
  function list(query = '', more = false) { return request('catalog', {query,more}); }

  function receivePage(data) {
    if (data.id === listing?.id && listing) {
      const rows = new Map();
      if (listing.more) for (const row of catalog.threads) rows.set(row.id, row);
      for (const row of data.threads) rows.set(row.id, remember(row));
      catalog = { threads: [...rows.values()], query: data.query, more: data.more };
      clearTimeout(listing.timer);
      listing = null;
      publishCatalog();
      return;
    }
    if (data.id !== switching?.id || !switching) return;
    const type = switching.type;
    clearTimeout(switching.timer);
    switching = null;
    if (type !== 'older') {
      cancelImages();
      clearLive();
      subscription = data.id;
    }
    if (perThread && approval && approval.threadId !== data.thread.id) clearApproval();
    selected = remember(data.thread);
    pref = selected.id;
    older = data.more;
    if (saved.lastThread !== pref) {
      saved.lastThread = pref;
      store.put(saved).catch(() => ui.toast('未能记住当前对话，刷新后可从列表选择。'));
    }
    publishThread();
    if (type !== 'older') ui.clearMessages();
    ui.prependMessages?.(data.messages);
    if (type !== 'older' && notices.has(selected.id)) {
      ui.addMessage({ side: 'system', text: notices.get(selected.id) });
      notices.delete(selected.id);
    }
    if (type === 'create') {
      catalog.threads.unshift(selected);
      ui.toast('已新建对话，发送第一条消息后保存。');
    }
    publishCatalog();
    render('online');
  }

  function clearApproval() {
    clearTimeout(approvalTimer);
    approval = null;
    ui.hideApproval();
  }

  function render(next, detail = '') {
    phase = next;
    const navigating = Boolean(switching);
    const task = currentTask();
    const working = Boolean(task || legacyBusy || approval);
    const appending = canAppend(task);
    const activity = new Map();
    for (const [threadId, job] of tasks) {
      activity.set(threadId, job.reviewing ? '待审批' : '进行中');
    }
    for (const id of notices.keys()) if (!activity.has(id)) activity.set(id, '查看提示');
    if (phase === 'online' && task && !detail && !navigating) {
      detail = task.reviewing ? '当前任务等待审批。' : task.followId ? '正在追加消息…' :
        appending ? 'Codex 正在回复，可继续追加消息。' : '正在等待本轮回复…';
    }
    if (isDevice() && phase === 'online' && !detail && !selected && !navigating) {
      detail = '请从对话列表选择项目和对话，或新建对话。';
    }
    ui.render({ phase, detail, code, images: imageSupport, device: isDevice() && !lockNotice, navigating,
      working, perThread, appending, activity, live:Boolean(preview), paired: Boolean(saved),
      canSend: Boolean(saved) && phase === 'online' && connected && (!working || appending) && !navigating && (!isDevice() || !!selected) });
  }

  function lost() {
    deferredOffer = null;
    pushOffered = canCheckPush = false;
    finishCheck(false);
    finishPush(false);
    onPush?.(null);
    imageSupport = realtime = false;
    subscription = null;
    clearLive();
    cancelImages();
    clearApproval();
    cancelNavigation();
    seq = 0;
    const task = currentTask();
    if (task) {
      ui.updateMessage(task.id, uncertain);
      if (task.followId) ui.updateMessage(task.followId, uncertain);
    }
    legacyBusy = connected = false;
    code = client = challenge = null;
  }

  function reset(detail = '') {
    if (saved) onUnpair?.();
    generation++;
    lost();
    tasks.clear();
    notices.clear();
    perThread = false;
    clearTimeout(timer);
    channel?.close();
    channel = pairing = saved = null;
    cancelNavigation(true);
    lockNotice = false;
    store.remove().catch(() => {});
    ui.clearMessages();
    render(detail ? 'error' : 'unpaired', detail);
  }

  function send(data) {
    if (!challenge || !client || !channel) return Promise.reject(Error('offline'));
    return channel.send({ ...data, challenge, client, seq: ++seq });
  }

  function attach() {
    if (!saved && !pairing) return;
    clearTimeout(timer);
    channel?.close();
    lost();
    const ticket = ++generation;
    const until = (saved || pairing).expiresAt;
    const ttl = until && until - Date.now();
    const expired = () => reset('配对已过期。请在电脑的 Cloud DOT 插件页重新生成二维码。');
    if (until) {
      if (ttl <= 0) return expired();
      timer = setTimeout(expired, ttl);
    }
    if (!online()) {
      channel = null;
      render(pairing ? 'pairing' : 'offline', '请连接网络，恢复后将自动连接电脑。');
      return;
    }
    // Only the packaged app supplies an adapter. Web pages never discover
    // one from globals, the network or a localhost port.
    const adapter = isDevice() && typeof direct === 'function' ? direct : undefined;
    channel = connect({ url: new URL('/ws', origin).href.replace(/^https:/, 'wss:'), direct: adapter,
      role: 'phone', socket, identity: (saved || pairing).identity,
      onError(reason) {
        lost();
        const note = reason === 'occupied' ? '另一标签页或 Cloud DOT 应用已连接，请关闭另一处连接。' : '网络断开，正在重新连接…';
        render(pairing ? 'pairing' : 'offline', note);
      },
      onPeer(present) {
        lost();
        if (pairing) render('pairing', present ? '正在核对配对信息…' :
          '电脑暂未响应。请保持电脑在线。二维码超过 3 分钟后，请在电脑插件页重新生成并扫码。');
        else render(present ? 'connecting' : 'offline', present ?
          '正在验证连接…' : isDevice() ? '电脑暂时离线。请保持 Codex 运行，恢复后会自动连接。' : '电脑暂时离线，请保持 Codex 运行。');
      },
      async onData(data) {
        if (ticket !== generation) return;
        if (data.type === 'challenge' && typeof data.challenge === 'string') {
          client = crypto.randomUUID();
          challenge = data.challenge;
          if (pairing) await send({ type: 'pair', scope, secret: pairing.next });
          else await send({ type: 'hello', scope: saved?.scope, direct: typeof adapter === 'function' ? 'tailnet-v1' : undefined,
            images: isDevice(), perThread: isDevice(), live: isDevice() && typeof ui.live === 'function', progress: isDevice() && typeof ui.live === 'function', push: isDevice() && !!onPush, pushDeferred: isDevice() && !!onPush });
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
            saved = data.scope === scope ? { identity, scope } :
              { identity, expiresAt: Date.now() + Math.min(43200000, Number(data.ttl) || 0) };
            pairing = null;
            await store.put(saved).catch(() => ui.toast('浏览器无法保存绑定。请保持页面打开，重启后需重新配对。'));
            if (ticket !== generation) return;
            attach();
          }
          return;
        }
        if (data.type === 'locked') {
          cancelImages();
          imageSupport = false;
          lockNotice = true;
          deferredOffer = null;
          pushOffered = canCheckPush = false;
          finishCheck(false);
          finishPush(false);
          onPush?.(null);
          subscription = null;
          clearLive();
          clearApproval();
          tasks.clear();
          notices.clear();
          connected = false;
          cancelNavigation(true);
          ui.clearMessages();
          render('error', '暂时无法访问配对时的 Codex 账号。请检查电脑端登录与共享服务后重连。');
          return;
        }
        if (data.type === 'ready') {
          if (isDevice() !== (data.scope === scope)) return reset('授权范围不一致，请重新配对。');
          if (isDevice() && data.direct === 'tailnet-v1' && typeof adapter === 'function') {
            channel.enableDirect({ challenge, client, authorize: () => ticket === generation && isDevice() && connected });
          }
          imageSupport = isDevice() && data.images === true;
          connected = true;
          lockNotice = false;
          const old = currentTask();
          perThread = isDevice() && data.perThread === true && Array.isArray(data.tasks);
          realtime = perThread && data.live === true;
          canCheckPush = data.pushCheck === true;
          syncPush(data.push, data.connectorVersion);
          tasks.clear();
          if (perThread) {
            for (const task of data.tasks) {
              if (task.threadId && task.id) tasks.set(task.threadId, task);
            }
          } else if (data.busy && old) tasks.set('', old);
          // Legacy peers can only identify that *some* work is still outstanding.
          legacyBusy = !perThread && Boolean(data.busy && !old);
          if (currentTask()) ui.updateMessage(currentTask().id, '已重连，等待本轮回复');
          render('online', legacyBusy ? '电脑正在处理上一条消息，请稍候。' : '');
          if (isDevice()) {
            // The connector handles navigation in order. Resume the visible thread
            // before enumerating projects so a slow list cannot hold up messages.
            const threadId = pref || [...tasks.values()].find(job => job.reviewing)?.threadId || saved.lastThread || data.active;
            if (threadId && (perThread || (!legacyBusy && !tasks.size))) request('select', {threadId});
            list(catalog.query);
          }
          return;
        }
        if (!connected) return;
        if (data.type === 'push_info') {
          if (data.id && data.id === deferredOffer) {
            syncPush(data.push, data.connectorVersion);
          } else if (data.id && pushCheck?.id === data.id) {
            finishCheck(true);
            syncPush(data.push, data.connectorVersion);
          }
          return;
        }
        if (data.type === 'push_result') {
          if (data.id && data.id === pushRequest?.id) finishPush(data.ok === true);
          return;
        }
        if (data.type === 'push_expired' && pushOffered) {
          pushEnabled = false;
          onPush?.({key:data.key, enabled:false, expired:true},connectorVersion);
          return;
        }
        if (['live','desktop_input','desktop_end'].includes(data.type)) return receiveLive(data);
        if ((data.type === 'image_result' || data.type === 'failed') && finishImage(data)) return;
        if (data.type === 'result') return receivePage(data);
        if (data.type === 'failed' && data.id && (listing?.id === data.id || switching?.id === data.id)) {
          return failure(data.id, data.reason);
        }
        if (data.type === 'approval') {
          if (perThread && (data.threadId !== selected?.id || data.messageId !== currentTask()?.id)) return;
          if (data.expiresAt <= Date.now() || !['command', 'file'].includes(data.details?.kind)) return;
          if (approval?.id === data.id) return;
          clearApproval();
          approval = { ...data.details, id: data.id, threadId: data.threadId, expiresAt: data.expiresAt };
          ui.showApproval(approval);
          seen(data.id);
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
        if (legacyBusy && (data.type === 'reply' || data.type === 'failed')) {
          legacyBusy = false;
          render('online');
          if (data.type === 'failed') ui.toast(failures[data.reason] || uncertain);
          if (isDevice() && (pref || saved.lastThread)) request('select', {threadId: pref || saved.lastThread});
          return;
        }
        delivery(data);
      }
    });
    render(pairing ? 'pairing' : 'connecting', '正在连接电脑…');
  }

  async function pair(value) {
    if (saved || pairing) return;
    const ticket = ++generation;
    let identity;
    try {
      identity = await credentials(parseInvite(value));
    } catch (error) {
      if (ticket === generation) render('error', '二维码无效，请扫描电脑插件页里新生成的 Cloud DOT 二维码。');
      return;
    }
    if (ticket !== generation) return;
    try {
      pairing = {identity, next: secret(), expiresAt: Date.now() + 180000};
      attach();
    } catch {
      clearTimeout(timer);
      pairing = null;
      render('error', '连接未能建立，请检查网络后重试。');
    }
  }

  function delivery(data) {
    const key = perThread ? data.threadId : '';
    const task = tasks.get(key);
    if (!task || !data.id) return;
    const current = key === taskKey();
    const follow = task.followId === data.id;
    if (data.id !== task.id && !follow) return;

    if (data.type === 'status' && !follow) {
      const wasReviewing = task.reviewing;
      task.canSteer = data.canSteer === true;
      task.reviewing = data.reviewing === true;
      task.state = data.state;
      if (task.reviewing && !wasReviewing && !current) ui.toast('其他对话有待审批操作，请在对话列表中查看。');
      const status = { accepted:'电脑已接收', running:'Codex 正在回复', steered:'已追加到当前任务',
        approval_required:'等待操作确认', desktop_only:'请在电脑端核对并处理审批。' };
      if (current) ui.updateMessage(data.id, status[data.state] || '正在处理');
    } else if (data.type === 'failed' || (follow ? data.type === 'steered' : data.type === 'reply')) {
      if (follow) task.followId = null;
      else {
        tasks.delete(key);
        // A turn can finish on the computer before an in-flight follow-up reaches it.
        // The connector only completes a turn after settling any accepted follow-up.
        if (task.followId) {
          if (current) ui.updateMessage(task.followId, failures.steer_failed);
          else notices.set(key, failures.steer_failed);
        }
        if (current && approval) clearApproval();
      }
      if (data.type === 'failed') {
        const note = failures[data.reason] || uncertain;
        if (current) {
          if (ui.updateMessage(data.id, note) === false) ui.addMessage({side:'system', text:note});
        } else notices.set(key, note);
      } else if (current) {
        ui.updateMessage(data.id, follow ? '已追加到当前任务' : '已送达');
        if (!follow) {
          ui.addMessage({ side: 'computer', text: data.text, images: data.images, actions: data.actions, progress: data.progress });
          seen(data.id);
        }
      }
      if (current && !follow) clearLive();
      if (isDevice() && data.type === 'reply' && !listing) list(catalog.query);
    } else return;
    render('online');
  }

  function submit(text, image) {
    if (image == null) image = undefined;
    if (image && !imageSupport) { ui.toast('电脑端需要更新并重新连接，才能发送图片。'); return false; }
    if (image !== undefined && !isImage(image)) { ui.toast(failures.invalid_image); return false; }
    const key = taskKey();
    const parent = currentTask();
    if ((!text.trim() && !image) || phase !== 'online' || !connected || (parent && !canAppend(parent)) ||
        legacyBusy || switching || approval || (isDevice() && !selected)) return false;
    if (text.length > 8000) { ui.toast('单条消息最多 8000 个字符，请分开发送。'); return false; }
    const id = crypto.randomUUID();
    const threadId = selected?.id;
    if (parent) parent.followId = id;
    else tasks.set(key, {id, threadId});
    ui.addMessage({ id, side:'me', text, state: image ? '正在发送图片…' : '发送中',
      images: image ? [{src:image, alt:'所发截图'}] : undefined });
    render('online');
    const session = client;
    send({type:parent ? 'steer' : 'message', id, parentId:parent?.id, text, image, threadId}).catch(() => {
      if (client === session && connected) delivery({type:'failed', id, threadId, reason:'unconfirmed'});
    });
    return true;
  }

  return {
    async init() {
      if (!globalThis.crypto?.subtle) return render('error', '请用支持加密的浏览器通过 HTTPS 打开此页。');
      const ticket = generation;
      const cached = await store.get().catch(() => null);
      if (ticket !== generation) return;
      if (cached && (cached.scope === scope || cached.expiresAt > Date.now()) && cached.identity?.key) saved = cached;
      else if (cached) store.remove().catch(() => {});
      if (saved) attach();
      else render('unpaired');
    },
    pair, submit, loadImage, setPush, checkPush, openNotification, retry: attach,
    search: query => list(query),
    more: () => list(catalog.query, true),
    select: threadId => request('select', {threadId}),
    create: projectId => request('create', {projectId}),
    older: () => older && selected && request('older', {threadId:selected.id}),
    async decide(id, choice) {
      if (!approval || approval.id !== id || approval.sent || !connected ||
          !['accept', 'decline'].includes(choice) || Date.now() >= approval.expiresAt) return;
      approval.sent = true;
      try { await send({ type: 'decision', id, choice, threadId: approval.threadId }); }
      catch {
        clearApproval();
        ui.toast('未能确认投递，请重新连接查看审批状态。');
      }
    },
    async disconnect() {
      const ticket = generation;
      let sent = false;
      if (client && channel) {
        try { await send({type: saved ? 'disconnect' : 'cancel'}); sent = true; }
        catch { /* Always clear the phone even when the computer is unreachable. */ }
      }
      if (ticket === generation) reset(!sent && isDevice()
        ? '已清除手机绑定。电脑离线，请在电脑上发送「解除 Cloud DOT 配对」以清除电脑端授权。' : '');
    },
    suspend() { generation++; clearTimeout(timer); channel?.close(); lost(); }
  };
}
