import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { liveFeed, visibleAnswer } from '../plugins/cloud-dot/live.mjs';

function fixture(t, mobile = false) {
  const frames = [];
  const feed = liveFeed({
    threadId:'selected',
    emit: value => frames.push(value),
    safeText: value => value.replace(/secret-\w+/g,'[hidden]'),
    ownInput: id => id === 'local',
    ownTurn: () => mobile,
    historyIds: ['old']
  });
  t.after(feed.close);
  const send = (method, params = {}, id) => feed.receive({
    method, id, params:{ threadId:'selected', turnId:'current', ...params }
  });
  const start = (item, params) => send('item/started',{item,...params});
  const end = item => send('item/completed',{item});
  const agent = {id:'msg_3', type:'agentMessage', phase:'final_answer', text:''};
  const append = (delta, props) => send('item/agentMessage/delta',{itemId:agent.id,delta,...props});
  const finish = () => send('turn/completed',{turn:{id:'current',status:'completed'}});
  return {feed,frames,send,start,end,agent,append,finish};
}

test('visible stream is coalesced, continues a resumed prefix, and never consumes unrelated deltas',async t=>{
  const {frames,start,end,agent,append,finish} = fixture(t);
  start({...agent,text:'已有'});
  for (let i=0;i<40;i++) append('字');
  append('other',{threadId:'another'});
  append('other',{turnId:'other'});
  append('other',{itemId:'other'});
  await wait(90);
  assert.equal(frames.length,1);
  const text='已有'+'字'.repeat(40);
  assert.equal(frames[0].delta,text);
  append('，完成');
  await wait(90);
  assert.equal(frames[1].offset,text.length);
  assert.equal(frames[1].delta,'，完成');
  end({...agent,text:text+'，完成'});
  finish();
  await wait(80);
  assert.equal(frames.length,3);
  assert.equal(frames[2].type,'desktop_end');
});

test('unknown and non-public items never stream tool output, approvals or reasoning',async t=>{
  const {frames,start,end,agent,send,append} = fixture(t);
  append('private');
  start({type:'reasoning', id:'r', text:'private'});
  send('item/reasoning/textDelta',{delta:'private'});
  send('item/commandExecution/requestApproval',{command:'private'},0);
  for (const extra of [{phase:'commentary'},{phase:'partial_answer'},{delivery:'async'},
    {hidden:true},{moderation:{moderated:true}},{moderation:{display:{mode:'hide'}}},
    {moderation:{display:{mode:'block'}}},{moderation:{display:{}}}]) {
    const item = {...agent,...extra,text:'private'};
    assert.equal(visibleAnswer(item),false);
    start(item);
    append('private');
    end(item);
    await wait(65);
  }
  assert.doesNotMatch(JSON.stringify(frames),/private/);
});

test('changes are redacted before deltas are computed and an item hidden at completion is withdrawn',async t=>{
  const {frames,start,end,agent,append} = fixture(t);
  start(agent);
  append('hello secret-');
  append('dontshow');
  await wait(90);
  append('more');
  await wait(90);
  end({...agent,text:'private',moderation:{display:{mode:'block'}}});
  await wait(90);
  assert.equal(frames[0].delta,'hello [hidden]');
  assert.doesNotMatch(JSON.stringify(frames),/private|dontshow|more/);
  assert.equal(frames.at(-1).offset,0);
  assert.equal(frames.at(-1).delta,'');
});

test('only desktop input is echoed; mobile turns finalize via the one authoritative reply', async t=>{
  const {frames,start,end,agent,finish,feed} = fixture(t,true);
  start(agent);
  const user={type:'userMessage',id:'new',clientId:'desktop'};
  end({...user,id:'old'});
  end({...user,id:'mobile',clientId:'local'});
  end(user);
  end(user);
  finish();
  feed.close();
  await wait(80);
  assert.deepEqual(frames.map(x=>x.type),['desktop_input']);
});

test('command and patch updates stay inspectable but raw tool output is never a live frame', async t=>{
  const {frames,send,start,end} = fixture(t);
  const cmd={id:'cmd',type:'commandExecution',command:'git status',cwd:'/workspace'};
  start(cmd);
  await wait(85);
  end({...cmd,status:'completed',aggregatedOutput:'private'});
  start({id:'patch',type:'fileChange',changes:[]});
  send('item/fileChange/patchUpdated',{itemId:'patch',changes:[{path:'a.js',kind:{type:'update'},diff:'-a\n+b'}]});
  await wait(85);
  assert.equal(frames[0].actions[0].status,'running');
  assert.equal(frames[1].actions[0].status,'completed');
  assert.equal(frames[1].actions[1].changes[0].diff,'-a\n+b');
  assert.doesNotMatch(JSON.stringify(frames),/private/);
});
