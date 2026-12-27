import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createPublicKey, randomBytes, verify } from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { generateKeys, sendPush, validateSubscription } from '../plugins/cloud-dot/push-sender.mjs';
import webPush from '../plugins/cloud-dot/vendor/web-push/index.cjs';

const origin = 'https://dot.example.test:8443';
const google = 'https://fcm.googleapis.com/fcm/send/synthetic:browser-token';
const apple = 'https://web.push.apple.com/synthetic_apple-token';

function browser(endpoint = google) {
  const privateKey = createECDH('prime256v1');
  const p256dh = privateKey.generateKeys().toString('base64url');
  const auth = randomBytes(16).toString('base64url');
  return { privateKey, subscription: { endpoint, keys: { p256dh, auth } } };
}

// All tests intercept the HTTPS transport. Never open a socket or perform DNS.
function capture(t, outcome = 201) {
  const requests = [];
  t.mock.method(https, 'request', (url, options, respond) => {
    const request = new EventEmitter();
    request.end = body => {
      const sent = { url, options, body };
      requests.push(sent);
      if (outcome instanceof Error) request.emit('error', outcome);
      else respond({
        statusCode: outcome, headers: { location: 'https://example.invalid/' },
        destroy() { sent.destroyed = true; }
      });
    };
    return request;
  });
  return requests;
}

test('subscriptions are copied, stripped and limited to browser push URL formats', () => {
  for (const endpoint of [
    google, apple, 'https://fcm.googleapis.com/wp/test_device',
    'https://updates.push.services.mozilla.com/wpush/v2/opaque_example',
    'https://updates.push.services.mozilla.com/wpush/v1/another-example==',
    'https://wns2-db5p.notify.windows.com/w/?token=example%2Ftoken%2B%3D%3D'
  ]) {
    const { subscription } = browser(endpoint);
    const keys = { ...subscription.keys, privateKey: 'ignored' };
    const clean = validateSubscription({ endpoint, keys, expirationTime: null, text: 'ignored' });
    keys.auth = 'modified';
    assert.deepEqual(clean, subscription);
  }
});

test('invalid targets, keys, payloads and subjects fail before any request and reveal no data', async t => {
  const requests = capture(t);
  const { subscription } = browser();
  const vapid = generateKeys();
  const reject = (input, keys = vapid, kind = 'approval', subject = origin) =>
    assert.rejects(sendPush(input, keys, kind, subject), { message: 'push_failed' });
  for (const endpoint of [
    undefined, 'http://fcm.googleapis.com/fcm/send/test',
    'https://127.0.0.1/fcm/send/test', 'https://[::1]/wp/test', 'https://localhost/wp/test',
    'https://fcm.googleapis.com@127.0.0.1/wp/test', 'https://user:password@web.push.apple.com/token',
    'https://web.push.apple.com:443/test', 'https://web.push.apple.com.evil.invalid/test',
    'https://fcm.googleapis.com/topics/test', 'https://fcm.googleapis.com/wp/%2etest',
    'https://fcm.googleapis.com/fcm/send/..', 'https://fcm.googleapis.com/wp/',
    'https://wns2-db5p.notify.windows.com/w/?token=test&target=test',
    'https://updates.push.services.mozilla.com/other', 'https://push.example.org/anything',
    google + '\n', apple + '#fragment', google + '?input=test', apple + 'a'.repeat(8192)
  ]) {
    const input = { ...subscription, endpoint };
    assert.throws(() => validateSubscription(input), { message: 'invalid_subscription' });
    await reject(input);
  }
  for (const invalid of [
    { p256dh: 'not-a-key' }, { p256dh: Buffer.alloc(65, 4).toString('base64url') },
    { auth: randomBytes(15).toString('base64url') }, { auth: subscription.keys.auth + '=' }
  ]) {
    const input = { ...subscription, keys: { ...subscription.keys, ...invalid } };
    assert.throws(() => validateSubscription(input), { message: 'invalid_subscription' });
    await reject(input);
  }
  await reject(subscription, { ...vapid, publicKey: generateKeys().publicKey });
  await reject(subscription, { ...vapid, privateKey: 'invalid-private-key' });
  for (const kind of ['secret command', { kind: 'approval' }, 'reply', null]) {
    await reject(subscription, vapid, kind);
  }
  for (const subject of ['http://example.org', 'example.org', origin + '/private', origin + '?secret']) {
    await reject(subscription, vapid, 'completed', subject);
  }
  assert.equal(requests.length, 0);
});

