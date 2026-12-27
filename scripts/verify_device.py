"""Opt-in end-to-end test. The relay gets only random rooms and encrypted fixture messages."""
from contextlib import contextmanager
import json
from pathlib import Path
import subprocess
from queue import Queue
from shutil import copyfile
from tempfile import TemporaryDirectory
from threading import Thread
from time import monotonic, sleep

from fixture import ROOT, PLUGIN, VERSION, Client, app_server, check, install, wait_host
from verify_conversation import private_home
from verify_mobile import live_origin
from verify_threads import start, finish, synthetic_provider

PROBE = r"""
import {setTimeout as wait} from 'node:timers/promises';
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
const {createPhone}=await import(process.env.MOBILE_MODULE);
const {screenshot}=await import(process.env.DOT_PICTURE);
const {decodeQR}=await import(process.env.DOT_QR);
const {default: WS}=await import(process.env.TEST_WS);
const origin=process.env.DOT_ORIGIN;
const replies = createInterface({input: process.stdin})[Symbol.asyncIterator]();
const read = async()=>JSON.parse((await replies.next()).value);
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
let app=init();
try{
  await app.init();
  await app.pair(decodeQR(await read()));
  await until(()=>state.code,'code');
  // This stream is a private pipe to the synthetic desktop fixture.
  process.stdout.write(JSON.stringify({code:state.code})+'\n');
  await until(()=>state.device&&state.phase==='online'&&catalog&&!catalog.loading,'empty list');
  assert.ok(!catalog.error && !catalog.threads.length && !selected?.thread && !state.canSend);
  assert.equal(app.submit('must not send'),false);
  console.log('paired');
  const [a,b]=await read();
  assert.ok(app.search(''));
  await until(()=>catalog.projects.length===2&&!catalog.loading,'two projects');
  assert.ok(!state.canSend && !selected?.thread && app.select(a));
  await until(()=>state.canSend&&selected?.thread?.id===a,'first selection');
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
  assert.ok(saved.lastThread===fresh);
  assert.equal(messages.length,0);
  assert.ok(state.images);
  const picture=screenshot();
  assert.ok(app.submit('from paired mobile',picture));
  await until(()=>state.canSend&&messages.at(-1)?.text==='fixture reply 3','reply');
  await until(()=>!catalog.loading,'refreshed');
  assert.ok(catalog.threads.some(t=>t.id===fresh));
  app.suspend();
  console.log('restart');
  await read();
  state=null; selected=null; catalog=null;
  const before=Date.now;
  Date.now=()=>before()+400*86400000;
  app=init();
  await app.init();
  Date.now=before;
  await until(()=>state?.canSend&&selected?.thread?.id===fresh,'restore without scanning');
  const original=messages.find(x=>x.text==='from paired mobile');
  assert.ok(original?.images?.length===1 && original.images[0].id);
  const restored=await app.loadImage(original.images[0].id);
  assert.ok(restored===picture,'Attachment changed across a restart');
  console.log('restored');
  await read();
  await until(()=>saved===null&&!state.paired,'revoked on computer');
  console.log('revoked');
}finally{app.suspend();process.stdin.destroy()}
"""


@contextmanager
def connector(options):
    """Open the checkout's stdio server without requesting a thread from Codex."""
    with subprocess.Popen(["node", str(PLUGIN / "server.mjs")], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, **options) as process:
        client = Client(process, options["cwd"])
        try:
            hello = client.request("initialize", protocolVersion="2025-11-25", capabilities={},
                                   clientInfo={"name": "cloud_dot_fixture", "version": "1"})
            check(hello["serverInfo"]["version"] == VERSION, "Unexpected connector version")
            client._send({"method": "notifications/initialized", "params": {}})
            yield client
        finally:
            process.stdin.close()
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            client.reader.join(timeout=2)


def tool(client, name, **arguments):
    result = client.request("tools/call", name=name, arguments=arguments)
    check(not result.get("isError"), f"Fixture tool failed: {name}")
    if name != "cloud_dot_unpair":
        check(result.get("content") == [] and "structuredContent" not in result,
              "Panel data exposed in tool content")
    return result.get("_meta", {})


