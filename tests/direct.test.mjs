import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { connect, credentials, openFrame, secret, seal } from '../plugins/cloud-dot/link.mjs';
import { startPairing } from '../plugins/cloud-dot/pairing.mjs';

const origin = 'https://dot.example.com';
const url = 'wss://dot.example.com/ws';
const other = role => role === 'desktop' ? 'phone' : 'desktop';
async function until(condition) {
  const deadline = Date.now() + 6000;
  while (!condition()) {
    if (Date.now() > deadline) throw Error('condition timed out: ' + condition);
    await delay(5);
  }
}

function wire() {
  const peers = {}, native = {}, relayFrames = [], peerFrames = [], signals = [];
  const bus = { peers, native, relayFrames, peerFrames, signals, activated:[] };
  const presence = (socket, online) => socket.onmessage({data:JSON.stringify({type:'peer',online})});
  bus.socket = endpoint => {
    assert.equal(endpoint, url);
    const ws = {
      readyState:0, bufferedAmount:0,
      send(data) {
        if (typeof data === 'string') {
          const hello = JSON.parse(data);
          assert.deepEqual(Object.keys(hello).sort(), ['role','room','type']);
          ws.role = hello.role;
          peers[ws.role] = ws;
          const remote = peers[other(ws.role)];
          presence(ws, !!remote);
          if (remote) presence(remote, true);
          return;
        }
        const remote = peers[other(ws.role)];
        relayFrames.push([ws.role,data]);
        if (remote) remote.onmessage({data});
      },
      close() {
        if (ws.readyState === 3) return;
        ws.readyState = 3;
        delete peers[ws.role];
        const remote = peers[other(ws.role)];
        if (remote) presence(remote,false);
        ws.onclose({code:1000});
      }
    };
    queueMicrotask(() => { if (!ws.readyState) { ws.readyState=1; ws.onopen(); } });
    return ws;
  };
  bus.adapter = opts => {
    assert.equal(opts.origin, origin);
    assert.equal('key' in opts || 'identity' in opts, false);
    native[opts.role] = opts;
    return {
      get bufferedAmount() { return bus.bufferedAmount || 0; },
      send(data) {
        peerFrames.push([opts.role,data]);
        const remote = native[other(opts.role)];
        const forward = () => remote.onFrame(data);
        if (bus.route) return bus.route(opts.role,forward,data);
        queueMicrotask(forward);
      },
      receiveSignal(payload) { signals.push([opts.role,payload]); },
      setActive(value) { if (value) bus.activated.push(opts.role); },
      close() {}
    };
  };
  bus.open = async () => {
    await until(() => native.phone && native.desktop);
    native.phone.onOpen();
    native.desktop.onOpen();
  };
  return bus;
}

async function linked(t, overrides = {}) {
  const bus = wire();
  const identity = await credentials(secret());
  const context = { challenge:randomUUID(), client:randomUUID() };
  const got = {phone:[],desktop:[]}, online = {}, links = {};
  for (const role of ['desktop','phone']) {
    links[role] = connect({url, role, identity, socket:bus.socket,
      directRetryMs: overrides.retryMs,
      direct: overrides[role] ? opts => overrides[role](opts,bus) : bus.adapter,
      onPeer: value => {online[role] = value;},
      onData: data => { got[role].push(data); },
      onError: reason => { throw Error(reason); }
    });
  }
  t.after(() => {links.phone.close();links.desktop.close();});
  await until(() => online.desktop && online.phone);
  for (const role of ['desktop','phone']) links[role].enableDirect(context);
  bus.connected = async () => {
    await bus.open();
    await until(() => links.phone.direct && links.desktop.direct);
  };
  return Object.assign(bus, {identity, context, got, ...links});
}

test('signaling stays encrypted on relay while direct frames bypass it', async t => {
  const bus = await linked(t);
  await bus.connected();
  const info = {ephemeral:'fixture-temporary-key'};
  await bus.native.desktop.sendSignal(info);
  await until(() => bus.signals.length === 1);
  assert.deepEqual(bus.signals,[['phone',info]]);
  const count = bus.relayFrames.length;
  await bus.phone.send({type:'message',text:'fixture-private-turn'});
  await until(() => bus.got.desktop.length === 1);
  assert.equal(bus.relayFrames.length,count);
  for (const [role,frame] of [...bus.relayFrames,...bus.peerFrames]) {
    assert.equal(Buffer.from(frame).includes('fixture-'),false);
    assert.equal(frame.length <= 65536,true);
    const packet=await openFrame(bus.identity,role,frame);
    assert.equal(packet.challenge,bus.context.challenge);
    assert.equal(packet.client,bus.context.client);
  }
  const stale = await seal(bus.identity,'phone',{...bus.context,round:1,client:randomUUID(),
    type:'path_control',kind:'signal',payload:{bad:true}});
  bus.peers.phone.send(stale);
  await bus.phone.send({type:'message',text:'next'});
  await until(() => bus.got.desktop.length === 2);
  assert.equal(bus.signals.length,1);
});

