// Website installs only. The download site and signing key are independent
// of the relay, phone, conversation and model. Codex owns its own plugin cache.
import { execFile, spawn } from 'node:child_process';
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, rename as move, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, toNamespacedPath } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { command, localOptions } from './host.mjs';

const exec = promisify(execFile);
const market = 'jamanna-cloud-dot';
const plugin = 'cloud-dot';
const pluginId = plugin + '@' + market;
const platform = (process.platform === 'win32' ? 'win' : process.platform) + '-' + process.arch;
const catalog = '.agents/plugins/marketplace.json';
const retry = 15 * 60000, interval = 6 * 3600000;
const prefix = (version, target) => 'versions/' + version + '/' + target + '/plugins/cloud-dot';
// The Windows CLI reports a canonical path even when USERPROFILE is an 8.3 alias.
function samePath(a, b) {
  if (typeof a !== 'string') return false;
  if (!relative(toNamespacedPath(a),toNamespacedPath(b))) return true;
  if (process.platform !== 'win32') return false;
  try { return !relative(realpathSync.native(a),realpathSync.native(b)); }
  catch { return false; }
}

function check(value) {
  if (!value) throw Error('invalid_update');
}

function parts(version) {
  check(typeof version === 'string' && /^[1-9]\d{0,5}\.([1-9]|1[0-2])\.[1-9]\d{0,7}$/.test(version));
  return version.split('.').map(Number);
}

export function newer(next, current) {
  const a = parts(next), b = parts(current);
  return (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) > 0;
}

export function verifyRelease(envelope, pin, target) {
  const key = createPublicKey({ key: Buffer.from(pin, 'base64'), format: 'der', type: 'spki' });
  const bytes = Buffer.from(envelope.payload, 'base64');
  const signature = Buffer.from(envelope.signature, 'base64');
  check(key.asymmetricKeyType === 'ed25519' && signature.length === 64 && verify(null, bytes, key, signature));
  const { product, version, hashes } = JSON.parse(bytes.toString('utf8'));
  parts(version);
  check(product === plugin && typeof hashes?.[target] === 'string' && /^[0-9a-f]{64}$/.test(hashes[target]));
  return { version, digest: hashes[target] };
}

async function file(path, max = 16384) {
  const info = await lstat(path);
  check(info.isFile() && info.size <= max && info.nlink === 1);
  return readFile(path, 'utf8');
}

// Windows may briefly retain the staged executable after the probe exits.
// Retry only the local rename, never the download or the Codex install command.
async function rename(from, to) {
  const delays = [50, 100, 200, 400, 800, 1600];
  for (let i = 0; ; i++) {
    try { return await move(from, to); }
    catch (error) {
      if (process.platform !== 'win32' || i === delays.length ||
          !['EPERM','EACCES','EBUSY'].includes(error.code)) throw error;
      await wait(delays[i]);
    }
  }
}

async function atomic(path, value) {
  const temporary = path + '.' + randomUUID();
  await writeFile(temporary, value, { flag:'wx', mode:0o600 });
  try { await rename(temporary, path); }
  finally { await unlink(temporary).catch(() => {}); }
}

async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}

// No redirects, user credentials, cookies, or URL fields supplied by the feed.
async function download(url, signal, path) {
  const limit = path ? 128 * 1024 * 1024 : 16384;
  const timeout = AbortSignal.timeout(path ? 5 * 60000 : 15000);
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, timeout]), redirect: 'error', credentials: 'omit',
    referrerPolicy: 'no-referrer', cache: 'no-store'
  });
  check(response.status === 200 && response.body);
  const handle = path && await open(path, 'wx', 0o600);
  const digest = createHash('sha256'), parts = [];
  let size = 0;
  try {
    for await (const part of response.body) {
      size += part.length;
      check(size <= limit);
      if (handle) {
        digest.update(part);
        await handle.writeFile(part);
      } else parts.push(part);
    }
  } finally { await handle?.close(); }
  return handle ? digest.digest('hex') : JSON.parse(Buffer.concat(parts).toString('utf8'));
}

async function codex(args) {
  const {stdout} = await exec(command, ['--no-daemon', 'plugin', ...args, '--json'],
    { ...localOptions, cwd:homedir(), timeout:90000, maxBuffer:1024 * 1024 });
  return JSON.parse(stdout);
}

