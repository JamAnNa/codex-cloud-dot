import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { setupPwa } from '../web/pwa.mjs';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const bytes = Uint8Array.of(4, ...Array(64).fill(251));
const key = Buffer.from(bytes).toString('base64url');
const payload = { endpoint: 'https://push.example.invalid/fixture', keys: { p256dh: 'fixture', auth: 'fixture' } };

function events(properties) {
  const listeners = new Map();
  return Object.assign(properties, {
    addEventListener(type, fn) { listeners.set(type, fn); },
    emit(type, event) { listeners.get(type)?.(event); },
  });
}

// Only the elements and APIs used by setupPwa, in memory. No real permission,
// registration, installation, subscription, notification or network requests.
function fixture({ navigator = {}, window = {}, worker = {}, standalone = false } = {}) {
  const elements = new Map();
  for (const [tag, id] of html.matchAll(/<\w+[^>]*\sid="((?:pwa|push)-[\w-]+)"[^>]*>/g)) {
    const span = {};
    elements.set(id, {
      hidden: tag.includes(' hidden'), open: false, attrs: {},
      setAttribute(name, value) { this.attrs[name] = value; },
      querySelector(name) { return name === 'span' ? span : null; },
      showModal() { this.open = true; },
      close() { this.open = false; },
    });
  }
  const el = id => elements.get(id);
  const log = [], toasts = [];
  const manager = {
    stored: null,
    async getSubscription() { return this.stored; },
    async subscribe(options) {
      log.push(['subscribe', options]);
      const subscription = {
        options: { applicationServerKey: options.applicationServerKey.buffer },
        toJSON: () => payload,
        async unsubscribe() {
          log.push('unsubscribe');
          manager.stored = null;
          return true;
        },
      };
      this.stored = subscription;
      return subscription;
    },
  };
  const sw = {
    pushManager: manager,
    async getNotifications() { return [{ close() { log.push('close'); } }]; },
  };
  const workers = events({
    async register(...args) { log.push(['register', ...args]); return sw; },
    ready: Promise.resolve(sw), ...worker,
  });
  const nav = { userAgent: 'Android', onLine: true, serviceWorker: workers, ...navigator };
  const mode = events({ matches: standalone });
  const win = events({
    matchMedia: () => mode, PushManager: class {},
    Notification: {
      permission: 'default',
      async requestPermission() { log.push('permission'); this.permission = 'granted'; return this.permission; },
    },
    ...window,
  });
  const phone = {
    async setPush(...args) { log.push(['setPush', ...args]); },
    openNotification(...args) { log.push(['open', ...args]); },
  };
  const ui = { toast: message => toasts.push(message) };
  const pwa = setupPwa({ phone, ui, win, nav, doc: { getElementById: el } });
  const toggle = el('push-toggle'), info = el('push-info');
  const buttons = [el('pwa-install'), el('pwa-drawer-install')];
  return { el, buttons, pwa, manager, phone, sw, nav, mode, workers, win, toggle, info, log, toasts };
}

function blocked({ toggle, info }, reason) {
  assert.equal(toggle.hidden, false);
  assert.equal(toggle.attrs['aria-disabled'], 'true');
  assert.ok(!toggle.disabled);
  assert.match(toggle.title, reason);
  assert.equal(info.hidden, false);
  assert.equal(info.textContent, toggle.title);
}

test('iPhone and touch iPad show manual steps until launched from the home screen', async () => {
  for (const navigator of [{ userAgent: 'iPhone' }, { userAgent: 'Macintosh', platform: 'MacIntel', maxTouchPoints: 5 }]) {
    const f = fixture({ navigator });
    f.pwa.sync({ enabled: false, key });
    await settle();
    blocked(f, /主屏幕.*打开/);
    for (const button of f.buttons) {
      assert.equal(button.hidden, false);
      assert.equal(button.querySelector('span').textContent, '添加到主屏幕');
      await button.onclick();
      assert.ok(f.el('pwa-help').open);
      assert.match(f.el('pwa-guide').textContent, /分享.*添加到主屏幕/);
      f.el('pwa-help-close').onclick();
      assert.ok(!f.el('pwa-help').open);
    }
    f.mode.matches = true;
    f.mode.emit('change');
    assert.ok(f.buttons.every(button => button.hidden));
    assert.equal(f.toggle.attrs['aria-disabled'], 'false');
    assert.ok(!f.log.includes('permission'));
  }
  for (const options of [{ standalone: true }, { navigator: { userAgent: 'iPhone', standalone: true } }]) {
    assert.ok(fixture(options).buttons.every(button => button.hidden));
  }
});