test('slow native startup queues early signaling without holding up relay traffic', async t => {
  let initialize;
  const bus = await linked(t,{desktop:(options,wire) => new Promise(resolve => {
    initialize=()=>resolve(wire.adapter(options));
  })});
  await until(() => initialize && bus.native.phone);
  await bus.native.phone.sendSignal({kind:'early'});
  await bus.phone.send({type:'catalog'});
  await until(() => bus.got.desktop.length === 1);
  assert.deepEqual(bus.signals,[]);
  initialize();
  await until(() => bus.signals.length === 1);
  assert.deepEqual(bus.signals,[['desktop',{kind:'early'}]]);
  await bus.connected();
  await bus.desktop.send({type:'result'});
  await until(() => bus.got.phone.length === 1);
});

test('crossed direct frames and a lost ACK still deliver tasks and decisions once in order', async t => {
  const bus = await linked(t);
  await bus.connected();
  const held=[];
  bus.route=(role,forward) => { if(role==='phone')held.push(forward); };
  await bus.phone.send({type:'message',seq:2});
  await bus.phone.send({type:'decision',seq:3});
  await held[1]();
  assert.equal(bus.got.desktop.length,0);
  await held[0]();
  await held[1]();
  bus.native.phone.onClose();
  await bus.phone.send({type:'steer',seq:4});
  await until(() => bus.got.desktop.length===3);
  await held[0]();
  assert.deepEqual(bus.got.desktop.map(d=>d.seq),[2,3,4]);
  assert.equal(bus.phone.direct,false);
  assert.equal(bus.desktop.direct,false);
});

test('a direct write failure recovers an image midway without splitting the envelope', async t => {
  const bus=await linked(t);
  await bus.connected();
  let i=0;
  bus.route=(role,forward) => {
    if(role==='desktop' && ++i===3) throw Error('closed');
    queueMicrotask(forward);
  };
  const data={type:'image_result',image:'data:image/png;base64,'+'A'.repeat(300000),id:randomUUID()};
  await Promise.all([bus.desktop.send(data),bus.desktop.send({type:'reply'})]);
  await until(()=>bus.got.phone.length===2);
  const [{transfer,bytes,...assembled},reply]=bus.got.phone;
  assert.equal(transfer.length,36);
  assert.equal(bytes,data.image.length);
  assert.deepEqual(assembled,data);
  assert.deepEqual(reply,{type:'reply'});
  assert.equal(i,3);
});

test('direct writes honor buffered bytes and stalled ACKs trigger fallback', async t => {
  const bus=await linked(t);
  await bus.connected();
  bus.bufferedAmount=600000;
  bus.route=()=>{};
  const sent=bus.phone.send({type:'decision'});
  await delay(45);
  assert.equal(bus.peerFrames.length,0);
  bus.bufferedAmount=0;
  await sent;
  await until(()=>bus.got.desktop.length===1);
  assert.equal(bus.phone.direct,false);
  assert.equal(bus.got.desktop[0].type,'decision');
});

test('a new peer never inherits old unconfirmed commands', async t => {
  const bus=await linked(t);
  await bus.connected();
  let old;
  bus.route=(role,forward)=>{old=forward;};
  await bus.phone.send({type:'message',id:'uncertain'});
  bus.phone.close();
  await until(()=>bus.native.desktop.signal.aborted);
  await old();
  assert.deepEqual(bus.got.desktop,[]);
  assert.equal(bus.native.phone.signal.aborted,true);
});

test('an unavailable helper leaves the old channel usable', async t => {
  const bus=await linked(t,{desktop:async()=>{throw Error('helper unavailable');}});
  await bus.phone.send({type:'message',id:'relay'});
  await until(()=>bus.got.desktop.length===1);
  assert.deepEqual(bus.got.desktop,[{type:'message',id:'relay'}]);
  assert.equal(bus.phone.direct,false);
});

test('both peers must be ready and failed attempts retry without changing app session', async t => {
  const bus=await linked(t,{retryMs:100});
  await until(()=>bus.native.phone && bus.native.desktop);
  const {phone,desktop}=bus.native;
  phone.onOpen();
  await bus.phone.send({type:'message',id:'before'});
  await until(()=>bus.got.desktop.length===1);
  assert.deepEqual(bus.activated,[]);
  desktop.onOpen();
  await until(()=>bus.phone.direct && bus.desktop.direct);
  assert.deepEqual([...bus.activated].sort(),['desktop','phone']);
  await bus.phone.send({type:'message',id:'during'});
  await until(()=>bus.got.desktop.length===2);
  phone.onClose();
  await until(()=>!bus.phone.direct && !bus.desktop.direct);
  await bus.phone.send({type:'message',id:'between'});
  await until(()=>bus.native.phone!==phone && bus.native.desktop!==desktop);
  await bus.connected();
  assert.equal(bus.activated.length,4);
  assert.equal(bus.native.phone.client,phone.client);
  assert.equal(bus.native.phone.challenge,phone.challenge);
  desktop.onClose();
  await desktop.sendSignal({kind:'stale'});
  await bus.phone.send({type:'message',id:'after'});
  await until(()=>bus.got.desktop.length===4);
  assert.deepEqual(bus.got.desktop.map(d=>d.id),['before','during','between','after']);
  assert.equal(bus.phone.direct,true);
  assert.deepEqual(bus.signals,[]);
});

