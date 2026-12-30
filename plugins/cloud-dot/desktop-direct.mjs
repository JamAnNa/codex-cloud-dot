// A helper lives only as long as a verified device session. Its stdin receives
// the one-time lease; no auth key appears in URLs, argv, the environment or logs.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isIPv4 } from 'node:net';

const program = fileURLToPath(new URL(process.platform==='win32' ? './runtime/dot-mesh.exe' : './runtime/dot-mesh',import.meta.url));
const meshIP = ip => typeof ip === 'string' && isIPv4(ip) &&
  ip.startsWith('100.') && +ip.split('.')[1] >= 64 && +ip.split('.')[1] <= 127;

export function validateOffer(origin, data) {
  const site = new URL(origin);
  const allowed = new Set([site.hostname, 'tailnet.' + site.hostname, 'tailnet.' + site.hostname.replace(/^dot\./,'')]);
  const control = new URL(data.controlURL);
  if (site.protocol!=='https:' || control.protocol!=='https:' || control.origin!==data.controlURL ||
      !allowed.has(control.hostname) || (control.port && control.port!==site.port) ||
      !meshIP(data.peerIP) || !/^dot-[0-9a-f]{16}$/.test(data.hostname) ||
      typeof data.authKey!=='string' || !/^[a-zA-Z0-9_.-]{16,1024}$/.test(data.authKey) ||
      typeof data.token!=='string' || !/^[a-zA-Z0-9_-]{43}$/.test(data.token) ||
      !Number.isInteger(data.port) || data.port<1024 || data.port>65535) throw Error('invalid_lease');
  return {type:'start', controlURL:control.origin, hostname:data.hostname, authKey:data.authKey,
    peerIP:data.peerIP, port:data.port, token:data.token};
}

export function createDesktopDirect({ origin, signal, sendSignal, onOpen, onFrame, onClose }) {
  let child, ended=false, ready=false, opened=false, direct=false, text='';
  function stop() {
    if (ended) return;
    ended=true;
    signal.removeEventListener('abort',stop);
    if (child) {
      const proc=child;
      proc.stdin.end();
      const timer=setTimeout(()=>{if(proc.exitCode===null)proc.kill()},3500);
      timer.unref?.();
      proc.once('exit',()=>clearTimeout(timer));
    }
  }
  function fail() { if(!ended){stop();onClose()} }
  signal.addEventListener('abort',stop,{once:true});
  function write(obj) {
    return new Promise((resolve,reject)=>{
      if(ended || !child || !child.stdin.writable || child.stdin.writableLength>1024*1024) return reject(Error('closed'));
      child.stdin.write(JSON.stringify(obj)+'\n',err=>err?reject(Error('closed')):resolve());
    });
  }
  function line(data) {
    if (ended) return;
    if (data.type==='ready' && !ready && meshIP(data.ip)) {
      ready=true;
      Promise.resolve(sendSignal({type:'listen',ip:data.ip})).catch(fail);
    } else if (data.type==='open' && ready && !opened) {
      opened=true;
    } else if (data.type==='path' && opened) {
      if (data.direct===true && !direct) {
        direct=true;
        onOpen();
      } else if (data.direct===false && direct) fail();
    } else if (data.type==='frame' && opened && typeof data.data==='string') {
      const buf=Buffer.from(data.data,'base64');
      if(buf.length<28 || buf.length>65536) return fail();
      Promise.resolve(onFrame(buf)).catch(fail);
    } else fail();
  }
  return {
    async receiveSignal(payload) {
      if (ended || child || payload?.type!=='offer' || signal.aborted) throw Error('invalid_offer');
      const command=validateOffer(origin,payload);
      // The sidecar never needs Codex variables, proxy credentials or the user's home config.
      const env={};
      for(const key of ['SystemRoot','TEMP','TMP','TMPDIR','LANG','LOCALAPPDATA','HOME','USERPROFILE'])
        if(process.env[key])env[key]=process.env[key];
      child=spawn(program,[],{shell:false,windowsHide:true,stdio:['pipe','pipe','ignore'],env});
      child.once('error',fail);
      child.once('exit',fail);
      child.stdin.on('error',fail);
      child.stdout.on('error',fail);
      child.stdout.setEncoding('utf8').on('data',chunk=>{
        if(ended)return;
        text+=chunk;
        try {
          let pos;
          while ((pos=text.indexOf('\n'))>=0) {
            if(pos>92160) return fail();
            const frame=text.slice(0,pos);
            text=text.slice(pos+1);
            line(JSON.parse(frame));
          }
          if(text.length>92160)fail();
        } catch { fail(); }
      });
      await write(command);
    },
    get bufferedAmount(){return child?.stdin.writableLength||0},
    send(frame) {
      if(!opened || ended || frame.byteLength<28 || frame.byteLength>65536) throw Error('offline');
      return write({type:'frame',data:Buffer.from(frame).toString('base64')});
    },
    close:stop
  };
}
