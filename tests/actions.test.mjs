import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeAction, turnActions } from '../plugins/cloud-dot/actions.mjs';

const plain = text => text;
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const command = (id, extra) => ({
  type: 'commandExecution', id, status: 'completed', command: 'git diff -- src/app.js', cwd: 'C:\\项目',
  ...extra
});
const file = (...changes) => ({ type: 'fileChange', id: 'patch', status: 'failed', changes });
const edit = (path, diff = '+new', type = 'update') => ({ path, kind: { type }, diff });

test('command summaries contain only display fields, without stdin, output, or metadata', () => {
  const item = command('call_1', {
    source: 'unifiedExecStartup', aggregatedOutput: 'private', processId: 'private',
    commandActions: [{ command: 'private' }], env: { VALUE: 'private' }
  });
  const expected = { id: 'call_1', kind: 'command', command: item.command, cwd: item.cwd };
  for (const status of ['completed', 'failed', 'declined']) {
    assert.deepEqual(describeAction({ ...item, status }, plain), { ...expected, status });
  }
  for (const line of ['git diff -U 3', 'git push -u origin main', 'node --test tests/task-progress.test.mjs']) {
    assert.equal(describeAction(command('cmd', { command: line }), plain).command, line);
  }
  assert.deepEqual(describeAction({ ...item, status: 'inProgress' }, plain, true), { ...expected, status: 'running' });
  for (const change of [
    { type: 'reasoning' }, { type: 'mcpToolCall' }, { type: 'functionCallOutput' },
    { status: 'unknown' }, { environmentId: 'remote' }, { fileEnvironment: { environmentId: 'remote' } },
    { source: 'unifiedExecInteraction' }, { hidden: true }, { delivery: 'async' }, { moderation: { moderated: true } },
    { moderation: { display: { mode: 'block' } } }, { cwd: '\\\\remote\\project' }, { id: 'invalid id' }
  ]) assert.equal(describeAction({ ...item, ...change }, plain), null);
});

test('patch summaries preserve local changes and moves, ignoring hidden and sensitive entries', () => {
  const move = edit('before.js', '-old\n+new');
  move.kind.move_path = 'after.js';
  const privateMove = edit('config', 'private');
  privateMove.kind.move_path = 'config/.env';
  const item = file(edit('new.js', '+line', 'add'), move, edit('old.js', '-line', 'delete'), privateMove,
    ...['.env', 'x/.env.local', 'X:\\foo\\.npmrc', 'logs/a.log', '.ssh/id_rsa', 'auth.json', 'cert.pem',
      'https://example.org/share', '//remote/server'].map(name => edit(name, 'private')),
    { ...edit('internal', 'private'), hidden: true }, edit('unknown', 'private', 'other'), null);
  const expected = { id: 'patch', kind: 'file', changes: [
    { kind: 'add', path: 'new.js', diff: '+line' },
    { kind: 'update', path: 'before.js', moveTo: 'after.js', diff: '-old\n+new' },
    { kind: 'delete', path: 'old.js', diff: '-line' }
  ] };
  assert.deepEqual(describeAction(item, plain), { ...expected, status: 'failed' });
  assert.deepEqual(describeAction(item, plain, true), { ...expected, status: 'running' });
  assert.equal(describeAction(file(privateMove), plain), null);
});

test('complete fields are scrubbed before clipping, including shell options and multiline secrets', () => {
  const marker = 'privateFixtureValue';
  const text = 'a'.repeat(10000) + '<developer>';
  const safe = value => value.includes('<developer>') ? '' : value.replaceAll(marker, '[已隐藏]');
  assert.equal(describeAction(command('cmd', { command: text }), safe), null);
  assert.equal(describeAction(file(edit('a', text)), safe), null);
  assert.equal(describeAction(file(edit('a', '+first\n+' + marker)), safe).changes[0].diff, '+first\n+[已隐藏]');
  for (const value of [
    'curl -H "Authorization: Bearer ' + marker + '"', 'curl -u name:' + marker,
    'cli --api-key "' + marker + ' more"', 'cli --password=' + marker, 'git fetch https://me:' + marker + '@example.org',
    'Set-Item -Credential ' + marker, 'export AWS_SECRET_ACCESS_KEY=' + marker, 'ghp_' + marker,
    'export CUSTOM=' + marker, '$env:LOCAL_VALUE = ' + marker, 'docker run -e VALUE=' + marker,
    '-----BEGIN RSA PRIVATE KEY-----\n+' + marker + '\n+-----END RSA PRIVATE KEY-----',
    'data:image/png;base64,' + marker, 'cat .env.production && echo ' + marker
  ]) {
    const wire = JSON.stringify(turnActions([command('cmd', { command: value }), file(edit('src', value))], plain));
    assert.ok(!wire.includes(marker), value);
  }
});

test('size bounds count UTF-8, escaped JSON, commas and status labels without splitting emoji', () => {
  const long = '🟢中文\n"\\'.repeat(3000);
  const many = Array.from({ length: 900 }, (_, i) => edit(i + '.js', '+normal'));
  for (const item of [command('cmd', { command: long }), file(edit('a', long)), file(...many)]) {
    const action = describeAction(item, plain);
    assert.ok(action.truncated && bytes(action) <= 8000 && bytes(action) > 7800);
    assert.doesNotMatch(JSON.stringify(action), /\\ud[89ab][0-9a-f]{2}/i);
    const [recent] = turnActions([item], plain, 420);
    assert.ok(recent.truncated && bytes([recent]) <= 420);
  }
});

test('history retains latest versions in order and marks budget omissions', () => {
  const items = [command('one'), command('two'), command('one', { status: 'declined' }), command('three')];
  const all = turnActions(items, plain);
  assert.deepEqual(all.map(a => a.id), ['two', 'one', 'three']);
  assert.equal(all[1].status, 'declined');
  assert.deepEqual(turnActions([...items, command('one', { hidden: true })], plain).map(a => a.id), ['two', 'three']);
  for (let budget = 2; budget < bytes(all); budget++) {
    const result = turnActions(items, plain, budget);
    assert.ok(bytes(result) <= budget);
    if (result.length) {
      assert.ok(result[0].truncated);
      assert.equal(result.at(-1).id, 'three');
    }
  }
  assert.deepEqual(turnActions(items, plain, bytes(all)), all);
});