// Exercise the actual packaged runtime and entrypoint without starting the
// device, connecting to a relay, or issuing notifications/initialized.
async function preflight(folder, version, target, pin) {
  const binary = './runtime/' + (target.startsWith('win-') ? 'node.exe' : 'node');
  const mcp = JSON.parse(await file(join(folder, 'mcp.json'))).mcpServers;
  const entry = mcp?.cloud_dot;
  check(Object.keys(mcp).length === 1 && entry?.type === 'stdio' &&
    entry.command === binary && entry.cwd === '${PLUGIN_ROOT}' &&
    entry.args?.length === 1 && entry.args[0] === '${PLUGIN_ROOT}/server.mjs');
  const metadata = JSON.parse(await file(join(folder, 'plugin.json')));
  check(metadata.name === plugin && metadata.version === version);
  check((await file(join(folder, 'update-key.txt'))).trim() === pin);
  const env = { HOME:folder, USERPROFILE:folder, CODEX_HOME:folder, PATH:'' };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  await new Promise((resolve, reject) => {
    const child = spawn(join(folder, binary), ['server.mjs'], {
      cwd:folder, env, windowsHide:true, shell:false, timeout:15000, stdio:['pipe','pipe','ignore']
    });
    let output = '';
    child.once('error', reject);
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 65536) child.kill();
    });
    child.stdin.on('error', reject);
    child.once('close', code => {
      try {
        const info = JSON.parse(output).result?.serverInfo;
        check(code === 0 && info?.name === plugin && info.version === version);
        resolve();
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ jsonrpc:'2.0', id:1, method:'initialize',
      params:{ protocolVersion:'2025-11-25', capabilities:{}, clientInfo:{name:'cloud_dot_check',version} }
    }) + '\n');
  });
}

function verifyMarket(text, version, target) {
  const data = JSON.parse(text);
  const item = data.plugins?.[0];
  check(data.name === market && data.plugins.length === 1 && item?.name === plugin &&
    item.source?.source === 'local' && item.source.path === './' + prefix(version, target));
}

async function extract(archive, stage, version, target) {
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : '/usr/bin/tar';
  const opts = { cwd: stage, timeout:90000, windowsHide:true, shell:false, env:{
    ...process.env, TAR_OPTIONS:'', GZIP:''
  }};
  // Only after signature + digest validation. Accept regular files under one
  // versioned plugin root and the single local marketplace entry.
  const {stdout} = await exec(tar, ['-tzf', archive], opts);
  const names = stdout.trimEnd().split(/\r?\n/);
  check(names.length > 1 && names.at(-1) === catalog && new Set(names).size === names.length);
  for (const path of names.slice(0, -1)) {
    check(path.startsWith(prefix(version, target) + '/') &&
      path.split('/').every(name => /^[a-z0-9_-][a-z0-9_.-]*$/i.test(name)));
  }
  const verbose = await exec(tar, ['-tvzf', archive], opts);
  const lines = verbose.stdout.trimEnd().split(/\r?\n/);
  check(lines.length === names.length && lines.every(line => line.startsWith('-')));
  await exec(tar, ['-xzf', archive], opts);
  const manifest = await file(join(stage, catalog));
  verifyMarket(manifest, version, target);
  return manifest;
}

