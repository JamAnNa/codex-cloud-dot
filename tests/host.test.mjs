import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createHost } from '../plugins/cloud-dot/host.mjs';

function childProcess() {
  return Object.assign(new EventEmitter(), {
    pid: 1, exitCode: null, signalCode: null, kills: 0,
    kill() { this.kills++; }
  });
}

const immediately = async () => {};

test('startup and concurrent status calls wait for a single verified service', async () => {
  let starts = 0;
  const child = childProcess();
  const states = ['offline', 'offline', 'ready'];
  const host = createHost({
    probe: async () => states.shift() ?? 'ready',
    start: () => { starts++; return child; }, sleep: immediately
  });
  const results = await Promise.all([host.ensure(), host.ensure(), host.ensure()]);
  assert.deepEqual(results, ['ready', 'ready', 'ready']);
  assert.equal(starts, 1);
  assert.equal(states.length, 0);
  host.close();
  host.close();
  assert.equal(child.kills, 1);
});

test('a running service, missing CLI or inconclusive check never triggers a launch', async () => {
  let launches = 0;
  for (const state of ['ready', 'cli_missing', 'unavailable']) {
    const host = createHost({
      probe: async () => state,
      start: () => { launches++; return childProcess(); }, sleep: immediately
    });
    assert.equal(await host.ensure(), state);
    host.close();
  }
  assert.equal(launches, 0);
});

test('losing the socket race reuses the other service without owning it', async () => {
  const child = childProcess();
  let online = false;
  const host = createHost({
    probe: async () => online ? 'ready' : 'offline',
    start: () => child,
    sleep: async () => { child.emit('exit', 1); online = true; }
  });
  assert.equal(await host.ensure(), 'ready');
  host.close();
  assert.equal(child.kills, 0);
});

test('launch failure stays offline, the next explicit operation can recover', async () => {
  let starts = 0;
  const first = childProcess(), second = childProcess();
  const host = createHost({
    probe: async () => starts > 1 ? 'ready' : 'offline',
    start: () => ++starts === 1 ? first : second,
    sleep: async () => { if (first.listenerCount('error')) first.emit('error', new Error('fixture')); }
  });
  assert.equal(await host.ensure(), 'unavailable');
  assert.equal(starts, 1);
  assert.equal(await host.ensure(), 'ready');
  assert.equal(starts, 2);
  host.close();
  assert.deepEqual([first.kills, second.kills], [0, 1]);
});

test('closing the connector during the initial check cancels startup', async () => {
  let starts = 0;
  const host = createHost({
    probe: async () => 'offline', sleep: immediately,
    start: () => { starts++; return childProcess(); }
  });
  const task = host.ensure();
  host.close();
  assert.equal(await task, 'unavailable');
  assert.equal(starts, 0);
});
