import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { screenshot } from './fixture-image.mjs';
import { mkdtemp, copyFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { startPairing } from '../plugins/cloud-dot/pairing.mjs';
import { normalizeRelayOrigin } from '../plugins/cloud-dot/relay-settings.mjs';
import { seal, openFrame, secret, credentials, parseInvite } from '../plugins/cloud-dot/link.mjs';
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
