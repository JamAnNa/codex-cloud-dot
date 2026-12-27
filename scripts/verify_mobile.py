"""Optional encrypted round trip via the deployed relay. Disposable Codex home and synthetic model."""
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from shutil import copyfile
from subprocess import run

from fixture import ROOT, PLUGIN, check
from verify_approval import approval_thread

PROBE = r"""
import {setTimeout as wait} from 'node:timers/promises';
import {relative} from 'node:path';
const {startPairing}=await import(process.env.DOT_PAIRING);
const {createCatalog}=await import(process.env.DOT_CLIENT);
const {deviceStore}=await import(process.env.DOT_STORE);
const {createPhone}=await import(process.env.DOT_PHONE);
const {decodeQR}=await import(process.env.DOT_QR);
const {default:WS}=await import(process.env.DOT_WS);
const origin=process.env.DOT_ORIGIN;
const thread=process.env.DOT_THREAD;
const store=deviceStore(process.env.CODEX_HOME);
const pc=await startPairing(null,{origin,createCatalog,store});
let view, catalog, selected, approval, answer;
const app=createPhone({origin,
  store:{get:async()=>null,put:async()=>{},remove:async()=>{}},
  socket:url=>new WS(url,{origin}),ui:{
    render:data=>view=data, clearMessages(){},toast(){},
    addMessage(m){if(m.side==='computer')answer=m.text;},
    updateMessage(){}, setCatalog(data){catalog=data;}, setThread(data){selected=data.thread;},
    showApproval(data){approval=data;},hideApproval(){approval=null;}
  }
});
async function until(fn,label){
  const deadline=Date.now()+20000;
  while(!fn()) {
    if(Date.now()>deadline)throw Error(label);
    await wait(50);
  }
}
try{
  await until(()=>pc.state().phase==='offering','relay offline');
  const offer=await pc.control({action:'status'});
  if('link' in offer || 'url' in offer || 'url' in pc)throw Error('Unexpected pairing link');
  await app.init();
  await app.pair(decodeQR(offer.qr));
  await until(()=>view?.code,'offer timeout');
  if(view.code!==pc.state().code)throw Error('codes did not match');
  await pc.control({action:'approve',code:view.code});
  await until(()=>catalog?.threads.some(row=>row.id===thread),'missing fixture thread');
  if(view.canSend || selected || !app.select(thread))throw Error('selection failed');
  await until(()=>view?.canSend && selected?.id===thread,'selection timeout');
  if(!app.submit('测试消息：仅验证审批'))throw Error('send failed');
  await until(()=>approval || !view.working,'no mobile approval');
  if(approval?.kind!=='command'||!approval.command.includes('Get-Location')||
       relative(approval.cwd,process.cwd())) throw Error('unexpected fixture details');
  await app.decide(approval.id,'decline');
  await until(()=>answer && !approval,'no final reply');
  if(answer!=='fixture reply 3')throw Error('incorrect final text');
  await app.disconnect();
  await until(()=>pc.state().phase==='closed','revoke timeout');
}finally{app.suspend();pc.close();}
"""


def live_origin():
    """Validate the opt-in and relay address before starting any fixture services."""
    message = "Set DOT_LIVE_TEST=1 and DOT_ORIGIN to the HTTPS origin of your relay"
    check(os.environ.get("DOT_LIVE_TEST") == "1" and
          os.environ.get("DOT_ORIGIN", "").strip().lower().startswith("https://"), message)
    probe = """
        import { normalizeRelayOrigin } from './relay-settings.mjs';
        try { process.stdout.write(normalizeRelayOrigin(process.env.DOT_ORIGIN)); }
        catch (error) { if (error.code !== 'invalid_relay') throw error; }
    """
    origin = run(["node", "--input-type=module", "-e", probe], cwd=PLUGIN, encoding="utf-8",
                 capture_output=True, check=True, timeout=10).stdout
    check(origin, message)
    return origin


def main():
    origin = live_origin()
    with approval_thread() as (setup, thread), TemporaryDirectory(prefix="dot-mobile-") as tmp:
        _, options, _ = setup
        phone = Path(tmp) / "phone.mjs"
        copyfile(ROOT / "web/phone.mjs", phone)
        copyfile(PLUGIN / "link.mjs", phone.with_name("link.mjs"))
        env = dict(options["env"], DOT_ORIGIN=origin, DOT_THREAD=thread, DOT_PHONE=phone.as_uri(),
                   DOT_QR=(ROOT / "tests/decode-qr.mjs").as_uri(),
                   DOT_CLIENT=(PLUGIN / "catalog.mjs").as_uri(),
                   DOT_STORE=(PLUGIN / "device-store.mjs").as_uri(),
                   DOT_PAIRING=(PLUGIN / "pairing.mjs").as_uri(),
                   DOT_WS=(PLUGIN / "vendor/ws/wrapper.mjs").as_uri())
        run(["node", "--input-type=module", "-e", PROBE], cwd=options["cwd"], env=env,
            check=True, timeout=90)
    print("Live relay, pairing, Codex approval declined once, final response, revoke and saved turn OK")


if __name__ == "__main__":
    main()