test('desktop cannot reveal a web installer when the browser offers a PWA', async () => {
  let offered=0;
  const {win,buttons,el,mode}=fixture({navigator:{userAgent:'Desktop',platform:'Win32',install(){offered++}}});
  assert.ok(buttons.every(button=>button.hidden));
  win.emit('beforeinstallprompt',{preventDefault(){},prompt(){offered++}});
  win.emit('appinstalled');
  mode.emit('change');
  assert.ok(buttons.every(button=>button.hidden));
  assert.equal(el('pwa-native').hidden,true);
  for(const button of buttons)await button.onclick();
  assert.equal(offered,0);
  assert.equal(el('pwa-help').open,false);
});

test('Android browser menu fallback closes on appinstalled and never reopens installation in standalone mode', async () => {
  const { buttons, el, win } = fixture();
  await buttons[0].onclick();
  assert.match(el('pwa-guide').textContent, /浏览器菜单.*安装应用.*添加到主屏幕/);
  assert.equal(el('pwa-help').open, true);
  win.emit('appinstalled');
  assert.equal(el('pwa-help').open, false);
  assert.ok(buttons.every(button => !button.hidden));
  assert.match(buttons[0].querySelector('span').textContent, /图标/);
  let attempts = 0;
  const native = fixture({ navigator: { async install() { attempts++; } } });
  assert.equal(attempts, 0);
  await native.buttons[1].onclick();
  assert.equal(attempts, 1);
  assert.ok(native.buttons.every(button => !button.hidden));
  native.mode.matches = true;
  native.mode.emit('change');
  assert.ok(native.buttons.every(button => button.hidden));
});

test('missing APIs and worker errors preserve app access with focusable explanations', async () => {
  const button = html.match(/<button id="push-toggle"[^>]*>/)[0];
  assert.match(button, /role="switch"/);
  assert.match(button, /aria-describedby="push-info"/);
  assert.doesNotMatch(button, /\sdisabled\b/);
  for (const options of [
    { navigator: { serviceWorker: undefined }, window: { matchMedia: undefined } },
    { window: { Notification: undefined } }, { window: { PushManager: undefined } },
    { worker: { async register() { throw Error('registration failed'); } } },
  ]) {
    const f = fixture(options);
    f.pwa.sync({ enabled: false, key });
    await settle();
    blocked(f, options.worker ? /刷新页面后重试/ : /不支持推送.*浏览器/);
    await f.toggle.onclick();
    assert.deepEqual(f.toasts, [f.toggle.title]);
    await f.buttons[0].onclick();
    assert.equal(f.el('pwa-help').open, true);
    assert.ok(!f.log.includes('permission'));
  }
});

test('offline and disconnected states explain how to recover without sending or subscribing', async () => {
  const f = fixture({ navigator: { onLine: false } });
  await settle();
  assert.equal(f.el('pwa-offline').hidden, false);
  assert.match(html, /id="pwa-offline"[^>]*>[^<]*联网后.*不会自动补发/);
  blocked(f, /离线.*联网/);
  f.nav.onLine = true;
  f.win.emit('online');
  assert.equal(f.el('pwa-offline').hidden, true);
  blocked(f, /连接电脑/);
  f.pwa.sync({ enabled: false });
  blocked(f, /没有返回通知能力.*退出.*重新连接/);
  f.pwa.sync({ enabled: false, key });
  assert.equal(f.toggle.attrs['aria-disabled'], 'false');
  f.nav.onLine = false;
  f.win.emit('offline');
  await f.toggle.onclick();
  blocked(f, /离线/);
  assert.deepEqual(f.log, [['register', '/sw.js', { scope: '/', updateViaCache: 'none' }]]);
});

test('only a user click requests permission and subscribes once, then disabling clears the desktop first', async () => {
  const f = fixture();
  f.pwa.sync({ enabled: false, key });
  await settle();
  assert.equal(f.log.length, 1);
  const first = f.toggle.onclick();
  blocked(f, /正在更新/);
  await f.toggle.onclick();
  await first;
  assert.deepEqual(f.log.slice(1), ['permission',
    ['subscribe', { userVisibleOnly: true, applicationServerKey: bytes }], ['setPush', payload, key]]);
  assert.equal(f.toggle.attrs['aria-checked'], 'true');
  assert.equal(f.toggle.attrs['aria-disabled'], 'false');
  await f.toggle.onclick();
  assert.deepEqual(f.log.slice(-3), [['setPush', null], 'unsubscribe', 'close']);
  assert.equal(f.toggle.attrs['aria-checked'], 'false');
  assert.equal(f.manager.stored, null);
});

