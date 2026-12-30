import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { generateKeys } from '../plugins/cloud-dot/push-sender.mjs';
import { screenshot } from './fixture-image.mjs';
import { mkdtemp, copyFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { startPairing } from '../plugins/cloud-dot/pairing.mjs';
import { normalizeRelayOrigin } from '../plugins/cloud-dot/relay-settings.mjs';
import { connect, seal, openFrame, secret, credentials, parseInvite } from '../plugins/cloud-dot/link.mjs';
import WebSocket from '../plugins/cloud-dot/vendor/ws/wrapper.mjs';
import { decodeQR } from './decode-qr.mjs';

const testOrigin = 'https://dot.example.com';

const root = await mkdtemp(join(tmpdir(), 'cloud-dot-mobile-'));
await copyFile(new URL('../web/phone.mjs',import.meta.url), join(root,'phone.mjs'));
await copyFile(new URL('../plugins/cloud-dot/link.mjs',import.meta.url), join(root,'link.mjs'));
const {createPhone} = await import(pathToFileURL(join(root,'phone.mjs')));
await unlink(join(root,'phone.mjs'));
await unlink(join(root,'link.mjs'));
await rmdir(root);

async function until(fn, label) {
  const end = Date.now()+12000;
  while (!fn()) {
    if (Date.now() > end) throw Error('timed out: '+label);
    await wait(40);
  }
}

test('room, role and integrity are checked without revealing user input', async () => {
  const token = secret();
  const identity = await credentials(token);
  assert.equal(identity.key.extractable, false);
  assert.ok(identity.room !== token);
  const payload={type:'message',text:'synthetic-private-test'};
  const frame=await seal(identity,'phone',payload);
  assert.equal(Buffer.from(frame).includes(payload.text),false);
  assert.deepEqual(await openFrame(identity,'phone',frame),payload);
  await assert.rejects(openFrame(identity,'desktop',frame));
  await assert.rejects(openFrame(await credentials(secret()),'phone',frame));
  frame[17]^=1;
  await assert.rejects(openFrame(identity,'phone',frame));
});

test('scanner accepts only a complete versioned invitation and does not echo invalid input',async()=>{
  const origin=testOrigin;
  const token=secret();
  const invite='cloud-dot:pair:v1:'+token;
  let view;
  let opened=0;
  const phone=createPhone({origin,ui:{render:v=>{view=v;}},store:{get:async()=>null},
    socket:()=>{opened++;throw Error('no network');}});
  await phone.init();
  assert.equal(view.phase,'unpaired');
  assert.ok(parseInvite(invite)===token);
  for (const value of [
    '123456',origin+'/#pair='+token,'http://127.0.0.1/#grant='+token,token,
    invite.slice(0,-1),invite+'x',invite.replace(':v1:',':v2:'),'<'+invite+'>'
  ]) {
    assert.throws(()=>parseInvite(value));
    await phone.pair(value);
    assert.equal(view.phase,'error');
    assert.ok(!view.detail.includes(token));
    assert.match(view.detail,/二维码/);
  }
  assert.equal(opened,0);
});

// Mirror relay/room.go in memory. Both sides still exchange encrypted frames
// and run their real join, challenge, reconnect and revoke handlers.
function localRelay() {
  const peers=new Set();
  function presence(ws,online) { ws.onmessage({data:JSON.stringify({type:'peer',online})}); }
  return url=>{
    assert.equal(url, testOrigin.replace('https:', 'wss:') + '/ws');
    let remote;
    const ws={
      readyState:0,
      send(data){
        if(typeof data!=='string')return remote?.onmessage({data});
        const {role,room}=JSON.parse(data);
        ws.role=role;
        ws.room=room;
        remote=[...peers].find(peer=>peer.room===room&&peer.role!==role);
        peers.add(ws);
        presence(ws,!!remote);
        if(remote){remote.peer(ws);presence(remote,true);}
      },
      peer(next){remote=next;},
      close(){
        if(ws.readyState===3)return;
        ws.readyState=3;
        peers.delete(ws);
        if(remote){remote.peer(null);presence(remote,false);}
        ws.onclose({code:1000});
      }
    };
    queueMicrotask(()=>{if(!ws.readyState){ws.readyState=1;ws.onopen();}});
    return ws;
  };
}

// Restore the same synthetic device on both ends. Only the catalog is mocked,
// so selecting a thread, sending a turn and reconnecting exercise both peers.
async function pairedThreads(t, {live = false, startA = true, trace = false, push} = {}) {
  const wire = localRelay(), setupFrames = [], handshake = {};
  function relay(url) {
    const ws = wire(url);
    if (trace) {
      const send = ws.send;
      ws.send = data => {
        if (trace && typeof data !== 'string') setupFrames.push([ws.role, data]);
        return send(data);
      };
    }
    return ws;
  }
  const rows = ['A', 'B'].map(title => ({id:randomUUID(), title, cwd:'/fixture', updatedAt:1}));
  const [a, b] = rows.map(row => row.id);
  const calls = [], messages = [], watches = [], history = [], previews = [];
  const restored = {bindingId:randomUUID(), identity:'fixture', secret:secret(), relayOrigin:testOrigin};
  const desktop = await startPairing(null, {
    origin:testOrigin, socket:relay, restored,
    pushSender: push && (async (_, __, kind) => {
      push.received.push(kind);
      return 'sent';
    }),
    store:{isCurrent:async id => !push?.revoked && id === restored.bindingId,
      ...push && {
        readPush:async () => { if (push.onRead) await push.onRead(); if (push.unavailable) throw Error('device_store_unavailable'); return push.record; },
        writePush:async (id,record) => { push.record=structuredClone(record);return true; },
        clearPush:async () => { push.record=null;return true; }
      }},
    createCatalog:() => ({
      identity:async () => restored.identity,
      list:async () => ({threads:rows}),
      get:async id => rows.find(row => row.id === id),
      async history(threadId, {actions}) {
        history.push({threadId, actions});
        return {messages:[]};
      },
      watch(threadId, publish) {
        const watch = {threadId, publish, stopped:false};
        watches.push(watch);
        return () => { watch.stopped = true; };
      },
      send(threadId, text, options) {
        return new Promise((resolve, reject) => calls.push({threadId, text, options, resolve, reject}));
      },
      close() {}
    })
  });
  let session = {identity:await credentials(restored.secret), scope:'device-v1', lastThread:a};
  const store = {get:async () => structuredClone(session), put:async data => {session = structuredClone(data);}, remove:async()=>{session=null;}};
  let phone, socket, view, active, catalog, approval;
  const ui = {
    render(next) { view = next; },
    setThread(next) { active = next.thread?.id; },
    setCatalog(next) { catalog = next; },
    clearMessages() { messages.length = 0; },
    addMessage(message) { messages.push(message); },
    prependMessages(page) { messages.unshift(...page); },
    updateMessage(id, state) {
      const message = messages.find(item => item.id === id);
      if (message) message.state = state;
    },
    showApproval(data) { approval = data; }, hideApproval() { approval = null; }, toast() {}
  };
  if (live) ui.live = snapshot => previews.push(structuredClone(snapshot));
  t.after(() => {phone?.suspend(); desktop.close();});
  async function open() {
    phone = createPhone({origin:testOrigin, ui, store, socket:url => socket = relay(url),
      onPush:push && ((state,version)=>{push.state=state;push.version=version;push.events?.push(state);}), foreground:() => push?.visible
    });
    await phone.init();
  }
  async function reconnect(reload) {
    if (reload) {
      phone.suspend();
      ui.clearMessages();
      active = catalog = view = null;
      await open();
    } else {
      socket.close();
      await until(() => view.phase === 'offline', 'phone disconnected');
    }
    await until(() => view.phase === 'online' && !view.navigating && view.working, 'resumed A in progress');
  }
  async function submit(target, text) {
    assert.equal(active, target);
    assert.equal(view.canSend, true);
    const index = calls.length;
    assert.equal(phone.submit(text), true);
    await until(() => calls.length > index, 'catalog received ' + text);
    assert.equal(calls[index].threadId, target);
    assert.equal(calls[index].text, text);
    assert.equal(view.working, true);
    assert.equal(view.canSend, false); // No steer handle was offered.
    return calls[index];
  }
  async function select(target) {
    assert.equal(phone.select(target), true);
    await until(() => active === target && !view.navigating, 'selected thread');
  }
  async function sendB() {
    await select(b);
    assert.equal(view.working, false);
    return submit(b, 'request B');
  }
  async function finishB(turn) {
    turn.resolve('reply B');
    await until(() => view.canSend && !view.working, 'completed B');
    assert.equal(active, b);
    assert.deepEqual(messages.map(m => m.text), ['request B', 'reply B']);
    assert.deepEqual(calls.map(c => [c.threadId, c.text]), [[a, 'request A'], [b, 'request B']]);
  }
  await open();
  await until(() => active === a && view.canSend, 'restored A');
  trace = false;
  for (const [role, frame] of setupFrames) {
    const data = await openFrame(session.identity, role, frame);
    if (data.type === 'hello' || data.type === 'ready') handshake[data.type] = data.live;
  }
  const first = startA ? await submit(a, 'request A') : null;
  return {
    failA:() => first.reject(Object.assign(Error('thread_in_use'), {code:'thread_in_use'})),
    replyA:() => first.resolve('reply A'),
    sendB, finishB, reconnect, messages, calls, first, a, b, select, watches, history, handshake, previews,
    get preview() { return previews.at(-1); },
    get phone() { return phone; },
    get approval() { return approval; },
    get view() { return view; },
    async checkBusyB() {
      // Round-trip a catalog query after A settles to drain earlier responses
      // on the ordered link, including an ignored reply or failure.
      assert.equal(phone.search('B'), true);
      await until(() => catalog?.query === 'B' && !catalog.loading, 'catalog after A settled');
      assert.equal(active, b);
      assert.deepEqual(messages.map(m => m.text), ['request B']);
      assert.doesNotMatch(messages[0].state, /占用|未投递|已送达/);
      assert.equal(view.working, true);
      assert.equal(view.canSend, false);
      assert.equal(phone.submit('duplicate B'), false);
    }
  };
}

function fakeSubscription() {
  return {endpoint:'https://fcm.googleapis.com/fcm/send/fixture-only',
    keys:{p256dh:generateKeys().publicKey, auth:randomBytes(16).toString('base64url')}};
}

test('the connected process reports its version and can renew its push offer without resetting a task',async t=>{
  const push={received:[],unavailable:true,record:null};
  const pair=await pairedThreads(t,{push});
  assert.match(push.version,/^\d+\.\d+\.\d+$/);
  assert.deepEqual(push.state,{error:true});
  assert.equal(pair.view.working,true);
  push.unavailable=false;
  assert.equal(await pair.phone.checkPush(),true);
  assert.ok(push.state.key);
  const key=push.state.key;
  assert.equal(push.state.enabled,false);
  assert.equal(push.record,null);
  await pair.phone.setPush(fakeSubscription(),key);
  assert.equal(await pair.phone.checkPush(),true);
  assert.deepEqual(push.state,{key,enabled:true});
  assert.equal(pair.view.working,true);
  assert.equal(pair.calls.length,1);
  await pair.phone.setPush(null);
  pair.replyA();
  await until(()=>!pair.view.working,'original task completed after recheck');
});

test('explicit opt-in, closing the phone, approval and completion use only two fixed notification kinds',async t=>{
  const push={received:[],record:null,visible:false};
  const pair=await pairedThreads(t,{push});
  assert.equal(push.state.enabled,false);
  assert.equal(push.record,null);
  const key=push.state.key;
  assert.ok(key);
  assert.deepEqual(Object.keys(push.state).sort(),['enabled','key']);
  await assert.rejects(pair.phone.setPush(fakeSubscription(),'other-key'));
  await assert.rejects(pair.phone.setPush({endpoint:'bad'},key));
  assert.equal(push.record,null);
  await pair.phone.setPush(fakeSubscription(),key);
  assert.equal(push.record.keys.publicKey,key);
  assert.notEqual(push.record.keys.privateKey,key);
  pair.phone.suspend();
  const control=new AbortController();
  const review=pair.first.options.onApproval({kind:'command',command:'never include this text'},control.signal);
  await until(()=>push.received.length>0,'offline approval notification');
  control.abort();
  await assert.rejects(review);
  pair.replyA();
  await until(()=>push.received.length===2,'offline task completion notification');
  assert.deepEqual(push.received,['approval','completed']);
});

test('foreground receipt suppresses push and opt-out removes the device subscription',async t=>{
  const push={received:[],record:null,visible:true};
  const pair=await pairedThreads(t,{push});
  await pair.phone.setPush(fakeSubscription(),push.state.key);
  pair.replyA();
  await until(()=>!pair.view.working,'received reply');
  await wait(2100);
  assert.deepEqual(push.received,[]);
  await pair.phone.setPush(null);
  assert.equal(push.record,null);
});

const fixtureActions = [
  {id:'cmd', kind:'command', status:'completed', command:'Get-Location', cwd:'/fixture'},
  {id:'edit', kind:'file', status:'completed', changes:[
    {path:'demo.md', kind:'update', diff:'@@ -1 +1 @@\n-before\n+after'}
  ]}
];

for (const live of [false, true]) {
  test('hello and ready negotiate live=' + live + ' from the phone UI capability', async t => {
    const pair = await pairedThreads(t, {live, trace:true});
    assert.deepEqual(pair.handshake, {hello:live, ready:live});
    assert.deepEqual(pair.watches.map(w => w.threadId), live ? [pair.a] : []);
    assert.deepEqual(pair.history, [{threadId:pair.a, actions:live}]);
    assert.equal(pair.first.options.actions, live);
    pair.first.resolve({text:'final', actions:fixtureActions});
    await until(() => !pair.view.working, 'reply after capability negotiation');
    assert.deepEqual(pair.messages.at(-1).actions, live ? fixtureActions : undefined);
  });
}

test('public progress survives a live preview, the mobile reply and desktop history without mixing with the answer', async t => {
  const pair = await pairedThreads(t, {live:true});
  assert.equal(pair.first.options.progress,true);
  const [{publish}]=pair.watches;
  const turnId=randomUUID();
  const progress=[{id:'p1',kind:'summary',text:'检查示例'}];
  await publish({type:'live',turnId,stage:'thinking',offset:0,delta:'',progress});
  await until(()=>pair.preview?.progress?.length,'public progress delivered');
  await publish({type:'live',turnId,stage:'writing',offset:0,delta:'答复'});
  await until(()=>pair.preview?.text==='答复','reply started');
  assert.deepEqual(pair.preview.progress,progress);
  pair.first.resolve({text:'最终答复',progress});
  await until(()=>!pair.view.working,'terminal progress');
  assert.deepEqual(pair.messages.at(-1).progress,progress);
  assert.equal(pair.messages.at(-1).text,'最终答复');
  const message={side:'computer',text:'电脑答复',progress};
  await publish({type:'desktop_end',turnId:randomUUID(),message,status:'completed'});
  await until(()=>pair.messages.at(-1)?.text===message.text,'desktop result');
  assert.deepEqual(pair.messages.at(-1),message);
});

test('a desktop turn streams suffixes and delivers one input and one final reply with actions', async t => {
  const pair = await pairedThreads(t, {live:true, startA:false});
  const [{publish}] = pair.watches;
  const turnId = randomUUID();
  const input = {side:'me', text:'电脑发送的消息'};
  const reply = {side:'computer', text:'电脑最终答复', actions:fixtureActions};
  await publish({type:'desktop_input', turnId, message:input, status:'inProgress'});
  await until(() => pair.messages.length === 1, 'desktop input before output');
  assert.deepEqual(pair.messages, [input]);
  const prefix = '正在整理📄';
  await publish({type:'live', turnId, stage:'writing', offset:0, delta:prefix, actions:fixtureActions});
  await until(() => pair.preview?.text === prefix, 'first live fragment');
  assert.equal(pair.view.live, true);
  await publish({type:'live', turnId, stage:'finishing', offset:prefix.length, delta:'，即将完成'});
  await until(() => pair.preview?.stage === 'finishing', 'second live fragment');
  assert.deepEqual(pair.preview, {turnId, stage:'finishing', text:prefix + '，即将完成', actions:fixtureActions});
  assert.deepEqual(pair.messages, [input]);
  await publish({type:'desktop_end', turnId, message:reply, status:'completed'});
  await until(() => !pair.view.live, 'desktop final replaced preview');
  assert.equal(pair.preview, null);
  assert.deepEqual(pair.messages, [input, reply]);
  assert.equal(pair.calls.length, 0);
});

test('switching threads stops the watcher and rejects delayed events even after selecting A again', async t => {
  const pair = await pairedThreads(t, {live:true, startA:false});
  const [old] = pair.watches;
  const turnId = randomUUID();
  const frame = {type:'live', turnId, stage:'writing', offset:0, delta:'old A'};
  await old.publish(frame);
  await until(() => pair.preview?.text === frame.delta, 'A preview');
  for (const [threadId, text] of [[pair.b, 'new B'], [pair.a, 'new A']]) {
    await pair.select(threadId);
    assert.equal(pair.preview, null);
    assert.equal(pair.view.live, false);
    const current = pair.watches.at(-1);
    assert.deepEqual(pair.watches.filter(w => !w.stopped).map(w => w.threadId), [threadId]);
    assert.equal(old.stopped, true);
    const index = pair.previews.length;
    // Replay a callback already queued before cleanup. The new frame is also
    // a barrier on the ordered channel for all preceding stale packets.
    await old.publish(frame);
    await old.publish({type:'desktop_input', turnId, message:{side:'me', text:'stale input'}, status:'inProgress'});
    await old.publish({type:'desktop_end', turnId, message:{side:'computer', text:'stale reply'}, status:'completed'});
    await current.publish({...frame, turnId:randomUUID(), delta:text});
    await until(() => pair.preview?.text === text, 'current subscription');
    assert.deepEqual(pair.previews.slice(index).filter(Boolean).map(p => p.text), [text]);
    assert.deepEqual(pair.messages, []);
  }
});

for (const completed of [true, false]) {
  test('a mobile ' + (completed ? 'reply' : 'failure') + ' clears its live preview without a duplicate', async t => {
    const pair = await pairedThreads(t, {live:true});
    const [{publish}] = pair.watches;
    const running = [{...fixtureActions[0], status:'running'}];
    await publish({type:'live', turnId:randomUUID(), stage:'command', offset:0, delta:'partial', actions:running});
    await until(() => pair.view.live, 'mobile preview');
    assert.deepEqual(pair.preview.actions, running);
    assert.equal(pair.view.working, true);
    if (completed) pair.first.resolve({text:'mobile final', actions:fixtureActions});
    else pair.first.reject(Object.assign(Error('interrupted'), {code:'interrupted'}));
    await until(() => pair.view.canSend && !pair.view.working, 'mobile terminal event');
    assert.equal(pair.view.live, false);
    assert.equal(pair.preview, null);
    assert.deepEqual(pair.messages.map(m => m.text), completed ? ['request A', 'mobile final'] : ['request A']);
    if (completed) assert.deepEqual(pair.messages[1].actions, fixtureActions);
    else assert.match(pair.messages[0].state, /中断/);
  });
}

test('thread_in_use on A allows an immediate send to B without retrying A', async t => {
  const pair = await pairedThreads(t);
  pair.failA();
  await until(() => !pair.view.working, 'A rejected');
  assert.match(pair.messages[0].state, /占用.*未投递/);
  await pair.finishB(await pair.sendB());
});

for (const result of ['reply', 'failure']) {
  test('a late ' + result + ' on A cannot change messages or release a pending B', async t => {
    const pair = await pairedThreads(t);
    const turn = await pair.sendB();
    if (result === 'reply') pair.replyA();
    else pair.failA();
    await pair.checkBusyB();
    await pair.finishB(turn);
  });
}

for (const reload of [false, true]) {
  test('A failing after ' + (reload ? 'page reload' : 'reconnect') + ' cannot lock B', async t => {
    const pair = await pairedThreads(t);
    await pair.reconnect(reload);
    pair.failA();
    await until(() => !pair.view.working && !pair.view.navigating, 'A released after reconnect');
    await pair.finishB(await pair.sendB());
  });
}

test('a follow-up is sent exactly once to its original turn, including an image', async t => {
  const pair = await pairedThreads(t);
  const { phone, first, messages, calls } = pair;
  const inputs = [];
  assert.equal(first.options.allowSteer, true);
  first.options.onSteerReady(async (text, image) => inputs.push({text, image}));
  await until(() => pair.view.appending, 'steering enabled');
  const picture = screenshot();
  assert.equal(phone.submit('add this', picture), true);
  assert.equal(phone.submit('duplicate'), false);
  await until(() => pair.view.canSend && messages[1].state.includes('已追加'), 'append confirmed');
  assert.deepEqual(inputs, [{text:'add this', image:picture}]);
  assert.equal(calls.length, 1);
  pair.replyA();
  await until(() => !pair.view.working, 'turn completed');
  assert.deepEqual(messages.map(m => m.text), ['request A','add this','reply A']);
});

test('rejected steering cannot open a new turn or block another thread', async t => {
  const pair = await pairedThreads(t);
  pair.first.options.onSteerReady(async () => { throw Object.assign(Error(), {code:'steer_failed'}); });
  await until(() => pair.view.appending, 'steer available');
  assert.equal(pair.phone.submit('late'), true);
  await until(() => pair.view.canSend && pair.messages[1].state.includes('未能追加'), 'steer failed');
  assert.equal(pair.calls.length, 1);
  const b = await pair.sendB();
  pair.replyA();
  await pair.finishB(b);
});

test('background approvals stay on the originating thread and do not block foreground decisions', async t => {
  const pair = await pairedThreads(t);
  const {phone, first} = pair;
  const b = await pair.sendB();
  const ask = (call, command) => call.options.onApproval({kind:'command', command}, call.options.signal);
  const aDecision = ask(first, 'action A');
  await until(() => pair.view.activity.get(pair.a) === '待审批', 'A awaiting approval');
  assert.ok(!pair.approval);
  const bDecision = ask(b, 'action B');
  await until(() => pair.approval?.command === 'action B', 'only B approval shown');
  const oldId = pair.approval.id;
  await phone.decide(oldId, 'decline');
  assert.equal(await bDecision, 'decline');
  await pair.finishB(b);
  assert.equal(phone.select(pair.a), true);
  await until(() => pair.approval?.command === 'action A', 'restored A approval');
  await phone.decide(oldId, 'accept');
  await phone.decide(pair.approval.id, 'decline');
  assert.equal(await aDecision, 'decline');
  pair.replyA();
  await until(() => !pair.view.working, 'approval released');
});

test('a legacy busy reconnect consumes navigation failures separately from the final failure', async t => {
  const identity = await credentials(secret());
  const thread = randomUUID(), challenge = randomUUID(), socket = localRelay();
  let client, view, list, selected;
  const send = data => peer.send({ ...data, client, challenge });
  const peer = connect({
    role:'desktop', identity, socket, url:testOrigin.replace('https:', 'wss:') + '/ws',
    onPeer: present => present && peer.send({type:'challenge',challenge}),
    onError() {},
    async onData(packet) {
      client = packet.client;
      if (packet.type === 'hello') {
        await send({type:'ready',scope:'device-v1',active:thread,busy:true});
      } else if (packet.type === 'catalog') {
        await send({type:'failed',id:packet.id,reason:'list_changed'});
      } else if (packet.type === 'select') {
        await send({type:'result',id:packet.id,thread:{id:thread},messages:[],more:false});
      }
    }
  });
  const phone = createPhone({origin:testOrigin,socket,
    store:{get:async()=>({identity,scope:'device-v1',lastThread:thread})},
    ui:{ render:v=>{view=v;},setCatalog:v=>{list=v;},setThread:v=>{selected=v.thread;},
      clearMessages(){},hideApproval(){},toast(){} }
  });
  t.after(() => {phone.suspend();peer.close();});
  await phone.init();
  await until(() => list?.error, 'catalog failure');
  assert.equal(view.working, true);
  await send({type:'failed',id:randomUUID(),reason:'thread_in_use'});
  await until(() => selected?.id === thread && view.canSend, 'legacy failure released');
  assert.equal(view.working, false);
});

test('scan GIF, verify, select a thread, exchange, approve once, reconnect and revoke', {timeout:55000},async()=>{
  let bound, selected, prompts=0, accepted=0, view, socket, session, approval, catalog, active;
  const thread=randomUUID();
  const messages=[];
  const snapshot=screenshot(), handle=randomUUID();
  let imageReads=0;
  let binding;
  const pcStore={async isCurrent(id){return binding?.bindingId===id;},
    async save(record){binding=record;},async remove(){binding=null;}};
  const row={id:thread,title:'Fixture',cwd:'/fixture',updatedAt:1};
  const createCatalog=()=>({identity:async()=>'fixture', get:async()=>row, list:async()=>({threads:[row]}),
    close(){},history:async()=>({messages:[]}),
    async image(target,id) {
      imageReads++;
      if(target!==thread || id!==handle) throw Error('Not in this thread');
      return snapshot;
    },
    async send(target,text,{onApproval,signal,image}){
    if (image) {
      assert.ok(target===thread && image===snapshot);
      assert.equal(text,'');
      return {text:'[测试](https://example.org)',images:[{id:handle,alt:'合成截图'}]};
    }
    bound=target; prompts++;
    assert.equal(text,'中文合成消息\nhello');
    const action=await onApproval({kind:'command', command:'Get-Location', cwd:'fixture'},signal);
    selected=action;accepted++;
    return '模拟回复 '+action;
  }});
  const live=process.env.DOT_LIVE_TEST==='1';
  let origin=testOrigin;
  if (live) {
    const value=process.env.DOT_ORIGIN?.trim();
    const message='Set DOT_ORIGIN to the HTTPS origin of your relay for DOT_LIVE_TEST=1';
    assert.ok(/^https:\/\//i.test(value), message);
    try { origin=normalizeRelayOrigin(value); }
    catch { assert.fail(message); }
  }
  const relay=live?url=>new WebSocket(url,{origin}):localRelay();
  const desktop=await startPairing(null,{origin,store:pcStore,createCatalog,socket:live?undefined:relay});
  const store={put:async v=>{session=structuredClone(v);},get:async()=>structuredClone(session),
    remove:async()=>{session=null;}};
  const ui={render:v=>{view=v;},updateMessage(){},addMessage:m=>messages.push(m),toast(){},
    setCatalog:v=>{catalog=v;},setThread:v=>{active=v.thread;},
    showApproval:v=>{approval=v;},hideApproval:()=>{approval=null;},clearMessages(){}};
  const phone=createPhone({origin,ui,store,socket:url=>socket=relay(url)});
  try {
    await until(()=>desktop.state().phase==='offering','relay desktop join');
    const invite=await desktop.control({action:'status'});
    assert.ok(!('url' in desktop) && !('url' in invite) && !('link' in invite));
    await phone.init();
    await phone.pair(decodeQR(invite.qr));
    await until(()=>!!view?.code,'pair challenge');
    assert.ok(!desktop.state().qr && desktop.state().code===view.code);
    assert.equal(phone.submit('must not send'),false);
    await assert.rejects(desktop.control({action:'approve',code:'000000'}));
    assert.equal(prompts,0);
    assert.equal((await desktop.control({action:'approve',code:view.code})).phase,'paired');
    assert.equal(binding.relayOrigin,origin);
    await until(()=>catalog?.threads.some(t=>t.id===thread),'catalog');
    assert.ok(!view.canSend && !active);
    assert.equal(phone.submit('must select first'),false);
    assert.equal(phone.select(thread),true);
    await until(()=>view.canSend && active?.id===thread,'selection');
    assert.equal(session.lastThread,thread);
    assert.equal(session.identity.key.extractable,false);
    assert.equal(view.device,true);
    assert.equal(session.expiresAt,undefined);
    assert.equal(desktop.state().expiresAt,null);
    assert.ok(!desktop.state().qr && !desktop.state().code);
    for (const choice of ['decline','accept']) {
      assert.equal(phone.submit('中文合成消息\nhello'),true);
      assert.equal(phone.submit('duplicate'),false);
      await until(()=>approval,'approval card');
      const id=approval.id;
      if (choice === 'decline') {
        socket.close();
        await until(()=>!approval && view.phase==='offline','offline hides approval');
        assert.equal(accepted,0);
        await until(()=>approval?.id===id,'pending approval after reconnect');
        assert.equal(accepted,0);
      }
      await phone.decide(randomUUID(),'accept');
      await phone.decide(id,choice);
      await phone.decide(id,'accept');
      await until(()=>view.canSend,'receipt');
      assert.equal(selected,choice);assert.equal(bound,thread);
      assert.equal(messages.at(-1).text,'模拟回复 '+choice);
      assert.equal(approval,null);
      socket.close();
      await until(()=>!view.canSend,'lost');
      await until(()=>view.canSend,'reconnected');
    }
    assert.equal(prompts,2);
    assert.equal(accepted,2);
    assert.equal(view.images,true);
    assert.ok(snapshot.length>65536);
    assert.equal(phone.submit('',snapshot),true);
    await until(()=>view.canSend,'image reply');
    assert.equal(messages.at(-1).images?.[0].id,handle);
    assert.equal(messages.at(-1).text,'[测试](https://example.org)');
    assert.equal(imageReads,0);
    const [first,second]=await Promise.all([phone.loadImage(handle),phone.loadImage(handle)]);
    assert.ok(first===snapshot && second===snapshot);
    assert.equal(imageReads,1);
    await assert.rejects(phone.loadImage(randomUUID()),/图片/);
    await phone.disconnect();
    await until(()=>desktop.state().phase==='closed','revocation');
    assert.ok(session===null && binding===null);
  } finally {
    phone.suspend();desktop.close();
  }
});

test('a slow project list does not block resuming the current thread',async t=>{
  const identity=await credentials(secret()),socket=localRelay();
  const challenge=randomUUID(),thread=randomUUID(),order=[];
  let client,selected,releaseList;
  const blocked=new Promise(resolve=>{releaseList=resolve});
  const send=data=>peer.send({...data,client,challenge});
  const peer=connect({
    role:'desktop',identity,socket,url:testOrigin.replace('https:', 'wss:')+'/ws',
    onPeer:present=>present&&peer.send({type:'challenge',challenge}),
    onError(){},
    async onData(packet){
      client=packet.client;
      if(packet.type==='hello')return send({type:'ready',scope:'device-v1',perThread:true,tasks:[],live:true});
      order.push(packet.type);
      if(packet.type==='catalog')await blocked;
      if(packet.type==='select')await send({type:'result',id:packet.id,thread:{id:thread},messages:[],more:false});
    }
  });
  const phone=createPhone({origin:testOrigin,socket,
    store:{get:async()=>({identity,scope:'device-v1',lastThread:thread})},
    ui:{render(){},setThread(v){selected=v.thread;},clearMessages(){},hideApproval(){},toast(){}}
  });
  t.after(()=>{releaseList();phone.suspend();peer.close()});
  await phone.init();
  await until(()=>order.includes('catalog'),'catalog request');
  assert.deepEqual(order.slice(0,2),['select','catalog']);
  await until(()=>selected?.id===thread,'history before catalog result');
});

test('blocked notification storage never delays live chat or approvals and foreground receipts survive it', async t=>{
  const gate=Promise.withResolvers();
  t.after(()=>gate.resolve());
  const push={received:[],events:[],visible:true,record:{keys:generateKeys(),subscription:fakeSubscription()},onRead:()=>gate.promise};
  const pair=await pairedThreads(t,{push,live:true});
  assert.equal(push.state.pending,true);
  assert.equal(await pair.phone.checkPush(),false);
  const signal=new AbortController();
  const decision=pair.first.options.onApproval({kind:'command',command:'fixture'},signal.signal);
  await until(()=>pair.approval,'approval while storage pending');
  await pair.phone.decide(pair.approval.id,'accept');
  assert.equal(await decision,'accept');
  pair.replyA();
  await until(()=>!pair.view.working,'reply while storage pending');
  assert.equal(push.state.pending,true);
  gate.resolve();
  await until(()=>push.state?.key,'offer returned');
  assert.equal(push.state.enabled,true);
  assert.equal(push.state.key,push.record.keys.publicKey);
  assert.equal(pair.history.length,1);
  await wait(1950);
  assert.deepEqual(push.received,[]);
});

test('a background completion while authorization loads still notifies once after opt-in is confirmed',async t=>{
  const gate=Promise.withResolvers();
  t.after(()=>gate.resolve());
  const push={received:[],record:{keys:generateKeys(),subscription:fakeSubscription()},onRead:()=>gate.promise};
  const pair=await pairedThreads(t,{push});
  pair.replyA();
  await until(()=>!pair.view.working,'completion before push');
  await wait(1900);
  assert.deepEqual(push.received,[]);
  gate.resolve();
  await until(()=>push.received.length,'delayed background push');
  assert.deepEqual(push.received,['completed']);
});

test('a late offer cannot leak into a reconnected phone or reset the current thread',async t=>{
  const gate=Promise.withResolvers();
  t.after(()=>gate.resolve());
  const push={received:[],events:[],record:{keys:generateKeys(),subscription:fakeSubscription()},onRead:()=>gate.promise};
  const pair=await pairedThreads(t,{push});
  const previous=push.state.id;
  await pair.reconnect(true);
  assert(push.state.pending);
  assert.notEqual(push.state.id,previous);
  gate.resolve();
  await until(()=>push.state?.key,'new session push offer');
  assert.equal(push.events.filter(state=>state?.key).length,1);
  assert.equal(pair.history.length,2);
  pair.replyA();
});

test('background push reconciliation does not block selection or sending a follow-up',async t=>{
  const push={received:[],record:{keys:generateKeys(),subscription:fakeSubscription()}};
  const pair=await pairedThreads(t,{push});
  const gate=Promise.withResolvers();
  t.after(()=>gate.resolve());
  push.onRead=()=>gate.promise;
  const refreshing=pair.phone.setPush(push.record.subscription,push.state.key,true);
  const turn=await pair.sendB();
  await pair.finishB(turn);
  gate.resolve();
  await refreshing;
  pair.replyA();
});

test('old phone hello still gets the complete push offer in ready',async t=>{
  const socket=localRelay(),saved={bindingId:randomUUID(),identity:'fixture',secret:secret(),relayOrigin:testOrigin};
  const record={keys:generateKeys(),subscription:fakeSubscription()};
  const desktop=await startPairing(null,{origin:testOrigin,restored:saved,socket,store:{
    isCurrent:async()=>true,readPush:async()=>record,writePush:async()=>false,clearPush:async()=>false
  },createCatalog:()=>({identity:async()=>saved.identity,close(){}})});
  let ready;
  const phone=connect({role:'phone',socket,url:'wss://dot.example.com/ws',identity:await credentials(saved.secret),
    onPeer:()=>{},onError:()=>{},onData:packet=>{
      if(packet.type==='challenge')return phone.send({type:'hello',challenge:packet.challenge,client:randomUUID(),scope:'device-v1',push:true,perThread:true});
      if(packet.type==='ready')ready=packet;
    }});
  t.after(()=>{phone.close();desktop.close()});
  await until(()=>ready,'legacy hello');
  assert.deepEqual(ready.push,{enabled:true,key:record.keys.publicKey});
});

test('revoked binding cannot receive a deferred offer or a background notification',async t=>{
  const gate=Promise.withResolvers();
  t.after(()=>gate.resolve());
  const push={received:[],events:[],record:{keys:generateKeys(),subscription:fakeSubscription()},onRead:()=>gate.promise};
  const pair=await pairedThreads(t,{push});
  assert(push.state?.pending);
  pair.replyA();
  await until(()=>!pair.view.working,'early completion');
  push.revoked=true;
  gate.resolve();
  await until(()=>!pair.view.paired,'revoked while reading the push record');
  assert(!push.events.some(s=>s?.key));
  assert.deepEqual(push.received,[]);
});

test('deferred storage error does not interrupt the task and can be checked again',async t=>{
  const gate=Promise.withResolvers();
  t.after(()=>gate.resolve());
  const push={received:[],events:[],unavailable:true,onRead:()=>gate.promise};
  const pair=await pairedThreads(t,{push});
  assert(push.state?.pending);
  gate.resolve();
  await until(()=>push.state?.error,'deferred push failure');
  assert.equal(pair.view.working,true);
  push.unavailable=false;
  assert.equal(await pair.phone.checkPush(),true);
  assert(push.state.key);
  assert.equal(push.state.enabled,false);
  assert.equal(pair.history.length,1);
  pair.replyA();
});