def open_panel(client, origin):
    settings = client.request("tools/call", name="cloud_dot_settings_update",
                              arguments={"set": {"relayOrigin": origin}})
    check(not settings.get("isError") and
          settings.get("structuredContent", {}).get("values", {}).get("relayOrigin") == origin,
          "Could not set the relay address for the fixture profile")
    tools = client.request("tools/list")["tools"]
    pair = next(t for t in tools if t["name"] == "cloud_dot_pair")
    uri = pair["_meta"]["ui"]["resourceUri"]
    page = client.request("resources/read", uri=uri)["contents"][0]
    check(page["mimeType"] == "text/html;profile=mcp-app" and "cloud_dot_panel_open" in page["text"],
          "Missing pairing panel resource")
    check(not tool(client, "cloud_dot_pair"), "Unexpected data in panel launcher")
    panel = tool(client, "cloud_dot_panel_open")
    token = panel["panelToken"]
    check(isinstance(token, str) and token, "Missing panel token")

    def control(action, **extra):
        return tool(client, "cloud_dot_panel_control", panelToken=token,
                    action=action, **extra)["state"]

    state = panel["state"]
    deadline = monotonic() + 20
    while state["phase"] != "offering":
        check(monotonic() < deadline, "No offer from synthetic desktop")
        sleep(0.25)
        state = control("status")
    check(state["scope"] == "device-v1" and "link" not in state and "url" not in state,
          "Unexpected pairing offer")
    return state["qr"], control


def main():
    origin = live_origin()
    with synthetic_provider(pause_third=False) as (port, _, _), install(
        port, private_home=private_home
    ) as setup, TemporaryDirectory(prefix="dot-web-") as stage:
        _, options, home = setup
        copyfile(ROOT / "web/phone.mjs", Path(stage) / "phone.mjs")
        copyfile(PLUGIN / "link.mjs", Path(stage) / "link.mjs")

        def send(value):
            phone.stdin.write(json.dumps(value) + "\n")
            phone.stdin.flush()

        inbox = Queue()
        phone = None
        try:
            check(Path(options["env"]["CODEX_HOME"]).samefile(home), "Wrong fixture home")
            with connector(options) as panel:
                qr, control = open_panel(panel, origin)
                wait_host(setup, True)
                env = dict(options["env"], DOT_ORIGIN=origin,
                           MOBILE_MODULE=(Path(stage) / "phone.mjs").as_uri(),
                           DOT_PICTURE=(ROOT / "tests/fixture-image.mjs").as_uri(),
                           DOT_QR=(ROOT / "tests/decode-qr.mjs").as_uri(),
                           TEST_WS=(PLUGIN / "vendor/ws/wrapper.mjs").as_uri())
                phone = subprocess.Popen(["node", "--input-type=module", "-e", PROBE],
                                         cwd=options["cwd"], env=env, encoding="utf8",
                                         stdin=subprocess.PIPE, stdout=subprocess.PIPE)

                def listen():
                    for line in phone.stdout:
                        inbox.put(line.strip())
                    inbox.put("exit")

                Thread(target=listen, daemon=True).start()
                send(qr)
                reply = inbox.get(timeout=30)
                check(reply != "exit", "Fixture phone could not read the synthetic QR")
                code = json.loads(reply)["code"]
                state = control("status")
                check(state["phase"] == "confirm" and code and code == state["code"],
                      "Fixture pairing comparison failed")
                approval = control("approve", code=code)
                check(approval["phase"] == "paired" and approval["expiresAt"] is None,
                      "Fixture approval failed")
                check(inbox.get(timeout=30) == "paired", "Empty account pairing failed")
                print("Scanned and paired before any conversation existed", flush=True)
                with app_server(*setup) as desktop:
                    first = desktop.new_thread(ephemeral=False)
                    finish(desktop, first, start(desktop, first, "first project"))
                    other = home.parent / "second"
                    other.mkdir()
                    second = desktop.request("thread/start", cwd=str(other),
                                             sandbox="read-only")["thread"]["id"]
                    finish(desktop, second, start(desktop, second, "second project"))
                send([first, second])
                check(inbox.get(timeout=80) == "restart", "Device navigation failed")
                print("Single scan, two projects, history and new conversation delivered", flush=True)
            wait_host(setup, False)
            with connector(options) as restarted:
                wait_host(setup, True)
                send("continue")
                check(inbox.get(timeout=40) == "restored", "Persistent device pairing failed")
                print("Restored connector, conversation and exact screenshot after restart", flush=True)
                tool(restarted, "cloud_dot_unpair", confirm=True)
                send("continue")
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
