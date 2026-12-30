// Installation and notification permission are separate user choices.
function decodeKey(value) {
  const normal = value.replace(/-/g, '+').replace(/_/g, '/');
  const key = Uint8Array.from(atob(normal.padEnd(Math.ceil(value.length / 4) * 4,'=')), c => c.charCodeAt(0));
  if (key.length !== 65 || key[0] !== 4) throw Error('invalid_key');
  return key;
}

function sameKey(subscription, key) {
  const stored = subscription?.options?.applicationServerKey;
  if (!stored) return false;
  const bytes = new Uint8Array(stored);
  return bytes.length === key.length && bytes.every((byte,i) => byte === key[i]);
}

export function setupPwa({ phone, ui, win = window, doc = document, nav = navigator }) {
  const el = id => doc.getElementById(id);
  const apple = /iPhone|iPad|iPod/.test(nav.userAgent) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
  const android = /Android/i.test(nav.userAgent) || nav.userAgentData?.platform === 'Android';
  const edgeAndroid = android && (/EdgA?\//i.test(nav.userAgent) ||
    nav.userAgentData?.brands?.some(entry => /Microsoft Edge/i.test(entry.brand)));
  const mobile = apple || android || nav.userAgentData?.mobile === true || /Mobile/i.test(nav.userAgent);
  const mode = win.matchMedia?.('(display-mode: standalone)');
  const installed = () => mode?.matches || nav.standalone === true;
  const buttons = [el('pwa-install'), el('pwa-drawer-install')];
  const help = el('pwa-help'), toggle = el('push-toggle'), info = el('push-info');
  const native = el('pwa-native'), feedback = el('pwa-install-result');
  const recheck = el('push-check'), versionLabel = el('push-version');
  const notifications = win.Notification;
  const workers = nav.serviceWorker;
  let prompt, added = false, registration, workerFailed = false, clearOnReady = false;
  let connection, subscription, version, pending = false, checking = false, message = '';
  let checkFailure = '';
  const canInstall = () => !!prompt || (!edgeAndroid && !apple && typeof nav.install === 'function');

  function updateInstall() {
    // On Android, accepting a prompt does not prove an icon was created.
    // Keep the help entry in a browser tab until launched as an app.
    const hide = !mobile || installed();
    for (const button of buttons) {
      button.hidden = hide;
      button.querySelector('span').textContent = added ? '没有看到桌面图标？' : '添加到主屏幕';
    }
    native.hidden = hide || !canInstall() || (added && !prompt);
    if (installed() && help.open) help.close();
  }

  function instructions(note = '') {
    el('pwa-guide').textContent = apple
      ? '在浏览器中点「分享」→「添加到主屏幕」。如有「作为网页 App 打开」，请保持开启，然后点「添加」。'
      : edgeAndroid
      ? '在 Edge 中打开底部菜单，点「添加到手机」或「添加到主屏幕」，然后确认添加 Cloud DOT。'
      : '打开浏览器菜单，选择「安装应用」或「添加到主屏幕」。看不到选项时，请用系统浏览器、Chrome 或 Edge 打开本站。';
    el('pwa-edge').hidden = !edgeAndroid;
    feedback.hidden = !note;
    feedback.textContent = note;
    updateInstall();
    if (!installed() && !help.open) help.showModal();
  }

  function accepted() {
    added = true;
    prompt = null;
    if (help.open) help.close();
    updateInstall();
  }

  async function install() {
    if (!mobile || installed()) return;
    if (added || !canInstall()) return instructions();
    try {
      if (prompt) {
        const event = prompt;
        prompt = null;
        updateInstall();
        const result = await event.prompt();
        const choice = await event.userChoice || result;
        if (choice?.outcome === 'accepted') return accepted();
        if (mobile) instructions('未完成添加，可从浏览器菜单重试。');
      } else {
        await nav.install();
        accepted();
      }
    } catch (error) {
      instructions(error.name === 'AbortError' ? '安装已中止，可以重试。' :
        '浏览器未能启动安装，请从浏览器菜单添加。');
    }
    updateInstall();
  }

  // Edge Android handles home screen shortcuts itself. Show the relevant
  // instructions before offering a real, deferred browser prompt.
  for (const button of buttons) button.onclick = edgeAndroid ? () => instructions() : install;
  native.onclick = install;
  el('pwa-help-close').onclick = () => help.close();
  win.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    if (!mobile) return;
    added = false;
    prompt = event;
    updateInstall();
  });
  win.addEventListener('appinstalled', accepted);
  mode?.addEventListener?.('change', () => { updateInstall(); draw(); });
  updateInstall();

  function reason() {
    if (checking) return '正在向电脑确认通知能力，请稍候。';
    if (pending) return '正在更新通知设置，请稍候。';
    if (nav.onLine === false) return '当前离线。请联网后再更改通知设置。';
    if (apple && !installed()) return '请先添加到主屏幕，再从主屏幕图标打开以启用通知。';
    if (!workers || !notifications || !win.PushManager) return '此浏览器不支持推送，请换用支持 Web Push 的浏览器。';
    if (workerFailed) return '通知服务未能启动，请联网刷新页面后重试。';
    if (!registration) return '正在准备通知服务，请稍候。';
    if (!registration.pushManager) return '当前浏览器没有提供推送服务，请使用支持 Web Push 的浏览器。';
    if (!connection) return '请先连接电脑，再更改任务通知。';
    if (connection.pending) return '正在读取电脑上的通知设置，完成后即可更改。';
    if (checkFailure) return checkFailure;
    if (connection.error) return '电脑端无法读取通知设置，请检查电脑上的 Cloud DOT 存储后重新连接。';
    if (!connection.enabled && notifications.permission === 'denied') {
      return edgeAndroid ? '通知权限已关闭。请允许安卓系统中的 Edge 通知，再到 Edge 的网站设置中允许本站通知。'
        : '通知权限已关闭，请在系统或浏览器的本站设置里允许通知，然后重试。';
    }
    if (!connection.key) {
      if (version) return '电脑已连接，但通知服务未就绪。请重新检测，若仍不可用，等任务结束后完全退出并重开 Codex。';
      return '当前连接没有返回通知能力。若已安装新版，请等任务结束后完全退出电脑上所有 Codex 窗口，再打开 Codex 并重新连接。无需解除配对。';
    }
    return '';
  }

  function draw() {
    const blocked = reason();
    toggle.hidden = info.hidden = false;
    toggle.setAttribute('aria-checked', String(!!connection?.enabled));
    toggle.setAttribute('aria-disabled', String(!!blocked));
    toggle.title = blocked;
    const canCheck = connection && !connection.pending && !pending && !checking && nav.onLine !== false &&
      registration?.pushManager && notifications && win.PushManager && (!apple || installed()) &&
      notifications.permission !== 'denied' && typeof phone.checkPush === 'function';
    recheck.hidden = !(canCheck && (!connection.key || connection.error || checkFailure));
    versionLabel.hidden = !connection || (!version && recheck.hidden);
    versionLabel.textContent = version ? '当前连接器 ' + version : '当前连接器未报告版本';
    el('push-diagnostics').hidden = versionLabel.hidden && recheck.hidden;
    info.textContent = blocked || message || (connection?.enabled
      ? '手机任务完成或需要审批时提醒。锁屏不显示消息内容。'
      : '开启后，关闭页面也能收到手机任务完成和审批提醒。订阅仅发给配对电脑。');
  }

  recheck.onclick = async () => {
    if (recheck.hidden || checking || !connection) return;
    checking = true;
    checkFailure = '';
    draw();
    try {
      if (!await phone.checkPush()) checkFailure = '暂时无法重新检测。请等正在运行的任务结束，确认电脑在线后再试。';
    } catch {
      checkFailure = '连接中断，请在恢复连接后重新检测。';
    } finally {
      checking = false;
      draw();
    }
  };

  function network() {
    el('pwa-offline').hidden = nav.onLine !== false;
    draw();
  }
  win.addEventListener('online', network);
  win.addEventListener('offline', network);
  network();

  async function current() {
    return registration?.pushManager?.getSubscription();
  }

  async function unsubscribe() {
    const previous = await current();
    if (previous) await previous.unsubscribe();
    subscription = null;
    const alerts = await registration?.getNotifications?.();
    for (const alert of alerts || []) alert.close();
  }

  // Read an existing grant without prompting. Never subscribe on page load.
  async function reconcile() {
    const state = connection;
    if (!registration?.pushManager || !state?.enabled || pending || !notifications || !win.PushManager ||
        (apple && !installed())) return;
    try {
      const stored = await current();
      if (connection !== state || pending) return;
      if (notifications.permission !== 'granted' || !stored || !sameKey(stored, decodeKey(state.key))) {
        await phone.setPush(null);
        if (connection === state) {
          connection = { ...state, enabled:false };
          message = '通知订阅已失效，请重新开启。';
        }
      } else {
        subscription = stored;
        // Subscription endpoints may rotate without a permission change.
        await phone.setPush(stored.toJSON(), state.key, true);
      }
    } catch {
      if (connection === state) message = '暂时无法核对通知订阅，请重新连接电脑。';
    }
    draw();
  }

  async function togglePush() {
    const blocked = reason();
    if (blocked) return ui.toast(blocked);
    const state = connection;
    pending = true;
    message = '';
    draw();
    let created = null;
    try {
      if (state.enabled) {
        await phone.setPush(null);
        if (connection === state) connection = { ...state, enabled:false };
        await unsubscribe();
      } else {
        const permission = notifications.permission === 'granted'
          ? 'granted' : await notifications.requestPermission();
        if (permission !== 'granted') {
          message = '未开启通知。需要时可再次点击开关。';
          return;
        }
        const key = decodeKey(state.key);
        subscription = await current();
        if (connection !== state) return;
        if (subscription && !sameKey(subscription,key)) {
          await subscription.unsubscribe();
          subscription = null;
        }
        if (!subscription) {
          created = await registration.pushManager.subscribe({userVisibleOnly:true, applicationServerKey:key});
          subscription = created;
        }
        if (connection !== state) throw Error('disconnected');
        await phone.setPush(subscription.toJSON(), state.key);
        if (connection === state) connection = { ...state, enabled:true };
      }
    } catch (error) {
      if (created) await created.unsubscribe().catch(() => {});
      if (error.name === 'NotAllowedError') {
        message = '浏览器未允许通知，请检查系统和本站的通知权限后重试。';
      } else if (error.name === 'AbortError' || error.name === 'NetworkError') {
        message = '浏览器未能连接推送服务，请检查网络与系统通知设置后重试。';
      } else {
        message = '未能完成设置，请检查通知权限、电脑连接和浏览器推送服务后重试。';
      }
    } finally {
      pending = false;
      draw();
    }
  }
  toggle.onclick = togglePush;

  async function register() {
    if (!workers) return;
    try {
      const sw = await workers.register('/sw.js', {scope:'/', updateViaCache:'none'});
      sw.installing?.addEventListener('statechange', event => {
        if (event.target.state === 'redundant' && !sw.active) { workerFailed = true; draw(); }
      });
      registration = await workers.ready;
      if (clearOnReady) {
        clearOnReady = false;
        await unsubscribe().catch(() => {});
      }
      workerFailed = false;
      draw();
      await reconcile();
    } catch {
      workerFailed = true;
      draw();
    }
  }
  workers?.addEventListener('message', event => {
    if (event.data?.type === 'dot-notification-open') phone.openNotification();
  });
  void register();
  return {
    sync(state, connectorVersion) {
      checkFailure = '';
      version = connectorVersion;
      connection = state;
      message = state?.expired ? '通知订阅已失效，请重新开启。' : '';
      draw();
      void reconcile();
    },
    revoked() {
      connection = null;
      if (registration) void unsubscribe().catch(() => {});
      else clearOnReady = true;
      draw();
    }
  };
}
