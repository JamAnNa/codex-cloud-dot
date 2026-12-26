import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, copyFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { startPairing } from '../plugins/cloud-dot/pairing.mjs';
import { seal, openFrame, secret, credentials, parseInvite } from '../plugins/cloud-dot/link.mjs';
import WebSocket from '../plugins/cloud-dot/vendor/ws/wrapper.mjs';

const origin = 'https://dot.edai.work';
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
  assert.notEqual(identity.room, token);
  assert.throws(()=>parseInvite('https://untrusted.invalid/#pair='+token,origin));
  const payload={type:'message',text:'synthetic-private-test'};
  const frame=await seal(identity,'phone',payload);
  assert.equal(Buffer.from(frame).includes(payload.text),false);
  assert.deepEqual(await openFrame(identity,'phone',frame),payload);
  await assert.rejects(openFrame(identity,'desktop',frame));
  await assert.rejects(openFrame(await credentials(secret()),'phone',frame));
  frame[17]^=1;
  await assert.rejects(openFrame(identity,'phone',frame));
});

test('manual invite distinguishes desktop links, check digits and truncated or foreign links',async()=>{
  const token=secret();
  const link=origin+'/#pair='+token;
  let view;
  const phone=createPhone({origin,ui:{render:v=>{view=v;}},store:{},socket:()=>assert.fail('no network')});
  for (const [value,pattern] of [
    ['http://127.0.0.1:10000/#grant='+token,/电脑管理地址/],
    ['123456',/六位数字/],
    [origin+'/',/不完整/],
    [link.slice(0,-2),/不完整/],
    ['https://wrong.invalid/#pair='+token,/完整手机邀请/]
  ]) {
    await phone.pair(value,{manual:true});
    assert.equal(view.phase,'error');
    assert.equal(view.manual,true);
    assert.match(view.detail,pattern);
    assert.ok(!view.detail.includes(token));
  }
  assert.equal(parseInvite('  <'+link+'> ',origin),token);
  assert.equal(parseInvite('[邀请]('+link+')',origin),token);
});

test('pair, verify, exchange, single approval, reconnect and revoke', {skip: !process.env.DOT_LIVE_TEST, timeout:55000},async()=>{
  let bound, selected, prompts=0, accepted=0, view, socket, session, approval;
  const thread=randomUUID();
  const messages=[];
  let binding;
  const pcStore={async isCurrent(id){return binding?.bindingId===id;},
    async save(record){binding=record;},async remove(){binding=null;}};
  const row={id:thread,title:'Fixture',cwd:'/fixture',updatedAt:1};
  const createCatalog=()=>({identity:async()=>'fixture', get:async()=>row, list:async()=>({threads:[row]}),
    close(){},history:async()=>({messages:[]}),async send(target,text,{onApproval,signal}){
    bound=target; prompts++;
    assert.equal(text,'中文合成消息\nhello');
    const action=await onApproval({kind:'command', command:'Get-Location', cwd:'fixture'},signal);
    selected=action;accepted++;
    return '模拟回复 '+action;
  }});
  const desktop=await startPairing(thread,{store:pcStore,createCatalog});
  const u=new URL(desktop.url);
  const auth='Bearer '+u.hash.slice(7);
  let store={put:async v=>{session=v;},get:async()=>session,remove:async()=>{session=null;}};
  const ui={render:v=>{view=v;},updateMessage(){},addMessage:m=>messages.push(m),toast(){},
    showApproval:v=>{approval=v;},hideApproval:()=>{approval=null;},clearMessages(){}};
  const phone=createPhone({origin,ui,store,socket:url=>socket=new WebSocket(url,{origin})});
  const control=(body,authorization=auth,domain=u.origin)=>fetch(u.origin+'/control',{
    method:'POST',headers:{'content-type':'application/json',origin:domain,authorization},body:JSON.stringify(body)});
  try {
    assert.equal((await control({action:'status'},'invalid')).status,403);
    assert.equal((await control({action:'status'},auth,'https://untrusted.invalid')).status,403);
    for (const path of ['/','/style.css','/page.mjs']) assert.equal((await fetch(u.origin+path)).status,200);
    await until(()=>desktop.state().phase==='offering','relay desktop join');
    const invite=await (await control({action:'status'})).json();
    assert.ok(invite.qr.startsWith('data:image/gif'));
    await phone.init();
    await phone.pair(desktop.url,{manual:true});
    assert.equal(view.phase,'error');
    assert.match(view.detail,/电脑管理地址/);
    await phone.pair(invite.link,{manual:true});
    await until(()=>!!view?.code,'pair challenge');
    assert.equal(phone.submit('must not send'),false);
    assert.equal((await control({action:'approve',code:'000000'})).status,400);
    assert.equal(prompts,0);
    assert.equal((await control({action:'approve',code:view.code})).status,200);
    await until(()=>view.canSend,'pair');
    assert.equal(session.identity.key.extractable,false);
    assert.equal(view.device,true);
    assert.equal(session.expiresAt,undefined);
    assert.equal(desktop.state().expiresAt,null);
    assert.equal(desktop.state().link,'');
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
    await phone.disconnect();
    await until(()=>desktop.state().phase==='closed','revocation');
    assert.equal(session,null);
    assert.equal(binding,null);
  } finally {
    phone.suspend();desktop.close();
  }
});