test('VAPID authenticates the configured origin and decrypted messages contain only a fixed kind', async t => {
  const requests = capture(t);
  const keys = generateKeys();
  const point = Buffer.from(keys.publicKey, 'base64url');
  assert.equal(point.length, 65);
  assert.equal(point[0], 4);
  assert.equal(Buffer.from(keys.privateKey, 'base64url').length, 32);
  const publicKey = createPublicKey({ format: 'jwk', key: {
    kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'),
    y: point.subarray(33).toString('base64url')
  } });
  for (const [kind, endpoint] of [['approval', apple], ['completed', google]]) {
    const { subscription, privateKey } = browser(endpoint);
    const result = await sendPush({ ...subscription, text: 'never transmit' }, keys, kind, origin);
    assert.equal(result, 'sent');
    const { url, options, body, destroyed } = requests.at(-1);
    assert.equal(url.href, endpoint);
    assert.equal(destroyed, true);
    assert.equal(options.method, 'POST');
    assert.equal(options.agent, false);
    assert.equal(options.rejectUnauthorized, true);
    const headers = options.headers;
    assert.equal(headers.TTL, 120);
    assert.equal(headers['Content-Encoding'], 'aes128gcm');
    assert.equal(headers['Content-Length'], body.length);
    assert.ok(body.length < 150);
    const [, jwt, advertised] = /^vapid t=([^,]+), k=(\S+)$/.exec(headers.Authorization);
    assert.equal(advertised, keys.publicKey);
    const [header, claims, signature] = jwt.split('.');
    const decode = value => JSON.parse(Buffer.from(value, 'base64url'));
    assert.equal(decode(header).alg, 'ES256');
    assert.ok(verify('sha256', Buffer.from(header + '.' + claims),
      { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
    const { aud, exp, sub } = decode(claims);
    assert.equal(aud, url.origin);
    assert.equal(sub, origin);
    const now = Math.floor(Date.now() / 1000);
    assert.ok(exp > now && exp <= now + 600);
    const payload = webPush.decrypt(body, {
      privateKey, version: 'aes128gcm', authSecret: subscription.keys.auth
    });
    assert.deepEqual(JSON.parse(payload), { kind });
  }
});

test('DNS filters non-public addresses at connection time including local IPv6 and mapped IPv4', async t => {
  const requests = capture(t);
  const { subscription } = browser();
  await sendPush(subscription, generateKeys(), 'completed', origin);
  const { lookup } = requests[0].options;
  let answers = [];
  t.mock.method(dns, 'lookup', (host, options, done) => {
    assert.equal(host, 'fcm.googleapis.com');
    assert.equal(options.all, true);
    done(null, answers);
  });
  const resolve = all => new Promise((accept, reject) =>
    lookup('fcm.googleapis.com', { all }, (error, result) => error ? reject(error) : accept(result)));
  for (const address of [
    '10.1.2.3', '127.0.0.1', '172.16.0.1', '192.168.1.1', '100.64.0.1', '169.254.169.254',
    '224.0.0.1', '::1', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1', '2002:7f00:1::1'
  ]) {
    answers = [{ address, family: address.includes(':') ? 6 : 4 }];
    await assert.rejects(resolve(true), { message: 'lookup_failed' });
  }
  const valid = [{ address: '8.8.8.8', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }];
  answers.push(...valid);
  assert.deepEqual(await resolve(true), valid);
  assert.equal(await resolve(false), valid[0].address);
});

test('expired subscriptions are distinct from temporary failures and no redirects are followed', async t => {
  const { subscription } = browser();
  const keys = generateKeys();
  for (const outcome of [202, 404, 410, 302, 307, 401, 429, 500, new Error(subscription.endpoint)]) {
    await t.test(String(outcome instanceof Error ? 'transport failure' : outcome), async t => {
      const requests = capture(t, outcome);
      const result = sendPush(subscription, keys, 'approval', origin);
      if (outcome === 202) assert.equal(await result, 'sent');
      else if (outcome === 404 || outcome === 410) assert.equal(await result, 'expired');
      else await assert.rejects(result, error => error.message === 'push_failed' && !error.cause);
      assert.equal(requests.length, 1);
    });
  }
});

test('a single deadline bounds the entire request, including connection setup', async t => {
  const controller = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  t.mock.method(https, 'request', (url, { signal }) => {
    const request = new EventEmitter();
    signal.addEventListener('abort', () => request.emit('error', Error(url.href)), { once: true });
    request.end = () => controller.abort();
    return request;
  });
  await assert.rejects(sendPush(browser().subscription, generateKeys(), 'approval', origin),
    { message: 'push_failed' });
  assert.deepEqual(timeout.mock.calls[0].arguments, [8000]);
});