test('dismissed permission can be retried, denied permission explains system settings without another prompt', async () => {
  const f = fixture();
  f.pwa.sync({ enabled: false, key });
  await settle();
  f.win.Notification.requestPermission = async () => { f.log.push('permission'); return 'default'; };
  await f.toggle.onclick();
  assert.match(f.info.textContent, /未开启.*再次点击/);
  assert.equal(f.toggle.attrs['aria-disabled'], 'false');
  f.win.Notification.permission = 'denied';
  f.pwa.sync({ enabled: false, key });
  blocked(f, /权限.*设置.*允许通知/);
  await f.toggle.onclick();
  assert.deepEqual(f.log.slice(1), ['permission']);
  assert.equal(f.toggle.attrs['aria-checked'], 'false');
});

test('failed desktop confirmation rolls back a new subscription, retry works and a failed disable stays on', async () => {
  const f = fixture();
  f.pwa.sync({ enabled: false, key });
  await settle();
  const save = f.phone.setPush;
  f.phone.setPush = async () => { throw Error('disconnected'); };
  await f.toggle.onclick();
  assert.equal(f.log.at(-1), 'unsubscribe');
  assert.equal(f.manager.stored, null);
  assert.equal(f.toggle.attrs['aria-checked'], 'false');
  assert.match(f.info.textContent, /未能完成.*重试/);
  f.phone.setPush = save;
  await f.toggle.onclick();
  assert.equal(f.toggle.attrs['aria-checked'], 'true');
  assert.equal(f.log.filter(entry => entry === 'permission').length, 1);
  f.phone.setPush = async () => { throw Error('disconnected'); };
  await f.toggle.onclick();
  assert.equal(f.toggle.attrs['aria-checked'], 'true');
  assert.ok(f.manager.stored);
  assert.match(f.info.textContent, /重试/);
});

test('existing subscriptions reconcile without prompting, notification clicks expose no payload and revocation clears alerts', async () => {
  const f = fixture();
  f.win.Notification.permission = 'granted';
  await f.manager.subscribe({ applicationServerKey: bytes });
  f.pwa.sync({ enabled: true, key });
  await settle();
  assert.deepEqual(f.log.slice(2), [['setPush', payload, key, true]]);
  f.workers.emit('message', { data: { type: 'approve' } });
  f.workers.emit('message', { data: { type: 'dot-notification-open', action: 'approve', text: 'private' } });
  f.pwa.revoked();
  await settle();
  assert.deepEqual(f.log.slice(3), [['open'], 'unsubscribe', 'close']);
  blocked(f, /连接电脑/);
});

test('a late subscription cannot attach to a different computer after disconnect', async () => {
  const f = fixture();
  f.win.Notification.permission = 'granted';
  f.pwa.sync({ enabled: false, key });
  await settle();
  let complete;
  const subscribe = f.manager.subscribe.bind(f.manager);
  f.manager.subscribe = options => new Promise(resolve => { complete = () => resolve(subscribe(options)); });
  const click = f.toggle.onclick();
  await settle();
  f.pwa.sync(null);
  complete();
  await click;
  assert.equal(f.manager.stored, null);
  assert.equal(f.log.at(-1), 'unsubscribe');
  assert.ok(!f.log.some(entry => entry[0] === 'setPush'));
  blocked(f, /连接电脑/);
});

test('an expired subscription requires explicit re-enablement, even with an existing permission grant', async () => {
  const f = fixture();
  f.win.Notification.permission = 'granted';
  f.pwa.sync({ enabled: true, key });
  await settle();
  assert.deepEqual(f.log.slice(1), [['setPush', null]]);
  assert.equal(f.toggle.attrs['aria-checked'], 'false');
  assert.match(f.info.textContent, /失效.*重新开启/);
  await f.toggle.onclick();
  assert.deepEqual(f.log.at(-1), ['setPush', payload, key]);
  assert.equal(f.toggle.attrs['aria-checked'], 'true');
});

test('unpairing before worker readiness still removes the local subscription and dismisses notifications', async () => {
  let activate;
  const ready = new Promise(resolve => { activate = resolve; });
  const f = fixture({ worker: { ready } });
  await f.manager.subscribe({ applicationServerKey: bytes });
  f.pwa.revoked();
  await settle();
  activate(f.sw);
  await settle();
  assert.equal(f.manager.stored, null);
  assert.deepEqual(f.log.slice(2), ['unsubscribe', 'close']);
  blocked(f, /连接电脑/);
});

