import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { validId } from './wake.mjs';
import { normalizeRelayOrigin } from './relay-settings.mjs';

const windows = process.platform === 'win32';
const failure = (code = 'device_store_unavailable') => Object.assign(Error(code), { code });

function recordOf(value) {
  const { bindingId, secret, identity, initialThread } = value ?? {};
  if (!validId(bindingId) || (initialThread != null && !validId(initialThread)) || typeof identity !== 'string' ||
      !identity.trim() || typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(secret) ||
      Buffer.from(secret, 'base64url').toString('base64url') !== secret) throw failure();
  const record = { bindingId, secret, identity, initialThread: initialThread ?? null };
  // Retain existing records when upgrading a profile from before relay selection.
  if (value.relayOrigin !== undefined) {
    record.relayOrigin = normalizeRelayOrigin(value.relayOrigin);
    if (!record.relayOrigin) throw failure();
  }
  return record;
}

function pushRecord(value) {
  const { publicKey, privateKey } = value?.keys ?? {};
  const { endpoint, keys } = value?.subscription ?? {};
  const { auth, p256dh } = keys ?? {};
  for (const [key, size] of [[publicKey, 65], [privateKey, 32], [p256dh, 65], [auth, 16]]) {
    if (typeof key !== 'string' || key.length !== Math.ceil(size * 4 / 3)) throw failure();
    const bytes = Buffer.from(key, 'base64url');
    if (bytes.length !== size || bytes.toString('base64url') !== key || (size === 65 && bytes[0] !== 4)) throw failure();
  }
  if (typeof endpoint !== 'string' || endpoint.length > 8192 || !/^https:\/\//i.test(endpoint)) throw failure();
  const url = new URL(endpoint);
  if (url.href !== endpoint || url.username || url.password || url.hash) throw failure();
  return { keys: { publicKey, privateKey }, subscription: { endpoint, keys: { auth, p256dh } } };
}

// Binary pipes only. The first two bytes select operation and context.
// Never fall back to writing plaintext if CurrentUser protection fails.
const script = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$source = [Console]::OpenStandardInput()',
  '$mode = $source.ReadByte()',
  '$push = $source.ReadByte()',
  '$buffer = New-Object System.IO.MemoryStream',
  '$source.CopyTo($buffer)',
  "$name = if ($push -eq 1) { 'cloud-dot/push/v1' } else { 'cloud-dot/device/v1' }",
  '$context = [Text.Encoding]::UTF8.GetBytes($name)',
  '$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser',
  'if ($mode -eq 1) { $out = [Security.Cryptography.ProtectedData]::Protect($buffer.ToArray(), $context, $scope) }',
  'else { $out = [Security.Cryptography.ProtectedData]::Unprotect($buffer.ToArray(), $context, $scope) }',
  '[Console]::OpenStandardOutput().Write($out, 0, $out.Length)'
].join('\n');

function dpapi(data, protect, push = false) {
  const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const child = execFile(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, encoding: 'buffer', timeout: 15000, env: { SystemRoot: process.env.SystemRoot } },
      (error, result) => {
        if (error || !result.length) reject(failure());
        else resolve(result);
      });
    child.stdin.on('error', () => reject(failure()));
    child.stdin.end(Buffer.concat([Buffer.of(protect ? 1 : 0, push ? 1 : 0), data]));
  });
}

// Do not follow links or accept a shared plaintext file on Unix.
async function checkPrivate(path, directory) {
  const stat = await lstat(path);
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) throw failure();
  if (!windows && (stat.uid !== process.getuid() || (stat.mode & 0o077))) throw failure();
  return stat;
}

async function writePrivate(file, data, push = false) {
  const handle = await open(file, 'wx', 0o600);
  try {
    const bytes = windows ? await dpapi(data, true, push) : data;
    await handle.writeFile(bytes);
    await handle.sync();
    return bytes;
  } finally { await handle.close(); }
}

