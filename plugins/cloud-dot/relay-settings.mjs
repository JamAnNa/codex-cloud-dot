import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const fail = code => Object.assign(Error(code), { code });

// Accept only an HTTPS site root, optionally with a port. The relay path is
// fixed, and no credentials, query string or fragments are ever forwarded.
export function normalizeRelayOrigin(input) {
  if (typeof input !== 'string' || input.length > 512) throw fail('invalid_relay');
  const value = input.trim();
  if (!value) return '';
  const host = value.replace(/^https:\/\//i, '').replace(/\/$/, '');
  if (!host || /[\s\\/?#@%\u0000-\u001f\u007f]/u.test(host) || host.endsWith(':')) {
    throw fail('invalid_relay');
  }
  let url;
  try { url = new URL('https://' + host); }
  catch { throw fail('invalid_relay'); }
  if (url.port === '0' || !url.hostname || url.hostname.endsWith('.') ||
      url.hostname.length > 253 || url.username || url.password || url.pathname !== '/' ||
      (!url.hostname.startsWith('[') && url.hostname.split('.').some(
        part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)
      ))) throw fail('invalid_relay');
  return url.origin;
}

export function relaySettings(home) {
  if (!isAbsolute(home)) throw fail('relay_settings_error');
  const root = join(home, 'cloud-dot');
  const file = join(root, 'relay.json');
  async function verify(path, directory) {
    const info = await lstat(path);
    if (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1 || info.size > 4096) {
      throw fail('relay_settings_error');
    }
    if (process.platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o077))) {
      throw fail('relay_settings_error');
    }
  }

  async function read() {
    try {
      await verify(root, true);
      await verify(file, false);
      return normalizeRelayOrigin(JSON.parse(await readFile(file, 'utf8')).relayOrigin);
    } catch (error) {
      if (error.code === 'ENOENT') return '';
      throw fail('relay_settings_error');
    }
  }

  async function write(value) {
    const relayOrigin = normalizeRelayOrigin(value);
    const staging = join(root, '.relay-' + randomUUID());
    try {
      await mkdir(root, {recursive: true, mode: 0o700});
      await verify(root, true);
      try { await verify(file, false); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const handle = await open(staging, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify({relayOrigin}) + '\n');
        await handle.sync();
      } finally { await handle.close(); }
      await rename(staging, file);
      return relayOrigin;
    } catch {
      await unlink(staging).catch(() => {});
      throw fail('relay_settings_error');
    }
  }
  return {read, write};
}
