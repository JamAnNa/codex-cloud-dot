import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { deviceStore } from '../plugins/cloud-dot/device-store.mjs';

const windows = process.platform === 'win32';
const unavailable = { code: 'device_store_unavailable', message: 'device_store_unavailable' };
const record = () => ({
  bindingId: randomUUID(), secret: randomBytes(32).toString('base64url'),
  identity: '合成设备 ' + randomUUID(), initialThread: randomUUID()
});

async function fixture(t) {
  const base = await realpath(tmpdir());
  const home = await mkdtemp(join(base, 'cloud-dot-test-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(home)), base);
    await rm(home, { recursive: true, force: true });
  });
  const root = join(home, 'cloud-dot');
  return { home, root, active: join(root, 'device'), store: deviceStore(home) };
}

test('a new process restores only approved fields, without expiry', async t => {
  const { home, root, active, store } = await fixture(t);
  const item = record();
  assert.equal(await store.load(), null);
  assert.equal(await store.isCurrent(item.bindingId), false);
  assert.equal(await store.save({ ...item, expiresAt: 1, extra: 'must-not-persist' }), undefined);
  assert.equal(await store.isCurrent(item.bindingId), true);
  assert.deepEqual(await readdir(root), ['device']);
  assert.deepEqual(await readdir(active), [item.bindingId]);
  const file = join(active, item.bindingId);
  if (windows) {
    const bytes = await readFile(file);
    for (const value of Object.values(item)) assert.equal(bytes.includes(value), false);
  } else {
    for (const dir of [root, active]) assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  }
  // Only the temporary directory is passed as an argument. The child writes
  // one boolean, never the material it read from disk.
  const check = [
    "import { deviceStore } from './plugins/cloud-dot/device-store.mjs'",
    "import { isDeepStrictEqual } from 'node:util'",
    "let input = ''",
    "for await (const part of process.stdin.setEncoding('utf8')) input += part",
    'const store = deviceStore(process.argv[1])',
    'const value = await store.load()',
    "process.stdout.write(String(await store.isCurrent(value.bindingId) && isDeepStrictEqual(value, JSON.parse(input))))"
  ].join('\n');
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ['--input-type=module', '-e', check, home],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), windowsHide: true, timeout: 30000 },
      (error, result) => error ? reject(error) : resolve(result));
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify(item));
  });
  assert.equal(stdout, 'true');
});

