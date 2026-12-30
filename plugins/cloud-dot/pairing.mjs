import { randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import WebSocket from './vendor/ws/wrapper.mjs';
import qrcode from './vendor/qrcode.mjs';
import { connect, credentials, qrPayload, secret } from './link.mjs';
import { deviceView, problem } from './device-view.mjs';
import { validImage } from './media.mjs';
import { validId } from './wake.mjs';
import { notifications } from './notifications.mjs';
import { normalizeRelayOrigin } from './relay-settings.mjs';

// Report the version of the connector serving this socket, not a newer
// package that may have been installed while this process was busy.
const {version: connectorVersion} = JSON.parse(readFileSync(new URL('./plugin.json',import.meta.url),'utf8'));
const inviteLife = 180000;
const scope = 'device-v1';

function qrImage(payload) {
  const qr = qrcode(0, 'M');
  qr.addData(payload);
  qr.make();
  return qr.createDataURL(6, 24);
}

export async function startPairing(threadId, { origin, store, createCatalog, restored, ensureHost, onClose = () => {}, pushSender,
  direct = async options => (await import('./desktop-direct.mjs')).createDesktopDirect(options),
  socket = url => new WebSocket(url, { perMessageDeflate: false, maxPayload: 65536, handshakeTimeout: 10000 })
} = {}) {
  if (threadId != null && !validId(threadId)) throw Error('invalid_thread');
  const relayOrigin = normalizeRelayOrigin(origin ?? '');
  if (!relayOrigin) throw problem('relay_missing');
  if (restored?.relayOrigin && restored.relayOrigin !== relayOrigin) throw problem('relay_locked');
  const endpoint = new URL('/ws', relayOrigin);
  endpoint.protocol = 'wss:';
  const deadline = new AbortController();
  let owner = restored?.identity;
  let catalog = createCatalog({ signal: deadline.signal, expectedIdentity: owner });
  let view = deviceView(catalog, threadId);
  let bindingId = restored?.bindingId;
  let channel, candidate, challenge, client, online = false, timer;
  let monitor, pairedElsewhere = false, approvalInProgress = false, lastSequence = 0;
  let joining = false, inFlight = 0;
  let imageSupport = false, perThread = false, live = false, progressEnabled = false, stopWatch;
  const tasks = new Map();
  let pushOffer;
  const reminders = notifications({
    store, binding:() => bindingId, origin:relayOrigin, send:pushSender,
    expired(key) {
      if (pushOffer) {
        pushOffer.enabled = false;
        notify({type:'push_expired',key});
      }
    }
  });
  const isCurrent = () => store.isCurrent(bindingId);
  async function account() {
    try {
      const result = await catalog.identity();
      owner ??= result;
      return result;
    } catch (error) {
      if (deadline.signal.aborted || !['host_unavailable', 'account_changed'].includes(error.code)) throw error;
      if (ensureHost && await ensureHost() !== 'ready') throw error;
      if (deadline.signal.aborted) throw error;
      const active = view.selected;
      const resumeSelection = view.loaded;
      view.close();
      catalog = createCatalog({ signal: deadline.signal, expectedIdentity: owner });
      view = deviceView(catalog, active);
      owner = await catalog.identity();
      if (resumeSelection) await view.navigate({ type: 'select', threadId: active });
      return owner;
    }
  }
  function monitorBinding() {
    monitor = setInterval(async () => {
      try { if (!await isCurrent()) stop('revoked'); }
      catch { stop('offline'); }
    }, 5000);
    monitor.unref?.();
  }
  async function revoke() {
    if (bindingId) await store.remove(bindingId);
    stop('revoked');
  }
  let phase = 'connecting', expiresAt = Date.now() + inviteLife;
  let invitation = restored ? '' : secret();
  let qr = invitation && qrImage(qrPayload(invitation));
  const seen = new Set();
  const approvals = new Map();
  let currentConnection = 0;
  function state() {
    const visible = phase === 'offering';
    return { phase, online, pairedElsewhere, scope, expiresAt, code: candidate?.code ?? '',
      qr: visible ? qr : '' };
  }

  function schedule(ms) {
    clearTimeout(timer);
    expiresAt = Date.now() + ms;
    timer = setTimeout(() => stop('expired'), ms);
    timer.unref?.();
  }

  function stop(reason) {
    if (phase === 'closed') return;
    phase = 'closed';
    stopWatch?.();
    reminders?.stop();
    deadline.abort();
    clearInterval(monitor);
    view.close();
    tasks.clear();
    for (const item of approvals.values()) item.end();
    clearTimeout(timer);
    const old = channel;
    const end = () => old?.close();
    if (old && client && reason !== 'offline') old.send({ type: reason, challenge, client }).then(end, end);
    else end();
    online = false;
    currentConnection++;
    candidate = null;
    qr = invitation = '';
    onClose();
  }

  // Include asynchronous validation and the last reply after a task settles.
  async function track(operation) {
    inFlight++;
    try { return await operation(); }
    finally { inFlight--; }
  }

  function notify(payload) {
    if (!online || phase !== 'paired') return;
    track(() => channel.send({ ...payload, challenge, client })).catch(() => {});
  }

  function firstApproval(threadId) {
    for (const entry of approvals.values()) if (entry.packet.threadId === threadId) return entry;
  }

  function taskState(task) {
    const { threadId, id, state, followId } = task;
    const reviewing = Boolean(firstApproval(threadId));
    return { threadId, id, state, followId, reviewing, canSteer: Boolean(task.steer && !reviewing && !followId) };
  }

  async function readPushOffer() {
    if (!reminders) return { unavailable:true };
    try { return await reminders.offer() || { error:true }; }
    catch { return { error:true }; }
  }

  // Notification storage can require a separate Windows process. Keep it
  // outside the ordered inbound queue only for peers that support a later offer.
  function deferPushOffer() {
    const pending = { pending:true, id:randomUUID() };
    const session = challenge, peer = client, device = bindingId;
    const active = () => online && phase === 'paired' && pushOffer === pending &&
      session === challenge && peer === client && device === bindingId;
    pushOffer = pending;
    void track(async () => {
      const offer = await readPushOffer();
      if (!active()) return;
      const current = await isCurrent();
      if (!active()) return;
      if (!current) return stop('revoked');
      pushOffer = offer;
      notify({type:'push_info',id:pending.id,connectorVersion,push:offer});
    }).catch(() => { if (active()) stop('offline'); });
  }

  function notifyReady(mesh = false) {
    notify({ type: 'ready', connectorVersion, pushCheck:!!reminders, push:pushOffer, busy: tasks.size > 0, scope, active: view.selected, images: imageSupport,
      direct: mesh ? 'tailnet-v1' : undefined,
      perThread, live, progress:progressEnabled, tasks: perThread ? Array.from(tasks.values(), taskState) : undefined });
  }

  function report(task, state) {
    if (tasks.get(task.threadId) !== task) return;
    if (state) task.state = state;
    if (perThread || task.threadId === view.selected) notify({ type: 'status', ...taskState(task) });
  }

  function showNextApproval() {
    const entry = firstApproval(view.selected);
    if (entry) notify(entry.packet);
  }

  function requestApproval(task, details, signal) {
    if (signal.aborted || deadline.signal.aborted) return Promise.reject(Error('cancelled'));
    const id = randomUUID();
    const packet = { type: 'approval', id, threadId: task.threadId, messageId: task.id, details, expiresAt: Date.now() + 180000 };
    // Only show complete requests. A partial diff cannot be safely approved.
    if (Buffer.byteLength(JSON.stringify(packet)) > 63000) {
      report(task, 'desktop_only');
      return Promise.reject(Error('desktop_only'));
    }
    return new Promise((resolve, reject) => {
      const cancel = () => end();
      const timer = setTimeout(() => end(), 180000);
      function end(choice) {
        if (!approvals.delete(id)) return;
        reminders?.seen(id);
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        notify({ type: 'approval_end', id, threadId: task.threadId, submitted: Boolean(choice) });
        if (choice) resolve(choice);
        else reject(Error('cancelled'));
        report(task);
        if (task.threadId === view.selected) showNextApproval();
      }
      approvals.set(id, { packet, end });
      reminders?.remind(id, 'approval', () => approvals.has(id) && Date.now() < packet.expiresAt);
      signal.addEventListener('abort', cancel, { once: true });
      report(task);
      if (task.threadId === view.selected && firstApproval(task.threadId)?.packet === packet) showNextApproval();
    });
  }

  async function control({ action, code }) {
    if (action === 'status') return state();
    if (action === 'revoke') { await revoke(); return state(); }
    if (phase !== 'confirm' || !candidate || candidate.code !== code ||
        !client || Date.now() >= expiresAt) throw Error('stale');
    if (action === 'reject') { stop('rejected'); return state(); }
    if (action !== 'approve') throw Error('bad_action');
    if (approvalInProgress) throw Error('busy');
    approvalInProgress = true;
    const pendingPair = candidate;
    const id = randomUUID();
    let saved = false;
    try {
      const identity = await account();
      if (phase !== 'confirm' || pendingPair !== candidate || Date.now() >= expiresAt) throw Error('stale');
      await store.save({ bindingId: id, identity, initialThread: threadId, secret: pendingPair.secret, relayOrigin });
      saved = true;
      if (pendingPair !== candidate || phase !== 'confirm' || Date.now() >= expiresAt) throw Error('stale');
      bindingId = id;
      await channel.send({ type: 'approved', challenge, client, code, scope });
      if (phase === 'closed') {
        await store.remove(id);
        return state();
      }
      clearTimeout(timer);
      expiresAt = null;
      invitation = qr = '';
      phase = 'paired';
      attach(pendingPair.identity);
      monitorBinding();
    } catch (error) {
      if (saved) await store.remove(id);
      stop('rejected');
      throw error;
    } finally { approvalInProgress = false; }
    return state();
  }

  function fail(id, error, threadId) {
    const allowed = ['thread_in_use', 'thread_busy', 'steer_failed', 'host_unavailable', 'resume_failed',
      'turn_failed', 'interrupted', 'no_reply', 'aborted', 'unconfirmed', 'account_changed',
      'thread_unavailable', 'history_failed', 'create_failed', 'invalid_input', 'list_changed',
      'project_unavailable', 'device_store_unavailable', 'image_unavailable', 'invalid_image'];
    notify({ type: 'failed', id, threadId, reason: allowed.includes(error?.code) ? error.code : 'unconfirmed' });
  }

  // A new selection always invalidates the previous subscription, even when
  // switching back to the same thread before queued frames arrive.
  function observe(subscription) {
    stopWatch?.();
    stopWatch = null;
    if (!live || !view.loaded || !catalog.watch) return;
    const threadId = view.selected;
    const session = challenge;
    const active = () => online && session === challenge && view.selected === threadId && !deadline.signal.aborted;
    stopWatch = catalog.watch(threadId, async (event, valid = () => true) => {
      if (!active() || !await isCurrent() || !active() || !valid()) return;
      const packet = { ...event, threadId, subscription };
      if (event.message) packet.message = bounded(event.message);
      notify(packet);
    }, progressEnabled);
  }

  // Leave room for envelope fields, including escaped text and optional image handles.
  function bounded({ text = '', images, actions, progress, side }) {
    const body = text.length > 9500 ? text.slice(0, 9500) + '\n\n（较长的回复已截断，全文请在电脑上查看。）' : text;
    const item = { side, text: body, images: imageSupport ? images : undefined, actions: live ? actions : undefined,
      progress: progressEnabled ? progress : undefined };
    if (Buffer.byteLength(JSON.stringify(item)) > 60000) {
      item.text = body.slice(0, 4600) + '\n（内容较长，全文请在电脑上查看。）';
      item.images = item.images?.slice(0, 8);
      while (item.images?.length && Buffer.byteLength(JSON.stringify(item)) > 60000) item.images.pop();
    }
    return item;
  }

  async function navigate(packet) {
    if (!validId(packet.id)) return;
    if (!perThread && tasks.size && packet.type !== 'catalog') return fail(packet.id, problem('thread_busy'));
    const token = challenge;
    try {
      const result = await view.navigate({ ...packet, actions: live, progress:progressEnabled });
      if (await isCurrent() && token === challenge) {
        notify({ type: 'result', id: packet.id, ...result });
        if (packet.type === 'select' || packet.type === 'create') observe(packet.id);
        if (packet.type === 'select') showNextApproval();
      }
    } catch (error) { if (token === challenge) fail(packet.id, error); }
  }

  async function readImage({ id, imageId, threadId }) {
    if (!validId(id)) return;
    const token = challenge;
    try {
      if (!imageSupport) throw problem('image_unavailable');
      const image = await view.image(threadId, imageId);
      if (!validImage(image)) throw problem('image_unavailable');
      if (await isCurrent() && token === challenge && view.selected === threadId && online) {
        await channel.send({ type: 'image_result', id, threadId, imageId, image, challenge, client });
      }
    } catch {
      if (token === challenge) fail(id, problem('image_unavailable'));
    }
  }

  // A follow-up names its original message. Never turn a late follow-up into a new task.
  async function append(task, { id, text, image }) {
    task.followId = id;
    report(task);
    try {
      await task.steer(text, image);
      if (await isCurrent()) notify({ type: 'steered', id, threadId: task.threadId });
    } catch (error) {
      fail(id, error, task.threadId);
    } finally {
      task.followId = null;
      report(task);
    }
  }

  async function run(task, text, image) {
    const { id, threadId } = task;
    let result;
    try {
      const answer = await view.send(threadId, text, {
        image,
        signal: deadline.signal,
        allowSteer: perThread, actions: live, progress:progressEnabled,
        onSteerReady(steer) {
          task.steer = steer;
          report(task);
        },
        onApproval: (details, signal) => requestApproval(task, details, signal),
        onStatus: state => report(task, state)
      });
      if (deadline.signal.aborted || !await isCurrent()) return;
      await account();
      const message = bounded(typeof answer === 'string' ? { text:answer } : answer);
      if (!message.text && !message.images?.length && !message.actions?.length && !message.progress?.length) message.text = '收到图片，请刷新手机页面查看。';
      result = { type:'reply', id, threadId, ...message };
    } catch (error) {
      result = { error: error || problem('unconfirmed') };
    } finally {
      task.steer = null;
      if (task.followId) await task.follow;
      tasks.delete(threadId);
      for (const entry of approvals.values()) if (entry.packet.messageId === id) entry.end();
    }
    if (!result.error) reminders?.remind(id, 'completed');
    if (!perThread && threadId !== view.selected) {
      // An older phone can only have one foreground request. Never relay another thread's text.
      if (!tasks.size) notifyReady();
      return;
    }
    if (result.error) {
      fail(id, result.error, threadId);
      // Legacy clients that reloaded without a message ID cannot match this failure.
      if (!perThread && !tasks.size && task.session !== client) notifyReady();
    } else notify(result);
  }

  function handleMessage(packet) {
    const { id, threadId, text, image } = packet;
    if (!validId(id) || seen.has(id)) return;
    if (image !== undefined && (!imageSupport || !validImage(image))) return fail(id, problem('invalid_image'), threadId);
    if (typeof text !== 'string' || (!text.trim() && !image) || text.length > 8000) {
      return fail(id, problem('invalid_input'), threadId);
    }
    if (!validId(threadId) || threadId !== view.selected) return fail(id, problem('thread_unavailable'), threadId);
    seen.add(id);
    const active = tasks.get(threadId);
    if (packet.type === 'steer') {
      if (!perThread || !active?.steer || active.id !== packet.parentId ||
          active.followId || firstApproval(threadId)) return fail(id, problem('steer_failed'), threadId);
      active.follow = append(active, packet);
      return;
    }
    if (active || (!perThread && tasks.size)) return fail(id, problem('thread_busy'), threadId);
    const task = { id, threadId, session: client, state: 'accepted' };
    tasks.set(threadId, task);
    report(task);
    void run(task, text, image);
  }

  function attach(identity) {
    channel?.close();
    const generation = ++currentConnection;
    function reset(connected) {
      online = false;
      client = challenge = null;
      stopWatch?.();
      stopWatch = null;
      pushOffer = null;
      imageSupport = perThread = live = progressEnabled = false;
      lastSequence = 0;
      seen.clear();
      candidate = null;
      if (invitation) phase = connected ? 'offering' : 'connecting';
    }
    reset(false);
    channel = connect({ url: endpoint.href, role: 'desktop', identity, direct,
      socket(url) { joining = true; return socket(url); },
      onError(reason) {
        reset(false);
        joining = false;
        pairedElsewhere = reason === 'occupied';
      },
      async onPeer(present) {
        reset(true);
        pairedElsewhere = false;
        joining = false;
        if (present) {
          challenge = randomUUID();
          await channel.send({ type: 'challenge', challenge, scope });
        }
      },
      onData: packet => track(async () => {
        if (!challenge || packet.challenge !== challenge || !validId(packet.client) ||
            phase === 'closed' || (invitation && Date.now() >= expiresAt)) return;
        if (invitation && packet.type === 'pair' && phase === 'offering' && !client) {
          if (packet.scope !== scope) return;
          const next = await credentials(packet.secret);
          if (generation !== currentConnection || phase !== 'offering') return;
          client = packet.client;
          candidate = { identity: next, secret: packet.secret, code: String(randomInt(100000, 1000000)) };
          phase = 'confirm';
          await channel.send({ type: 'confirm', challenge, client, code: candidate.code });
          return;
        }
        if (packet.type === 'cancel' && packet.client === client && invitation) return stop('cancelled');
        if (phase !== 'paired') return;
        if (!await isCurrent()) return stop('revoked');
        if (phase === 'closed' || packet.challenge !== challenge) return;
        if (packet.type === 'hello' && !client && packet.scope === scope) {
          client = packet.client;
          online = true;
          imageSupport = packet.images === true;
          perThread = packet.perThread === true;
          live = perThread && packet.live === true;
          progressEnabled = live && packet.progress === true;
          try { await account(); }
          catch { stopWatch?.(); notify({ type: 'locked' }); return; }
          if (packet.challenge !== challenge || !online || phase !== 'paired') return;
          if (packet.push === true) {
            if (reminders && packet.pushDeferred === true && perThread) deferPushOffer();
            else pushOffer = await readPushOffer();
          }
          if (packet.challenge !== challenge || !online) return;
          const mesh = packet.direct === 'tailnet-v1' && typeof direct === 'function';
          notifyReady(mesh);
          if (mesh) channel.enableDirect({ challenge, client, authorize:() =>
            generation === currentConnection && phase === 'paired' && online &&
            client === packet.client && challenge === packet.challenge && isCurrent()
          });
          showNextApproval();
          return;
        }
        if (client !== packet.client || !online) return;
        if (!Number.isSafeInteger(packet.seq) || packet.seq <= lastSequence) return;
        lastSequence = packet.seq;
        if (packet.type === 'disconnect') return revoke();
        if (packet.type === 'push_seen' && (pushOffer?.enabled || pushOffer?.pending) && validId(packet.id)) {
          reminders?.seen(packet.id);
          return;
        }
        try { await account(); }
        catch { stopWatch?.(); notify({ type: 'locked' }); return; }
        if (packet.type === 'push_check' && validId(packet.id)) {
          const offer = await readPushOffer();
          if (packet.challenge !== challenge || !online) return;
          pushOffer = offer;
          notify({type:'push_info',id:packet.id,connectorVersion,push:offer});
          return;
        }
        if (packet.type === 'push_set' && validId(packet.id)) {
          const offer = pushOffer;
          const update = async () => {
            let ok = false;
            if (offer?.key && reminders) {
              try { ok = await reminders.set(packet.subscription, packet.key); }
              catch { /* Never copy a subscription into an error. */ }
            }
            if (packet.challenge !== challenge || !online || packet.client !== client) return;
            if (ok && offer === pushOffer) offer.enabled = packet.subscription !== null;
            notify({type:'push_result',id:packet.id,ok});
          };
          // The phone reconciles an existing subscription after every reconnect.
          // Only that refresh can run behind the next message or approval.
          if (packet.refresh === true && offer?.enabled && packet.subscription) {
            void track(update).catch(() => {});
            return;
          }
          return update();
        }
        if (['catalog','select','older','create'].includes(packet.type)) return navigate(packet);
        if (packet.type === 'image_get') return readImage(packet);
        if (packet.type === 'decision' && ['accept', 'decline'].includes(packet.choice)) {
          if (perThread && packet.threadId !== view.selected) return;
          const first = firstApproval(view.selected);
          if (!first || first.packet.id !== packet.id || Date.now() >= first.packet.expiresAt) return;
          first.end(packet.choice);
        }
        if (packet.type === 'message' || packet.type === 'steer') handleMessage(packet);
      })
    });
  }

  try {
    if (restored) {
      phase = 'paired';
      expiresAt = null;
      attach(await credentials(restored.secret));
      monitorBinding();
    } else {
      await account();
      schedule(inviteLife);
      attach(await credentials(invitation));
    }
  } catch (error) { stop('offline'); throw error; }
  return {
    get bindingId() { return bindingId; },
    get busy() {
      return phase !== 'closed' && (phase !== 'paired' || joining || Boolean(challenge && !online) || pairedElsewhere ||
        approvalInProgress || inFlight > 0 || tasks.size > 0 || approvals.size > 0);
    },
    state, control, revoke,
    close() { stop('offline'); },
    invalidate() { stop('revoked'); }
  };
}
