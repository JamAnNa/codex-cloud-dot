"""Opt-in end-to-end test. The relay gets only random rooms and encrypted fixture messages."""
import os
from pathlib import Path
import subprocess
from queue import Queue
from shutil import copyfile
from tempfile import TemporaryDirectory
from threading import Thread

from fixture import ROOT, PLUGIN, app_server, check, install, wait_host
from verify_conversation import private_home
from verify_threads import start, finish, synthetic_provider

PROBE = r"""
import {setTimeout as wait} from 'node:timers/promises';
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
const {createPhone}=await import(process.env.MOBILE_MODULE);
const {default: WS}=await import(process.env.TEST_WS);
const address = new URL(process.env.PAIR_TEST);
const [a,b] = JSON.parse(process.env.TEST_IDS);
const origin='https://dot.edai.work';
const replies = createInterface({input: process.stdin})[Symbol.asyncIterator]();
let saved, state, catalog, selected, messages = [];
const store = {
  get:async()=>structuredClone(saved),put:async x=>{saved=structuredClone(x)},remove:async()=>{saved=null}
};
const ui={
  render(v){state=v},setCatalog(c){catalog=c},setThread(s){selected=s},
  addMessage(m){messages.push(m)},clearMessages(){messages=[]},prependMessages(m){messages.unshift(...m)},
  updateMessage(){},hideApproval(){},toast(){},
};
const init=()=>createPhone({origin,ui,store,socket:url=>new WS(url,{origin})});
async function until(test, label){
  const deadline=Date.now()+18000;
  while(!test()) {
    if(Date.now()>=deadline)throw Error('timeout: '+label);
    await wait(60);
  }
}
async function control(action,code){
  const response=await fetch(address.origin+'/control',{method:'POST',headers:{
    authorization:'Bearer '+address.hash.slice(7),origin:address.origin,
    'content-type':'application/json'},body:JSON.stringify({action,code})});
  assert.equal(response.status,200);
  return response.json();
}
let app=init();
try{
  let offer;
  for(let i=0;i<50;i++){
    offer=await control('status');
    if(offer.phase==='offering')break;
    await wait(250);
  }
  assert.equal(offer.scope,'device-v1');
  await app.init(offer.link);
  await until(()=>state.code,'code');
  assert.ok((await control('status')).code===state.code);
  const approval=await control('approve',state.code);
  assert.equal(approval.expiresAt,null);
  await until(()=>state.canSend&&catalog?.projects.length===2,'two projects');
  assert.ok(state.device && selected.thread.id===a);
  assert.equal(saved.expiresAt,undefined);
  assert.equal(messages.at(-1).text,'fixture reply 1');
  assert.equal(app.select(b),true);
  await until(()=>state.canSend&&selected.thread.id===b,'switch');
  assert.equal(messages[0].text,'second project');
  const project=selected.thread.projectId;
  assert.ok(app.create(project));
  await until(()=>state.canSend&&selected.thread.id!==b,'create');
  const fresh=selected.thread.id;
  assert.ok(fresh!==a&&selected.thread.projectId===project);
  assert.equal(messages.length,0);
  assert.ok(app.submit('from paired mobile'));
  await until(()=>state.canSend&&messages.at(-1)?.text==='fixture reply 3','reply');
  await until(()=>!catalog.loading,'refreshed');
  assert.ok(catalog.threads.some(t=>t.id===fresh));
  app.suspend();
  console.log('restart');
  await replies.next();
  state=null; selected=null; catalog=null;
  const before=Date.now;
  Date.now=()=>before()+400*86400000;
  app=init();
  await app.init();
  Date.now=before;
  await until(()=>state?.canSend&&selected?.thread?.id===fresh,'restore without scanning');
  assert.ok(messages.some(x=>x.text==='from paired mobile'));
  console.log('restored');
  await replies.next();
  await until(()=>saved===null&&!state.paired,'revoked on computer');
  console.log('revoked');
}finally{app.suspend();process.stdin.destroy()}
"""


def main():
    check(os.environ.get("DOT_LIVE_TEST") == "1", "Set DOT_LIVE_TEST=1 for the public relay test")
    with synthetic_provider(pause_third=False) as (port, _, _), install(
        port, private_home=private_home
    ) as setup, TemporaryDirectory(prefix="dot-web-") as stage:
        _, options, home = setup
        copyfile(ROOT / "web/phone.mjs", Path(stage) / "phone.mjs")
        copyfile(PLUGIN / "link.mjs", Path(stage) / "link.mjs")

        def tool(client, thread, name):
            data = client.request("mcpServer/tool/call", threadId=thread, server="cloud_dot",
                                  tool=name, arguments={"confirm": True})
            check(not data.get("isError"), "Unexpected plugin refusal")
            return data["structuredContent"]

        inbox = Queue()
        phone = None
        try:
            with app_server(*setup) as desktop:
                first = desktop.new_thread(ephemeral=False)
                finish(desktop, first, start(desktop, first, "first project"))
                other = home.parent / "second"
                other.mkdir()
                second = desktop.request("thread/start", cwd=str(other), sandbox="read-only")["thread"]["id"]
                finish(desktop, second, start(desktop, second, "second project"))
                wait_host(setup, True)
                start_pair = tool(desktop, first, "cloud_dot_pair")
                env = dict(options["env"], MOBILE_MODULE=(Path(stage) / "phone.mjs").as_uri(),
                           TEST_WS=(PLUGIN / "vendor/ws/wrapper.mjs").as_uri(),
                           TEST_IDS=f'["{first}","{second}"]', PAIR_TEST=start_pair["localPage"])
                phone = subprocess.Popen(["node", "--input-type=module", "-e", PROBE],
                                         cwd=options["cwd"], env=env, encoding="utf8",
                                         stdin=subprocess.PIPE, stdout=subprocess.PIPE)

                def listen():
                    for line in phone.stdout:
                        inbox.put(line.strip())
                    inbox.put("exit")

                Thread(target=listen, daemon=True).start()
                check(inbox.get(timeout=80) == "restart", "Device navigation failed")
                print("Single scan, two projects, history and new conversation delivered", flush=True)
            wait_host(setup, False)
            with app_server(*setup) as restarted:
                other_thread = restarted.new_thread()
                wait_host(setup, True)
                phone.stdin.write("continue\n")
                phone.stdin.flush()
                check(inbox.get(timeout=40) == "restored", "Persistent device pairing failed")
                print("New connector and new phone instance resumed without an expiry", flush=True)
                tool(restarted, other_thread, "cloud_dot_unpair")
                phone.stdin.write("continue\n")
                phone.stdin.flush()
                check(inbox.get(timeout=30) == "revoked", "Revocation failed")
                check(phone.wait(timeout=10) == 0, "Phone test failed")
                print("Revoked across conversations and cleared mobile binding")
            wait_host(setup, False)
        finally:
            if phone and phone.poll() is None:
                phone.terminate()
                phone.wait(timeout=5)


if __name__ == "__main__":
    main()
