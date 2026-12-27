import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createMedia, validImage, imageLimit } from '../plugins/cloud-dot/media.mjs';
import { sendConnectedTurn } from '../plugins/cloud-dot/conversation.mjs';
import { screenshot } from './fixture-image.mjs';

const png = screenshot(), base64 = png.split(',')[1];
const jpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAACAAIBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAABf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AOf/Z';
const webp = 'data:image/webp;base64,UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoCAAIAAUAmJaQAA3AA/ulXAAA=';
const thread = { id: randomUUID(), cwd: join(tmpdir(), randomUUID(), 'project') };
const file = join(thread.cwd, 'folder', 'capture.png');
const home = join(tmpdir(), randomUUID());
const user = (...content) => ({ type: 'userMessage', content });
const agent = text => ({ type: 'agentMessage', text, phase: 'final_answer' });
const viewed = path => ({ type: 'imageView', id: randomUUID(), path });

// In-memory metadata only. No fixture path is created or opened.
function fixture({ entries = [], symlink, sizeBytes = Buffer.from(base64, 'base64').length } = {}) {
  const reads = [];
  const media = createMedia(home, async (method, { path, turnId, threadId }) => {
    if (method === 'thread/items/list') {
      assert.equal(threadId, thread.id);
      return { data: entries.map(item => ({ turnId, item })) };
    }
    if (method === 'fs/getMetadata') {
      const isFile = path.endsWith('.png');
      return { isFile, isDirectory: !isFile, sizeBytes, isSymlink: path === symlink };
    }
    assert.equal(method, 'fs/readFile');
    reads.push(path);
    return { dataBase64: base64 };
  });
  media.select(thread.id);
  function format(...items) {
    return media.messages(thread, { items, id: randomUUID(), status: 'completed' }, text => text);
  }
  return { format, reads, media };
}

test('only bounded raster data may reach turn/start, never paths, network URLs or mismatched MIME', async () => {
  for (const image of [png, jpeg, webp]) assert.ok(validImage(image));
  for (const image of [file, 'https://example.org/picture.png', png.slice(0, -8), webp + '====',
    png.replace('png', 'jpeg'), 'data:image/svg+xml;base64,PD94bWw+', {}, null,
    'data:image/png;base64,' + 'A'.repeat(4 * Math.ceil(imageLimit / 3) + 4)]) {
    assert.ok(!validImage(image));
    await assert.rejects(sendConnectedTurn({}, thread.id, 'hello', { image }), { code: 'invalid_image' });
  }
});

test('text and embedded images keep ordinary and remote links without embedding base64 in either message', async () => {
  const { format, media, reads } = fixture();
  const link = '[说明](https://example.org) ![网页图片](https://example.org/img(1).png)';
  const page = await format(user({ type: 'text', text: link + ' ![上传](' + png + ')' }),
    agent(link + ' ' + jpeg));
  assert.equal(page.length, 2);
  assert.ok(!JSON.stringify(page).includes('base64'));
  for (const [i, message] of page.entries()) {
    assert.equal(message.text.trim(), link);
    assert.equal(message.images.length, 1);
    const { id } = message.images[0];
    assert.ok(media.get(thread.id, id) === [png, jpeg][i]);
    assert.ok(!media.get(randomUUID(), id));
  }
  assert.deepEqual(reads, []);
  media.select(null);
  assert.ok(!media.get(thread.id, page[0].images[0].id));
});

test('local screenshots require a matching preview in the same visible turn', async () => {
  const caption = '![截图](folder/capture.png)';
  const { format, reads, media } = fixture({ entries: [viewed(file)] });
  const [message] = await format(agent(caption));
  assert.ok(media.get(thread.id, message.images[0].id) === png);
  assert.deepEqual(reads, [file]);
  assert.ok(!JSON.stringify(message).includes('capture.png'));
  const other = fixture();
  for (const [input, value] of [[viewed(file), 'not referenced'], [viewed(file), '![other](not-it.png)'],
    [viewed(join(tmpdir(), 'outside.png')), '![x](' + join(tmpdir(), 'outside.png') + ')']]) {
    await other.format(input, agent(value));
  }
  const [unknown] = await other.format(agent(caption));
  assert.ok(unknown.images[0].unavailable);
  const [remote] = await other.format(viewed(file), {
    ...agent(caption), fileEnvironment: { environmentId: 'other-machine' }
  });
  assert.ok(remote.images[0].unavailable);
  for (const hidden of [{ phase: 'commentary' }, { moderation: { moderated: true } }, { delivery: {} }]) {
    assert.deepEqual(await other.format(viewed(file), { ...agent(caption), ...hidden }), []);
  }
  assert.deepEqual(other.reads, []);
});

