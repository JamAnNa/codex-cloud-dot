import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {installCommand} from '../web/installer.mjs';
import {relaySettings} from '../plugins/cloud-dot/relay-settings.mjs';

test('site argument follows the installer origin on each platform', () => {
 const hashes=Object.fromEntries(['linux','win','darwin'].flatMap(os=>['x64','arm64'].map(cpu=>[os+'-'+cpu,'0'.repeat(64)])));
 for(const site of ['https://one.example','https://two.example:8443']){
  for(const platform of ['cmd','windows','unix']){
   const line=installCommand(platform,{version:'1.12.28',hashes,signed:true},site);
   assert.ok(line.includes('versions/1.12.28/'));
   assert.ok(line.includes('--site '+(platform==='unix'?'"':"'")+site));
   assert.ok(line.indexOf('--site')>line.indexOf('tar'));
   const helper=platform==='unix'?'test -x "$plugin/runtime/dot-mesh"':"runtime/dot-mesh.exe";
   assert.ok(line.includes(helper));
   assert.ok(line.indexOf(helper)<line.indexOf('--site'));
   assert.ok(line.indexOf('--site')<line.indexOf('plugin marketplace add'));
   assert.ok(line.includes(site+'/install/'));
  }
 }
});
test('initializes the configured profile only and refuses a paired switch',async t=>{
 const home=mkdtempSync(join(tmpdir(),'cloud-dot-install-'));
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 const run=site=>spawnSync(process.execPath,[fileURLToPath(new URL('../plugins/cloud-dot/install-site.mjs',import.meta.url)),'--site',site],{env:{...process.env,CODEX_HOME:home}});
 const settings=relaySettings(home);
 for(const bad of ['','http://one.example','https://one.example/status','https://one.example?key=x','https://u:p@one.example'])assert.notEqual(run(bad).status,0);
 assert.equal(await settings.read(),'');
 const a='https://one.example',b='https://two.example:8443';
 assert.equal(run(a).status,0);
 assert.equal(await settings.read(),a);
 assert.equal(run(b).status,0);
 assert.equal(await settings.read(),b);
 const dir=join(home,'cloud-dot','device');mkdirSync(dir);writeFileSync(join(dir,'test'),'fixture');
 assert.equal(run(b).status,0);
 assert.notEqual(run(a).status,0);
 assert.equal(await settings.read(),b);
 assert.equal(readFileSync(join(dir,'test'),'utf8'),'fixture');
});