test('unsupported windows and ordinary iOS tabs never clear an enabled desktop subscription', async () => {
  for (const options of [
    { navigator: { userAgent: 'iPhone' } },
    { window: { PushManager: undefined } },
    { window: { Notification: undefined } },
  ]) {
    const f = fixture(options);
    f.pwa.sync({ enabled: true, key });
    await settle();
    blocked(f, /主屏幕|不支持推送/);
    assert.equal(f.toggle.attrs['aria-checked'], 'true');
    assert.deepEqual(f.log.slice(1), []);
  }
});

test('Edge Android explains system shortcut permissions without triggering the unrelated app-details path', async () => {
  let attempts = 0;
  const f = fixture({ navigator:{userAgent:'Android Mobile EdgA/130.0', install(){ attempts++; }} });
  await f.buttons[0].onclick();
  assert.equal(attempts,0);
  assert.match(f.el('pwa-guide').textContent,/Edge.*添加到手机/);
  assert.equal(f.el('pwa-edge').hidden,false);
  assert.equal(f.el('pwa-native').hidden,true);
  const offer = () => f.win.emit('beforeinstallprompt',{
    preventDefault(){}, async prompt(){ attempts++; }, userChoice:Promise.resolve({outcome:'accepted'})
  });
  offer();
  assert.equal(f.el('pwa-native').hidden,false);
  assert.equal(attempts,0);
  await f.el('pwa-native').onclick();
  assert.equal(attempts,1);
  f.win.emit('appinstalled');
  await f.buttons[1].onclick();
  assert.equal(f.el('pwa-help').open,true);
  offer();
  await f.el('pwa-native').onclick();
  assert.equal(attempts,2);
});

test('interrupted installation gives a visible recovery action and does not suppress later prompts', async () => {
  const f=fixture({navigator:{async install(){throw new DOMException('cancel','AbortError');}}});
  await f.buttons[0].onclick();
  assert.equal(f.el('pwa-help').open,true);
  assert.match(f.el('pwa-install-result').textContent,/中止.*重试/);
  assert.equal(f.el('pwa-native').hidden,false);
});

test('missing push offer never asserts an upgrade is needed; recheck can restore permission controls', async () => {
  const f = fixture({navigator:{userAgent:'Android Mobile EdgA/140.0'}});
  await settle();
  let checks=0;
  f.phone.checkPush=async()=>{ checks++; f.pwa.sync({enabled:false,key},'1.12.24');return true; };
  f.pwa.sync({});
  blocked(f,/没有返回通知能力.*完全退出/);
  assert.doesNotMatch(f.info.textContent,/请将.*更新/);
  assert.equal(f.el('push-check').hidden,false);
  assert.match(f.el('push-version').textContent,/未报告版本/);
  await f.el('push-check').onclick();
  assert.equal(checks,1);
  assert.equal(f.toggle.attrs['aria-disabled'],'false');
  assert.match(f.el('push-version').textContent,/1\.12\.24/);
  assert.equal(f.el('push-check').hidden,true);
  assert.ok(!f.log.includes('permission'));
  await f.toggle.onclick();
  assert.equal(f.toggle.attrs['aria-checked'],'true');
});

test('storage error, missing runtime key and blocked site permission are distinct',async()=>{
  const f=fixture({navigator:{userAgent:'Android EdgA/140.0'}});
  await settle();
  f.pwa.sync({error:true},'1.12.24');
  blocked(f,/无法读取通知设置/);
  f.pwa.sync({},'1.12.24');
  blocked(f,/通知服务未就绪/);
  f.win.Notification.permission='denied';
  f.pwa.sync({key,enabled:false},'1.12.24');
  blocked(f,/Edge.*网站设置/);
});

test('a deferred push offer shows loading instead of asking for a plugin update',async()=>{
  const f=fixture();
  f.phone.checkPush=async()=>true;
  await settle();
  f.pwa.sync({pending:true,id:'initial'},'1.12.30');
  blocked(f,/正在读取电脑上的通知设置/);
  assert.equal(f.el('push-check').hidden,true);
  await f.toggle.onclick();
  assert(!f.log.includes('permission'));
  f.pwa.sync({key,enabled:false},'1.12.30');
  assert.equal(f.toggle.attrs['aria-disabled'],'false');
});