test('at most 64 scoped handles survive and replacing the selected thread clears them', async () => {
  const { format, media } = fixture();
  const ids = [];
  for (let index=0; index<65; index++) {
    const [message] = await format(user({ type: 'image', url: webp }));
    ids.push(message.images[0].id);
  }
  assert.ok(!media.get(thread.id, ids[0]));
  assert.ok(media.get(thread.id, ids[1]) === webp);
  media.select(randomUUID());
  assert.ok(!media.get(thread.id, ids.at(-1)));
});

test('clipboard exception requires a structured user attachment directly under the system temporary directory', async () => {
  const name = 'codex-clipboard-' + randomUUID() + '.png';
  const path = join(tmpdir(), name);
  const { format, reads, media } = fixture();
  const [message] = await format(user({ type: 'localImage', path }));
  assert.ok(media.get(thread.id, message.images[0].id) === png);
  for (const item of [{type:'image', path, url:'https://example.org/image.png'},
    {type:'localImage', path:join(tmpdir(),'other',name)},
    {type:'localImage', path:join(tmpdir(),'codex-clipboard-any.png')}]) {
    const [invalid] = await format(user(item));
    assert.ok(invalid.images[0].unavailable);
  }
  await format(viewed(path), agent('![clipboard](' + path + ')'));
  await format(user({ type:'text', text:'![clipboard](' + path + ')' }));
  assert.deepEqual(reads, [path]);
});

test('symlinks, unverified parents and oversize attachments never reach fs/readFile', async () => {
  for (const condition of [{symlink:file}, {symlink:join(thread.cwd,'folder')}, {sizeBytes:null},
    {sizeBytes:imageLimit+1}]) {
    const { format, reads } = fixture(condition);
    const [message] = await format(user({type:'localImage',path:file}));
    assert.ok(message.images[0].unavailable);
    assert.deepEqual(reads, []);
  }
});

test('generation accepts both durable saved paths and inline base64 only on completed results', async () => {
  const { format, reads, media } = fixture();
  const savedPath = join(home, 'generated_images', thread.id, 'fixture.png');
  const generated = {type:'imageGeneration',status:'completed'};
  const [message] = await format({ ...generated, result:base64 }, { ...generated, savedPath },
    { ...generated, savedPath:file, failure:{} }, agent('![image](' + savedPath + ')'));
  assert.deepEqual(reads, [savedPath]);
  assert.equal(message.images.length, 2);
  assert.ok(message.images.every(ref => media.get(thread.id, ref.id) === png));
  assert.ok(!JSON.stringify(message).includes('fixture.png'));
});

test('live events forward only the current turn and accept an image-only terminal turn', async () => {
  const socket = new EventEmitter();
  socket.readyState = 1;
  const turnId = randomUUID(), items = [];
  socket.send = data => {
    const { method, params, id } = JSON.parse(data);
    assert.equal(method, 'turn/start');
    assert.ok(params.input.length === 1 && params.input[0].type === 'image' && params.input[0].url === png);
    const emit = message => socket.emit('message', JSON.stringify(message));
    const event = (item, turn = turnId) => emit({method:'item/completed',
      params:{threadId:thread.id, turnId:turn, item}});
    emit({id,result:{turn:{id:turnId}}});
    event({type:'userMessage',clientId:params.clientUserMessageId});
    event(viewed(file), randomUUID());
    event({type:'imageGeneration',status:'completed',result:base64});
    emit({method:'turn/completed',params:{threadId:thread.id,turn:{id:turnId,status:'completed'}}});
  };
  const answer = await sendConnectedTurn(socket, thread.id, '', {
    image:png, onImage:item=>items.push(item)
  }, 'new');
  assert.equal(answer, '');
  assert.deepEqual(items.map(item => item.type), ['imageGeneration']);
});
