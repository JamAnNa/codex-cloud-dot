// The host supplies the conversation ID. Tool arguments cannot select a target,
// a server, a command or free-form content. Only an explicit test schedules a wake.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const checks = new Map();
// Only keep opaque request identifiers, per process. A late replay must
// return the original receipt even after the CLI has finished submitting it.
const receipts = new Map();
const waitMs = 2000;
const command = process.platform === 'win32' ? 'codex.exe' : 'codex';
// Stdio children may not inherit CODEX_HOME. Pin both CLI operations to the
// same documented profile instead of allowing Windows to select a different home.
const localOptions = {
  windowsHide: true,
  shell: false,
  maxBuffer: 64 * 1024,
  env: { ...process.env, CODEX_HOME: process.env.CODEX_HOME || join(homedir(), '.codex') }
};

export function validId(id) {
  return typeof id === 'string' && uuid.test(id);
}

function receipt(check) {
  if (!check) return null;
  return { code: check.code, state: check.state };
}

export function lastCheck(thread) {
  return receipt(checks.get(thread));
}

export function existingCheck(thread, requestId) {
  const key = thread + '/' + requestId;
  const same = receipts.get(key);
  if (same) return receipt(same);
  const active = checks.get(thread);
  if (active && ['scheduled', 'submitting'].includes(active.state)) {
    receipts.set(key, active);
    active.keys.add(key);
    return receipt(active);
  }
  return null;
}

export function checkHost() {
  // Do not start a daemon or persist an offline message. Return no local paths.
  return new Promise(resolve => {
    execFile(command, ['app-server', 'daemon', 'version'], { ...localOptions, timeout: 5000 },
      (error, output) => {
        if (error) return resolve(error.code === 'ENOENT' ? 'cli_missing' : 'unavailable');
        try {
          resolve(JSON.parse(output).status === 'running' ? 'ready' : 'unavailable');
        } catch {
          resolve('unavailable');
        }
      });
  });
}

function finish(thread, check, state) {
  check.state = state;
  check.timer = setTimeout(() => {
    if (checks.get(thread) === check) checks.delete(thread);
    for (const key of check.keys) receipts.delete(key);
  }, 10 * 60 * 1000);
  check.timer.unref();
}

async function deliver(thread, check) {
  check.state = 'submitting';
  const host = await checkHost();
  if (checks.get(thread) !== check) return;
  if (host !== 'ready') return finish(thread, check, 'not_sent');
  // An official queue operation accepts text in argv. Keep all private content out of it.
  const prompt = 'Cloud DOT 连接自检。请只回复「Cloud DOT 已唤醒 ' + check.code + '」，不要调用工具。';
  const args = ['queue', '--remote', 'unix://', '--thread', thread, '--message', prompt, '--resume'];
  execFile(command, args, { ...localOptions, timeout: 15000 }, (error, _, stderr) => {
    // A zero exit code can still mean resume failed. Never infer a model reply or retry.
    if (error) finish(thread, check, error.code === 'ENOENT' ? 'cli_missing' : 'unconfirmed');
    else finish(thread, check, stderr.trim() ? 'resume_unconfirmed' : 'queued');
  });
}

export function scheduleCheck(thread, requestId) {
  const previous = existingCheck(thread, requestId);
  if (previous) return previous;
  const key = thread + '/' + requestId;
  const check = { keys: new Set([key]), code: randomUUID().slice(0, 8), state: 'scheduled' };
  checks.set(thread, check);
  receipts.set(key, check);
  check.timer = setTimeout(() => deliver(thread, check), waitMs);
  return lastCheck(thread);
}

export function stopChecks() {
  for (const value of receipts.values()) clearTimeout(value.timer);
  receipts.clear();
  checks.clear();
}