test('concurrent approvals claim one slot, and stale revocation cannot remove a new binding', async t => {
  const { home, root, active, store } = await fixture(t);
  await mkdir(active, { recursive: true, mode: 0o700 });
  const abandoned = await mkdtemp(join(root, '.pending-'));
  await writeFile(join(abandoned, randomUUID()), randomBytes(12), { mode: 0o600 });
  assert.equal(await store.load(), null);
  const other = deviceStore(home);
  const items = [record(), record()];
  const results = await Promise.allSettled([store.save(items[0]), other.save(items[1])]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const winner = results.findIndex(r => r.status === 'fulfilled');
  assert.equal(results[1 - winner].reason.code, 'already_paired');
  const first = items[winner], second = items[1 - winner];
  assert.ok(isDeepStrictEqual(await store.load(), first));
  assert.equal(await store.remove(second.bindingId), false);
  assert.equal(await store.remove('../device'), false);
  assert.equal(await other.remove(first.bindingId), true);
  assert.equal(await store.isCurrent(first.bindingId), false);
  assert.equal(await store.load(), null);
  await other.save(second);
  assert.equal(await store.remove(first.bindingId), false);
  assert.ok(isDeepStrictEqual(await store.load(), second));
  const removals = await Promise.all([store.remove(second.bindingId), other.remove(second.bindingId)]);
  assert.deepEqual(removals.sort(), [false, true]);
  assert.equal(await deviceStore(home).load(), null);
});

test('malformed inputs and modified records fail closed with no input in errors', async t => {
  const { store, active } = await fixture(t);
  const item = record();
  for (const patch of [{ bindingId: '../outside' }, { identity: ' ' }, { secret: 'no' }, { initialThread: 1 }]) {
    await assert.rejects(store.save({ ...item, ...patch }), unavailable);
  }
  assert.equal(await store.load(), null);
  await store.save(item);
  const path = join(active, item.bindingId);
  const bytes = await readFile(path);
  bytes[0] ^= 1;
  await writeFile(path, bytes);
  await assert.rejects(store.isCurrent(item.bindingId), unavailable);
  await assert.rejects(store.load(), unavailable);
  await assert.rejects(store.remove(item.bindingId), unavailable);
  await assert.rejects(store.save(record()), { code: 'already_paired' });
  assert.ok((await readFile(path)).equals(bytes));
});

test('a redirected store directory is never used', async t => {
  const { home, root, store } = await fixture(t);
  const outside = join(home, 'outside');
  await mkdir(outside, { mode: 0o700 });
  await symlink(outside, root, windows ? 'junction' : 'dir');
  await assert.rejects(store.load(), unavailable);
  await assert.rejects(store.save(record()), unavailable);
  assert.deepEqual(await readdir(outside), []);
});

const publicPoint = () => Buffer.concat([Buffer.of(4), randomBytes(64)]).toString('base64url');
const push = () => ({
  keys: { publicKey: publicPoint(), privateKey: randomBytes(32).toString('base64url') },
  subscription: {
    endpoint: 'https://push.example.invalid/' + randomUUID(),
    keys: { auth: randomBytes(16).toString('base64url'), p256dh: publicPoint() }
  }
});

async function pushFile(root) {
  const files = (await readdir(root)).filter(name => name.startsWith('push-'));
  assert.equal(files.length, 1);
  return join(root, files[0]);
}

test('push is opt-in, private, replaceable and independent of the original binding', async t => {
  const { home, root, active, store } = await fixture(t);
  const item = record(), id = item.bindingId, state = push();
  assert.equal(await store.readPush(id), null);
  assert.equal(await store.writePush(id, state), false);
  await store.save(item);
  const original = await readFile(join(active, id));
  assert.equal(await store.readPush(id), null);
  const subscription = { ...state.subscription, keys: { ...state.subscription.keys, other: 'ignore' }, other: 'ignore' };
  assert.equal(await store.writePush(id, { ...state, subscription, identity: 'ignore' }), true);
  const other = deviceStore(home);
  assert.ok(isDeepStrictEqual(await other.readPush(id), state));
  assert.deepEqual(await readdir(active), [id]);
  assert.ok(original.equals(await readFile(join(active, id))));
  const file = await pushFile(root);
  const bytes = await readFile(file);
  if (windows) {
    for (const field of [id, ...Object.values(state.keys), state.subscription.endpoint, ...Object.values(subscription.keys)]) {
      assert.equal(bytes.includes(field), false);
    }
  } else {
    assert.equal((await stat(root)).mode & 0o777, 0o700);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(bytes.includes('ignore'), false);
  }
  const replacement = push();
  assert.equal(await other.writePush(id, replacement), true);
  assert.ok(isDeepStrictEqual(await store.readPush(id), replacement));
  await writeFile(file + '.' + randomUUID(), randomBytes(32), { mode: 0o600 });
  assert.equal(await store.clearPush(id), true);
  assert.equal(await other.clearPush(id), false);
  assert.equal(await other.readPush(id), null);
  assert.deepEqual(await readdir(root), ['device']);
  assert.ok(isDeepStrictEqual(await other.load(), item));
});

test('revocation removes push even with a concurrent writer and isolates later pairings', async t => {
  const { home, root, store } = await fixture(t);
  const first = record(), second = record(), id = first.bindingId;
  await store.save(first);
  const other = deviceStore(home);
  await other.load();
  await store.writePush(id, push());
  const [, removed] = await Promise.all([store.writePush(id, push()), other.remove(id)]);
  assert.equal(removed, true);
  assert.deepEqual(await readdir(root), ['device']);
  await other.save(second);
  assert.equal(await other.readPush(second.bindingId), null);
  const state = push();
  await other.writePush(second.bindingId, state);
  for (const stale of [id, '../device', null]) {
    assert.equal(await store.readPush(stale), null);
    assert.equal(await store.writePush(stale, push()), false);
    assert.equal(await store.clearPush(stale), false);
  }
  assert.ok(isDeepStrictEqual(await store.readPush(second.bindingId), state));
  assert.equal(await store.remove(second.bindingId), true);
  assert.deepEqual(await readdir(root), ['device']);
});

test('re-pairing clears a push record left behind by a connector unaware of push', async t => {
  const { root, active, store } = await fixture(t);
  const first = record(), second = record();
  await store.save(first);
  await store.writePush(first.bindingId, push());
  await writeFile(await pushFile(root) + '.' + randomUUID(), randomBytes(32), { mode: 0o600 });
  await unlink(join(active, first.bindingId));
  await store.save(second);
  assert.deepEqual(await readdir(root), ['device']);
  assert.equal(await store.readPush(second.bindingId), null);
});

test('invalid subscriptions and corrupt side files never expose data or prevent unpairing', async t => {
  const { root, store } = await fixture(t);
  const item = record(), id = item.bindingId, state = push();
  await store.save(item);
  await store.writePush(id, state);
  for (const invalid of [
    null, { ...state, keys: { ...state.keys, privateKey: 'bad-key' } },
    { ...state, subscription: { ...state.subscription, endpoint: 'http://push.example.invalid/' } },
    { ...state, subscription: { ...state.subscription, keys: { ...state.subscription.keys, auth: '' } } }
  ]) await assert.rejects(store.writePush(id, invalid), unavailable);
  assert.ok(isDeepStrictEqual(await store.readPush(id), state));
  const file = await pushFile(root);
  if (!windows) {
    await chmod(file, 0o644);
    await assert.rejects(store.readPush(id), unavailable);
    await chmod(file, 0o600);
  }
  await writeFile(file, randomBytes(100));
  await assert.rejects(store.readPush(id), unavailable);
  assert.ok(isDeepStrictEqual(await store.load(), item));
  assert.equal(await store.remove(id), true);
  assert.deepEqual(await readdir(root), ['device']);
});
