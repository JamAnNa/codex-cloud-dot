import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createUpdater, newer, verifyRelease } from '../plugins/cloud-dot/updater.mjs';

const version = '1.11.9', next = '1.12.1', target = 'win-x64';
const pluginId = 'cloud-dot@jamanna-cloud-dot';
const folder = v => 'versions/' + v + '/' + target + '/plugins/cloud-dot';
const name = '.agents/plugins/marketplace.json';
const manifest = v => JSON.stringify({name:'jamanna-cloud-dot',plugins:[
  {name:'cloud-dot',source:{source:'local',path:'./'+folder(v)}}
]});

function signing() {
  const {privateKey,publicKey} = generateKeyPairSync('ed25519');
  const pin = publicKey.export({format:'der',type:'spki'}).toString('base64');
  function release(digest, number=next) {
    const payload = Buffer.from(JSON.stringify({product:'cloud-dot',version:number,hashes:{[target]:digest}}));
    return {payload:payload.toString('base64'),signature:sign(null,payload,privateKey).toString('base64')};
  }
  return {pin,release};
}

test('calendar release ordering and pinned Ed25519 key reject substitutions', () => {
  assert.equal(newer('2.1.1','1.12.99'),true);
  assert.equal(newer('2.1.10','2.1.9'),true);
  assert.equal(newer(version,version),false);
  assert.equal(newer(version,next),false);
  assert.throws(()=>newer('../2.1.1',next));
  const {pin,release}=signing();
  const signed=release('a'.repeat(64));
  assert.equal(verifyRelease(signed,pin,target).version,next);
  assert.throws(()=>verifyRelease(signed,signing().pin,target));
  assert.throws(()=>verifyRelease(signed,pin,'other'));
  assert.throws(()=>verifyRelease({...signed,payload:release('b'.repeat(64)).payload},pin,target));
  assert.throws(()=>verifyRelease(release('not a digest'),pin,target));
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'dot-update-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  const {pin,release}=signing();
  const catalog=join(root,name);
  await mkdir(join(root,folder(version)),{recursive:true});
  await mkdir(join(root,'.agents','plugins'),{recursive:true});
  await writeFile(catalog,manifest(version));
  await writeFile(join(root,'update-source'),'https://example.invalid/install/');
  const archiveRoot=join(root,'build');
  await mkdir(join(archiveRoot,folder(next)),{recursive:true});
  await mkdir(join(archiveRoot,'.agents','plugins'),{recursive:true});
  await writeFile(join(archiveRoot,name),manifest(next));
  const item=folder(next)+'/plugin.json';
  await writeFile(join(archiveRoot,item),'{}');
  const archive=join(root,'package.tar.gz');
  execFileSync('tar',['-czf',archive,'-C',archiveRoot,item,name],{windowsHide:true});
  const hash=createHash('sha256').update(await readFile(archive)).digest('hex');
  const f={root,pin,catalog,installed:version,enabled:true,kind:'local',fetches:[],adds:0,
    signed:release(hash),hash,release,busy:false,active:false};
  async function cli([call]) {
    const source=join(root,JSON.parse(await readFile(catalog)).plugins[0].source.path);
    if(call==='list')return {installed:[{pluginId,version:f.installed,installed:true,enabled:f.enabled,
      source:{path:source},marketplaceSource:{sourceType:f.kind,source:root}}]};
    assert.equal(call,'add');
    f.adds++;
    if(f.fail)throw Error('mock CLI failure');
    f.installed=next;
    return {version:next,pluginId};
  }
  f.create=()=>createUpdater({version,root,pin,target,cli,
    busy:()=>f.busy, idle:async()=>!f.active,
    async fetchFile(url,signal,path){
      assert.equal(signal.aborted,false);
      f.fetches.push(url);
      if (!path) return f.signed;
      await cp(archive,path);
      return f.hash;
    },
    async validate(dir){
      assert.equal(await readFile(join(dir,'plugin.json'),'utf8'),'{}');
      if (f.badStart) throw Error('broken package');
      if (f.lateBusy) f.busy=true;
    }
  });
  return f;
}

test('no network for a disabled plugin, other source or user opt-out', async t=>{
  const f=await fixture(t);
  const u=f.create();
  f.kind='git';
  assert.equal((await u.checkNow()).phase,'disabled');
  f.kind='local';
  f.enabled=false;
  await u.checkNow();
  f.enabled=true;
  await u.setEnabled(false);
  assert.equal(await f.create().enabled(),false);
  await u.checkNow();
  assert.deepEqual(f.fetches,[]);
  assert.equal(f.adds,0);
});

test('an active session or late task defers the switch and a later idle check installs once', async t=>{
  const f=await fixture(t);
  const u=f.create();
  f.active=true;
  assert.equal((await u.checkNow()).phase,'waiting');
  f.active=false;
  f.lateBusy=true;
  assert.equal((await u.checkNow()).phase,'waiting');
  assert.equal(await readFile(f.catalog,'utf8'),manifest(version));
  f.lateBusy=f.busy=false;
  const [a,b]=await Promise.all([u.checkNow(),u.checkNow()]);
  assert.deepEqual(a,{phase:'installed',version:next});
  assert.deepEqual(b,a);
  assert.equal(f.adds,1);
  assert.equal(await readFile(f.catalog,'utf8'),manifest(next));
  assert.equal((await f.create().checkNow()).phase,'installed');
  assert.equal(f.adds,1);
});

test('invalid signature, bad hash and a broken package never change the live source', async t=>{
  const f=await fixture(t), u=f.create();
  f.signed=signing().release(f.hash);
  assert.equal((await u.checkNow()).phase,'error');
  assert.equal(f.fetches.length,1);
  f.signed=f.release('f'.repeat(64));
  assert.equal((await u.checkNow()).phase,'error');
  f.signed=f.release(f.hash);
  f.badStart=true;
  assert.equal((await u.checkNow()).phase,'error');
  assert.equal(f.adds,0);
  assert.equal(await readFile(f.catalog,'utf8'),manifest(version));
});

test('CLI install failure and interrupted commit restore the old marketplace, never downgrade',async t=>{
  const f=await fixture(t), u=f.create();
  f.fail=true;
  assert.equal((await u.checkNow()).phase,'rollback');
  assert.equal(await readFile(f.catalog,'utf8'),manifest(version));
  await writeFile(f.catalog,manifest(next));
  await writeFile(join(f.root,'pending-update.json'),JSON.stringify({previous:manifest(version),from:version,to:next}));
  f.signed=f.release(f.hash,'1.10.1');
  assert.equal((await u.checkNow()).phase,'idle');
  assert.equal(await readFile(f.catalog,'utf8'),manifest(version));
  assert.equal(f.adds,1);
});