// Only a release built with a pinned signing key opts into automatic updates.
// Development checkouts and Git-backed marketplace registrations are untouched.
export function createUpdater({ version, busy = () => false, idle = async () => true,
  root, target = platform, pin,
  cli = codex, fetchFile = download, validate = preflight } = {}) {
  if (!pin) {
    try { pin = readFileSync(new URL('./update-key.txt', import.meta.url), 'ascii').trim(); }
    catch { return; }
  }
  if (!root) {
    try { root = join(homedir(), '.cloud-dot-market'); }
    catch { return; }
  }
  const stateFile = name => join(root, name);
  const disabled = stateFile('updates-disabled');
  const marker = stateFile('last-check');
  const lock = stateFile('.updating');
  const manifest = stateFile(catalog);
  const pending = stateFile('pending-update.json');
  let status = { phase:'idle' }, timer, checking, controller, stopped = false, started = false;
  const enabled = async () => !(await exists(disabled));
  const list = async () => {
    const result = await cli(['list', '--marketplace', market]);
    const info = result.installed.find(row => row.pluginId === pluginId);
    if (!info?.installed || !info.enabled || info.marketplaceSource?.sourceType !== 'local' ||
        !samePath(info.marketplaceSource.source, root)) return;
    return info;
  };
  const add = () => cli(['add', pluginId]);

  // Recover the pointer after an interrupted switch. Never rewrite another
  // marketplace or re-enable a plugin that was disabled during the update.
  async function recover(info) {
    const { previous, from, to } = JSON.parse(await file(pending, 32768));
    verifyMarket(previous, from, target);
    check(newer(to, from));
    if (info.version === from) {
      const current = await file(manifest);
      if (current !== previous) {
        verifyMarket(current, to, target);
        await atomic(manifest, previous);
      }
    } else {
      check(info.version === to);
      verifyMarket(await file(manifest), to, target);
    }
    await unlink(pending);
  }

  async function install(next, stage, replacement) {
    const previous = await file(manifest);
    verifyMarket(previous, version, target);
    const current = await list();
    check(current?.version === version && samePath(current.source.path, stateFile(prefix(version,target))));
    const parent = stateFile('versions');
    check((await lstat(parent)).isDirectory());
    const releaseDir = join(parent, next);
    if (!await exists(releaseDir)) await mkdir(releaseDir, { mode:0o700 });
    check((await lstat(releaseDir)).isDirectory());
    const destination = join(releaseDir, target);
    // Never merge a partially extracted tree with a new release.
    if (await exists(destination)) {
      check((await lstat(destination)).isDirectory());
      await rename(destination, join(stage, 'previous-attempt'));
    }
    await rename(join(stage, 'versions', next, target), destination);
    if (!await enabled() || stopped || busy()) return 'waiting';
    await atomic(pending, JSON.stringify({ previous, from:version, to:next }));
    try {
      if (stopped || busy() || !await enabled()) {
        await unlink(pending);
        return 'waiting';
      }
      await atomic(manifest, replacement);
      const installed = await add();
      check(installed.version === next && installed.pluginId === pluginId);
      const result = await list();
      check(result?.version === next && samePath(result.source.path, stateFile(prefix(next, target))));
    } catch (error) {
      // The CLI can return a late error even though the new version is active.
      // Do not detach an in-use Windows executable by reinstalling the same version.
      const actual = await list().catch(() => null);
      if (actual?.version !== next) {
        if (await file(manifest) === replacement) await atomic(manifest, previous);
        await unlink(pending);
        if (actual?.version === version) return 'rollback';
        throw error;
      }
    }
    await unlink(pending);
    return 'installed';
  }

  async function run(signal, dueOnly) {
    if (stopped || !await enabled()) return {phase:'disabled'};
    if (!(await lstat(root)).isDirectory()) throw Error('bad_market');
    if (dueOnly && await exists(marker) && !await exists(pending)) {
      const age = Date.now() - (await lstat(marker)).mtimeMs;
      if (age >= 0 && age < interval) return status;
    }
    if (await exists(lock)) {
      if (Date.now() - (await lstat(lock)).mtimeMs < 20 * 60000) return {phase:'waiting'};
      await unlink(lock);
    }
    const owner = randomUUID();
    await writeFile(lock, owner, {flag:'wx', mode:0o600});
    let stage;
    try {
      let info = await list();
      if (!info) return {phase:'disabled'};
      if (await exists(pending)) {
        await recover(info);
        info = await list();
        if (!info) return {phase:'disabled'};
      }
      if (newer(info.version, version)) return {phase:'installed',version:info.version};
      check(info.version === version && samePath(info.source.path, stateFile(prefix(version,target))));
      const origin = (await file(stateFile('update-source'), 1024)).trim();
      const url = new URL(origin);
      check(url.protocol === 'https:' && origin === url.origin + '/install/');
      status = {phase:'checking'};
      const raw = await fetchFile(origin + 'release.json', signal);
      const release = verifyRelease(raw, pin, target);
      if (!newer(release.version, version)) {
        await atomic(marker, String(Date.now()));
        return {phase:'idle'};
      }
      const next = release.version;
      const waiting = { phase:'waiting', version:next };
      if (busy() || !await idle()) return waiting;
      status = {phase:'downloading', version:next};
      stage = await mkdtemp(join(root,'.release-'));
      const archive = join(stage,'release.tar.gz');
      const digest = await fetchFile(origin + 'cloud-dot-' + next + '-' + target + '.tar.gz', signal, archive);
      check(digest === release.digest);
      const replacement = await extract(archive, stage, next, target);
      await validate(join(stage,prefix(next,target)), next, target, pin);
      if (signal.aborted || !await enabled()) return {phase:'disabled'};
      if (busy() || !await idle()) return waiting;
      const phase = await install(next, stage, replacement);
      if (phase === 'installed') await atomic(marker, String(Date.now())).catch(() => {});
      return {phase, version:next};
    } finally {
      if (stage) await rm(stage, {recursive:true,force:true}).catch(() => {});
      if (await file(lock).catch(() => '') === owner) await unlink(lock).catch(() => {});
    }
  }

  function schedule(delay) {
    clearTimeout(timer);
    if (started && !stopped) {
      timer = setTimeout(() => checkNow(true), delay);
      timer.unref();
    }
  }

  function checkNow(dueOnly = false) {
    if (checking) return checking;
    controller = new AbortController();
    checking = run(controller.signal, dueOnly)
      .catch(() => ({phase:'error'}))
      .then(async result => {
        status = await enabled().catch(() => false) ? result : {phase:'disabled'};
        return status;
      }).finally(() => {
        checking = null;
        const delay = {idle:interval, waiting:60000, disabled:interval, installed:interval};
        schedule(delay[status.phase] || retry);
      });
    return checking;
  }

  return {
    enabled, checkNow,
    status: () => ({...status}),
    async setEnabled(value) {
      check(typeof value === 'boolean');
      if (value) {
        if (await exists(disabled)) await unlink(disabled);
        status = {phase:'idle'};
        await unlink(marker).catch(() => {});
        schedule(1000);
      } else {
        await atomic(disabled, 'disabled');
        status = {phase:'disabled'};
        controller?.abort();
        clearTimeout(timer);
      }
    },
    start() { started = true; schedule(15000); },
    stop() { stopped = true; clearTimeout(timer); controller?.abort(); }
  };
}