test('the full legacy payload budget remains available when direct metadata cannot fit', async t => {
  const bus=await linked(t);
  await bus.connected();
  const packet={type:'reply',text:''};
  packet.text='x'.repeat(65508-JSON.stringify(packet).length);
  await bus.desktop.send(packet);
  await until(()=>bus.got.phone.length===1);
  assert.equal(bus.got.phone[0].text.length,packet.text.length);
  assert.equal(bus.desktop.direct,false);
});

test('bounded early signaling fails back cleanly when startup stalls', async t => {
  let finish;
  const bus=await linked(t,{desktop:(opts,wire)=>new Promise(resolve=>{finish=()=>resolve(wire.adapter(opts));})});
  await until(()=>bus.native.phone && finish);
  for(let i=0;i<14;i++) await bus.native.phone.sendSignal({i});
  await until(()=>bus.native.phone.signal.aborted);
  finish();
  await bus.phone.send({type:'message',id:'fallback'});
  await until(()=>bus.got.desktop.length===1);
  assert.deepEqual(bus.signals,[]);
});

async function phoneModule() {
  const link = new URL('../plugins/cloud-dot/link.mjs',import.meta.url);
  const source=(await readFile(new URL('../web/phone.mjs',import.meta.url),'utf8')).replace("'./link.mjs'",JSON.stringify(link.href));
  return import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
}

test('a restored device pair negotiates direct only after ready and falls back without a second turn', async t => {
  const {createPhone}=await phoneModule();
  const bus=wire(), id=randomUUID(), thread={id,title:'One',cwd:'/tmp',updatedAt:1};
  const restored={bindingId:randomUUID(),identity:'fixture',secret:secret(),relayOrigin:origin};
  const calls=[],replies=[];
  const desktop=await startPairing(null,{
    origin,socket:bus.socket,restored,direct:bus.adapter,
    store:{isCurrent:async key=>key===restored.bindingId},
    createCatalog:()=>({
      identity:async()=>restored.identity, list:async()=>({threads:[thread]}),
      get:async()=>thread,history:async()=>({messages:[]}),close(){},
      send:async(threadId,text)=>{calls.push([threadId,text]);return {text:'done'};}
    })
  });
  let selected,phase;
  const ui={render(v){phase=v.phase;},setThread(v){selected=v.thread?.id;},setCatalog(){},clearMessages(){},
    hideApproval(){},prependMessages(){},addMessage(m){if(m.side==='computer')replies.push(m.text);},
    updateMessage(){},toast(){}};
  const phone=createPhone({origin,ui,socket:bus.socket,direct:bus.adapter,
    store:{get:async()=>({identity:await credentials(restored.secret),scope:'device-v1',lastThread:id}),put:async()=>{}}});
  t.after(()=>{phone.suspend();desktop.close();});
  await phone.init();
  await until(()=>phase==='online' && selected===id);
  await bus.open();
  await until(()=>bus.activated.length===2);
  bus.route=(role,forward)=>{if(role==='phone'){queueMicrotask(forward);bus.native.phone.onClose();}else queueMicrotask(forward);};
  assert.equal(phone.submit('one command'),true);
  await until(()=>replies.length===1);
  assert.deepEqual(calls,[[id,'one command']]);
  assert.ok(bus.peerFrames.some(([role])=>role==='phone'));
});

test('ordinary web clients never request native transport or use an injected page global', async t => {
  const {createPhone}=await phoneModule();
  const bus=wire(), identity=await credentials(secret()), challenge=randomUUID();
  let hello, attempts=0;
  const page={location:{origin},CloudDotDirect:{connect(){attempts++;}}};
  page.top=page;
  const original=globalThis.window;
  globalThis.window=page;
  t.after(()=>{if (original===undefined) delete globalThis.window; else globalThis.window=original;});
  const desktop=connect({role:'desktop',url,identity,socket:bus.socket,onPeer:present=>{
    if(present)return desktop.send({type:'challenge',challenge});
  },onData:packet=>{hello=packet;},onError:assert.fail});
  const ui={render(){},hideApproval(){}};
  const phone=createPhone({origin,ui,socket:bus.socket,store:{
    get:async()=>({identity,scope:'device-v1'})
  }});
  t.after(()=>{phone.suspend();desktop.close();});
  await phone.init();
  await until(()=>hello);
  assert.equal(hello.type,'hello');
  assert.equal(Object.hasOwn(hello,'direct'),false);
  assert.equal(attempts,0);
});
