import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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

// Binary pipes only. The first byte selects the operation, the rest is data.
// Never fall back to writing plaintext if CurrentUser protection fails.
const script = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$source = [Console]::OpenStandardInput()',
  '$mode = $source.ReadByte()',
  '$buffer = New-Object System.IO.MemoryStream',
  '$source.CopyTo($buffer)',
  "$context = [Text.Encoding]::UTF8.GetBytes('cloud-dot/device/v1')",
  '$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser',
  'if ($mode -eq 1) { $out = [Security.Cryptography.ProtectedData]::Protect($buffer.ToArray(), $context, $scope) }',
  'else { $out = [Security.Cryptography.ProtectedData]::Unprotect($buffer.ToArray(), $context, $scope) }',
  '[Console]::OpenStandardOutput().Write($out, 0, $out.Length)'
].join('\n');

function dpapi(data, protect) {
  const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const child = execFile(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, encoding: 'buffer', timeout: 15000, env: { SystemRoot: process.env.SystemRoot } },
      (error, result) => {
        if (error || !result.length) reject(failure());
        else resolve(result);
      });
    child.stdin.on('error', () => reject(failure()));
    child.stdin.end(Buffer.concat([Buffer.of(protect ? 1 : 0), data]));
  });
}

// Do not follow links or accept a shared plaintext file on Unix.
async function checkPrivate(path, directory) {
  const stat = await lstat(path);
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) throw failure();
  if (!windows && (stat.uid !== process.getuid() || (stat.mode & 0o077))) throw failure();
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

  async function isCurrent(id) {
    const item = await current();
    if (!item || item.id !== id) return false;
    // Compare the whole small ciphertext. No DPAPI process for unchanged polls.
    return same(verified, item) || (await decode(item))?.bindingId === id;
  }

  async function save(value) {
    const record = recordOf(value);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await checkPrivate(root, true);
    if (await current()) throw failure('already_paired');
    const data = Buffer.from(JSON.stringify(record));
    const bytes = windows ? await dpapi(data, true) : data;
    const staging = await mkdtemp(join(root, '.pending-'));
    const file = join(staging, record.bindingId);
    try {
      const handle = await open(file, 'wx', 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally { await handle.close(); }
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
    if (!await isCurrent(id)) return false;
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
    return true;
  }

  return {
    load: guarded(async () => decode(await current())),
    save: guarded(save), isCurrent: guarded(isCurrent), remove: guarded(remove)
  };
}