async function discard(file) {
  try { await unlink(file); return true; }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// Keep parser diagnostics, paths and process output out of MCP errors.
const guarded = fn => async (...args) => {
  try { return await fn(...args); }
  catch (error) { throw error.code === 'already_paired' ? error : failure(); }
};

export function deviceStore(home) {
  if (!isAbsolute(home)) throw failure();
  const root = join(home, 'cloud-dot');
  const active = join(root, 'device');
  let verified;

  async function current() {
    try {
      await checkPrivate(root, true);
      await checkPrivate(active, true);
      const names = await readdir(active);
      if (!names.length) return null;
      const [id] = names;
      if (names.length !== 1 || !validId(id)) throw failure();
      const file = join(active, id);
      await checkPrivate(file, false);
      return { id, bytes: await readFile(file) };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  function same(a, b) {
    return a && b && a.id === b.id && a.bytes.equals(b.bytes);
  }

  async function decode(item) {
    while (item) {
      const bytes = windows ? await dpapi(item.bytes, false) : item.bytes;
      const record = recordOf(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
      if (item.id !== record.bindingId) throw failure();
      // A different connector may have revoked or replaced the binding while
      // DPAPI was running. Never return a known stale result.
      const latest = await current();
      if (same(item, latest)) {
        verified = item;
        return record;
      }
      item = latest;
    }
    return null;
  }

  async function bindingFor(id) {
    if (!validId(id)) return null;
    const item = await current();
    if (item?.id !== id) return null;
    // Compare the whole small ciphertext. No DPAPI process for unchanged polls.
    if (!same(verified, item)) await decode(item);
    return same(verified, item) ? item : null;
  }

  async function isCurrent(id) {
    return Boolean(await bindingFor(id));
  }

  // Keep the one-file device directory compatible with older connectors.
  // A delayed writer or removal can only affect its own binding's side file.
  function pushName(item) {
    return 'push-' + createHash('sha256').update(item.bytes).digest('hex');
  }

  function pushEntry(name) {
    const [file, stage, ...extra] = name.split('.');
    return !extra.length && /^push-[0-9a-f]{64}$/.test(file) && (stage === undefined || validId(stage));
  }

  async function discardPush(item) {
    const name = pushName(item);
    // Remove unpublished writes first. If a rename won the race, removing
    // the final file below still clears it. Also clean up interrupted writes.
    for (const entry of await readdir(root)) {
      if (entry.startsWith(name + '.') && pushEntry(entry)) await discard(join(root, entry));
    }
    return discard(join(root, name));
  }

  async function pushBytes(file) {
    try {
      const stat = await checkPrivate(file, false);
      if (stat.size > 16384 || (!windows && (stat.mode & 0o777) !== 0o600)) throw failure();
      return await readFile(file);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function readPush(id) {
    const item = await bindingFor(id);
    if (!item) return null;
    const file = join(root, pushName(item));
    let bytes = await pushBytes(file);
    while (bytes) {
      const data = windows ? await dpapi(bytes, false, true) : bytes;
      const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
      if (record.bindingId !== id) throw failure();
      // Clearing or updating the subscription can race with decryption.
      const latest = await pushBytes(file);
      if (!same(item, await current())) return null;
      if (latest?.equals(bytes)) return pushRecord(record);
      bytes = latest;
    }
    return null;
  }

  async function writePush(id, value) {
    const item = await bindingFor(id);
    if (!item) return false;
    const data = Buffer.from(JSON.stringify({ bindingId: id, ...pushRecord(value) }));
    const file = join(root, pushName(item));
    const staging = file + '.' + randomUUID();
    try {
      await writePrivate(staging, data, true);
      if (!same(item, await current())) return false;
      await rename(staging, file);
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    } finally { await discard(staging); }
    if (same(item, await current())) return true;
    // A concurrent remove may already have cleaned up before the rename.
    await discard(file);
    return false;
  }

  async function clearPush(id) {
    const item = await bindingFor(id);
    return item ? discardPush(item) : false;
  }

  async function save(value) {
    const record = recordOf(value);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await checkPrivate(root, true);
    // An older connector may have unpaired without knowing about push.
    // Snapshot first so a concurrent winner's new subscription is untouched.
    const stale = (await readdir(root)).filter(pushEntry);
    if (await current()) throw failure('already_paired');
    for (const name of stale) await discard(join(root, name));
    const data = Buffer.from(JSON.stringify(record));
    const staging = await mkdtemp(join(root, '.pending-'));
    const file = join(staging, record.bindingId);
    let bytes;
    try {
      bytes = await writePrivate(file, data);
      // A crash can leave an unpublished staging directory or an empty slot.
      // Neither rmdir nor rename can displace a nonempty winning directory.
      try { await rmdir(active); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      await rename(staging, active);
    } catch (error) {
      await unlink(file).catch(() => {});
      await rmdir(staging).catch(() => {});
      if (await current()) throw failure('already_paired');
      throw error;
    }
    verified = { id: record.bindingId, bytes };
  }

  async function remove(id) {
    const item = await bindingFor(id);
    if (!item) return false;
    // Claim the unique name before deleting. Concurrent Windows unlink calls
    // can both succeed, and a delayed request must never revoke a replacement.
    const revoked = join(root, '.revoked-' + randomUUID());
    try {
      await rename(join(active, id), revoked);
      await unlink(revoked);
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
    verified = undefined;
    await discardPush(item);
    return true;
  }

  return {
    load: guarded(async () => decode(await current())),
    save: guarded(save), isCurrent: guarded(isCurrent), remove: guarded(remove),
    readPush: guarded(readPush), writePush: guarded(writePush), clearPush: guarded(clearPush)
  };
}
