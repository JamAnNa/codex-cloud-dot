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
  const mobile = apple || /Android|Mobile/.test(nav.userAgent);
  const mode = win.matchMedia?.('(display-mode: standalone)');
  const installed = () => mode?.matches || nav.standalone === true;
  const buttons = [el('pwa-install'), el('pwa-drawer-install')];
  const help = el('pwa-help'), toggle = el('push-toggle'), info = el('push-info');
  const notifications = win.Notification;
  const workers = nav.serviceWorker;
  let prompt, added = false, registration, workerFailed = false, clearOnReady = false;
  let connection, subscription, pending = false, message = '';

  function updateInstall() {
    for (const button of buttons) {
      button.hidden = added || installed() || (!mobile && !prompt && !nav.install);
      button.querySelector('span').textContent = mobile ? '添加到主屏幕' : '安装网页版 Cloud DOT';
    }
  }

  function instructions() {
    el('pwa-guide').textContent = apple
      ? '在浏览器中点「分享」→「添加到主屏幕」。如有「作为网页 App 打开」，请保持开启，然后点「添加」。'
      : '打开浏览器菜单，选择「安装应用」或「添加到主屏幕」。看不到选项时，请用系统浏览器、Chrome 或 Edge 打开本站。';
    if (!help.open) help.showModal();
  }

  async function install() {
    try {
      if (prompt) {
        const event = prompt;
        prompt = null;
        await event.prompt();
        if ((await event.userChoice)?.outcome === 'accepted') added = true;
      } else if (typeof nav.install === 'function') {
        await nav.install();
        added = true;
      } else instructions();
    } catch (error) {
      if (error.name !== 'AbortError') instructions();
    }
    updateInstall();
  }

  for (const button of buttons) button.onclick = install;
  el('pwa-help-close').onclick = () => help.close();
  win.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    prompt = event;
    updateInstall();
  });
  win.addEventListener('appinstalled', () => {
    added = true;
    prompt = null;
    if (help.open) help.close();
    updateInstall();
  });
  mode?.addEventListener?.('change', () => { updateInstall(); draw(); });
  updateInstall();

  function reason() {
    if (pending) return '正在更新通知设置，请稍候。';
    if (nav.onLine === false) return '当前离线。请联网后再更改通知设置。';
    if (apple && !installed()) return '请先添加到主屏幕，再从主屏幕图标打开以启用通知。';
    if (!workers || !notifications || !win.PushManager) return '此浏览器不支持推送，请换用支持 Web Push 的浏览器。';
    if (workerFailed) return '通知服务未能启动，请联网刷新页面后重试。';
    if (!registration) return '正在准备通知服务，请稍候。';
    if (!connection) return '请先连接电脑，再更改任务通知。';
    if (connection.error) return '电脑端无法读取通知设置，请检查电脑上的 Cloud DOT 存储后重新连接。';
    if (!connection.key) return '请将电脑端 Cloud DOT 更新到支持通知的版本，再重新连接。';
    if (!connection.enabled && notifications.permission === 'denied') return '通知权限已关闭，请在系统或浏览器的本站设置里允许通知，然后重试。';
    return '';
  }

  function draw() {
    const blocked = reason();
    toggle.hidden = info.hidden = false;
    toggle.setAttribute('aria-checked', String(!!connection?.enabled));
    toggle.setAttribute('aria-disabled', String(!!blocked));
    toggle.title = blocked;
    info.textContent = blocked || message || (connection?.enabled
      ? '手机任务完成或需要审批时提醒。锁屏不显示消息内容。'
      : '开启后，关闭页面也能收到手机任务完成和审批提醒。订阅仅发给配对电脑。');
  }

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
        await phone.setPush(stored.toJSON(), state.key);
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
    } catch {
      if (created) await created.unsubscribe().catch(() => {});
      message = '未能完成设置，请检查通知权限、电脑连接和浏览器推送服务后重试。';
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
    sync(state) {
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
