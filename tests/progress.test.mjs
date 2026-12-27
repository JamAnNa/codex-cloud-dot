import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import { liveFeed } from '../plugins/cloud-dot/live.mjs';
import { publicProgress } from '../plugins/cloud-dot/progress.mjs';

const clean = text => text.replace(/secret-[a-z]+/g,'[redacted]');
const summary = { type:'reasoning', id:'rs_1', summary:[] };
const publicNote = {type:'agentMessage', id:'msg_1', phase:'commentary', text:'执行检查'};
const delta = 'item/reasoning/summaryTextDelta';

function fixture(t, initial) {
  const frames = [];
  const feed = liveFeed({threadId:'a',safeText:clean,ownInput:()=>false,ownTurn:()=>false,
    progress:true,initial,emit:event=>frames.push(event)});
  t.after(feed.close);
  const send = (method, params) => feed.receive({method,params:{threadId:'a',turnId:'turn',...params}});
  return {frames,send};
}

test('readable summary segments and commentary keep a separate stream from the final answer', async t=>{
  const {frames,send} = fixture(t);
  send('item/started',{item:summary});
  send(delta,{itemId:summary.id,summaryIndex:0,delta:'开始'});
  send(delta,{itemId:summary.id,summaryIndex:0,delta:'检查'});
  send(delta,{itemId:summary.id,summaryIndex:1,delta:'读取示例'});
  await delay(85);
  assert.equal(frames[0].progress[0].text,'开始检查\n\n读取示例');
  assert.equal(frames[0].delta,'');
  send('item/completed',{item:{...summary,summary:['检查完成']}});
  send('item/started',{item:publicNote});
  send('item/agentMessage/delta',{itemId:publicNote.id,delta:'中'});
  await delay(85);
  assert.equal(frames.at(-1).progress.at(-1).text,'执行检查中');
  send('item/completed',{item:publicNote});
  send('item/completed',{item:{type:'agentMessage',id:'msg_2',phase:'partial_answer',text:'阶段结果'}});
  send('item/completed',{item:{type:'agentMessage',id:'msg_3',phase:'final_answer',text:'答复'}});
  send('turn/completed',{turn:{id:'turn',status:'completed'}});
  const final=frames.at(-1);
  assert.deepEqual(final.progress.map(p=>[p.kind,p.text]),[
    ['summary','检查完成'], ['commentary','执行检查'], ['partial','阶段结果']
  ]);
  assert.deepEqual(final.turn.items.map(x=>x.text),['答复']);
});

test('an active history seed precedes the resumed item; changes replace the plan rather than duplicating it', async t=>{
  const log = publicProgress(clean);
  log.item(publicNote);
  const {frames,send} = fixture(t,{turnId:'turn',log});
  send('item/started',{item:{...summary,summary:['已开始']}});
  send(delta,{itemId:summary.id,summaryIndex:0,delta:'测试'});
  for (const status of ['pending','inProgress','completed']) {
    send('turn/plan/updated',{plan:[{step:'测试',status}]});
  }
  await delay(85);
  const entries=frames.at(-1).progress;
  assert.deepEqual(entries.map(x=>x.kind),['commentary','summary','plan']);
  assert.equal(entries[1].text,'已开始测试');
  assert.deepEqual(entries[2].steps,[{step:'测试',status:'completed'}]);
});

test('private fields, hidden items, stale deltas, control messages and raw tool output never enter progress',async t=>{
  const {frames,send} = fixture(t);
  send('item/started',{item:{...summary,content:['private'],text:'private',encryptedContent:'private'}});
  send('item/reasoning/textDelta',{itemId:summary.id,delta:'private'});
  for (const extra of [{threadId:'other'}, {turnId:'other'}, {itemId:'other'}, {summaryIndex:-1}]) {
    send(delta,{itemId:summary.id,summaryIndex:0,delta:'private',...extra});
  }
  send(delta,{itemId:summary.id,summaryIndex:0,delta:'secret-'});
  send(delta,{itemId:summary.id,summaryIndex:0,delta:'sensitive'});
  await delay(85);
  assert.equal(frames.at(-1).progress[0].text,'[redacted]');
  send('item/completed',{item:{...summary,summary:['private'],moderation:{display:{mode:'hide'}}}});
  for (const meta of [{hidden:true},{delivery:'async'},{visible:false},{moderation:{moderated:true}}]) {
    send('item/completed',{item:{...publicNote,...meta,text:'private'}});
  }
  send('item/completed',{item:{type:'toolOutput',id:'tool',text:'private'}});
  await delay(85);
  assert.deepEqual(frames.at(-1).progress,[]);
  assert.doesNotMatch(JSON.stringify(frames),/private|sensitive/);
});

test('bounded progress keeps recent items and marks truncation',()=>{
  const log=publicProgress(clean);
  for (let index=0;index<100;index++) log.item({...publicNote,id:String(index),text:'长内容'.repeat(900)});
  const rows=log.snapshot();
  assert.ok(Buffer.byteLength(JSON.stringify(rows))<=11000);
  assert.equal(rows[0].truncated,true);
  assert.ok(rows.length>0);
});
