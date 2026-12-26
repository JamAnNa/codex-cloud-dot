// Cloud DOT uses the same per-user Codex socket as "queue --remote unix://".
// Never change the machine's startup settings or bind a network listener.
import { execFile, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

export const command = process.platform === 'win32' ? 'codex.exe' : 'codex';
export const localOptions = {
  windowsHide: true,
  shell: false,
  maxBuffer: 64 * 1024,
  env: { ...process.env, CODEX_HOME: process.env.CODEX_HOME || join(homedir(), '.codex') }
};

// Never expose the CLI output (local paths) or rely on the existence of a .sock file.
export function checkHost() {
  return new Promise(resolve => {
    execFile(command, ['app-server', 'daemon', 'version'], { ...localOptions, timeout: 3500 },
      (error, output, stderr) => {
        if (error) {
          if (error.code === 'ENOENT') return resolve('cli_missing');
          if (error.code === 1 && /failed to connect to/i.test(stderr)) return resolve('offline');
          return resolve('unavailable');
        }
        try {
          resolve(JSON.parse(output).status === 'running' ? 'ready' : 'unavailable');
        } catch {
          resolve('unavailable');
        }
      });
  });
}

function launch() {
  return spawn(command, ['--no-daemon', 'app-server', '--listen', 'unix://'], {
    ...localOptions, cwd: homedir(), stdio: 'ignore'
  });
}

export function createHost({ probe = checkHost, start = launch, sleep = wait } = {}) {
  let child, pending;
  let closed = false;

  function stopOwned() {
    const owned = child;
    child = undefined;
    if (owned?.pid && owned.exitCode === null && owned.signalCode === null) owned.kill();
  }

  async function connect() {
    const initial = await probe();
    if (closed) return 'unavailable';
    if (initial !== 'offline') return initial;
    if (!child) {
      // Codex owns the socket lock. Another connector can win this race, in
      // which case our process exits and the next probe discovers the winner.
      const owned = start();
      child = owned;
      const exited = () => { if (child === owned) child = undefined; };
      owned.once('exit', exited);
      owned.once('error', exited);
    }
    const deadline = Date.now() + 6000;
    for (const delay of [80, 150, 300, 600, 1000, 1500, 2000]) {
      await sleep(delay);
      if (closed) return 'unavailable';
      const state = await probe();
      if (closed) return 'unavailable';
      if (state !== 'offline') return state;
      if (Date.now() >= deadline) break;
    }
    return 'unavailable';
  }

  return {
    ensure() {
      if (closed) return Promise.resolve('unavailable');
      if (!pending) {
        pending = connect().catch(() => 'unavailable').finally(() => { pending = undefined; });
      }
      return pending;
    },
    close() {
      closed = true;
      stopOwned();
    }
  };
}
