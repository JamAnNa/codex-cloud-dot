import { createECDH, ECDH } from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import { BlockList } from 'node:net';
import { normalizeRelayOrigin } from './relay-settings.mjs';
import webPush from './vendor/web-push/index.cjs';

// Only accept subscription URLs minted by browser push services. Match the
// original spelling too, so URL normalization cannot hide userinfo or paths.
const endpoints = [
  /^https:\/\/fcm\.googleapis\.com\/(?:fcm\/send|wp)\/[A-Za-z0-9_:-]+$/,
  /^https:\/\/(?:[a-z0-9][a-z0-9-]{0,62}\.)+push\.apple\.com\/[A-Za-z0-9_-]+={0,2}$/,
  /^https:\/\/updates\.push\.services\.mozilla\.com\/wpush\/v[12]\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*={0,2}$/,
  /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.notify\.windows\.com\/w\/\?token=(?:[A-Za-z0-9_+/-]|%2[BbFf]|%3[Dd])+={0,2}$/
];

function decode(text, length) {
  if (typeof text !== 'string' || text.length !== Math.ceil(length * 4 / 3)) throw Error('invalid_key');
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.toString('base64url') !== text || bytes.length !== length) throw Error('invalid_key');
  return bytes;
}

export function generateKeys() {
  return webPush.generateVAPIDKeys();
}

export function validateSubscription(input) {
  try {
    const { endpoint, keys: { p256dh, auth } } = input;
    if (typeof endpoint !== 'string' || endpoint.length > 8192 ||
        !endpoints.some(pattern => pattern.test(endpoint)) || new URL(endpoint).href !== endpoint) {
      throw Error('invalid_endpoint');
    }
    const point = decode(p256dh, 65);
    if (point[0] !== 4) throw Error('invalid_point');
    ECDH.convertKey(point, 'prime256v1');
    decode(auth, 16);
    return { endpoint, keys: { p256dh, auth } };
  } catch {
    throw Error('invalid_subscription');
  }
}

// Resolve only once, inside the TLS connection's own lookup. Never let a
// private DNS answer, including an IPv4-mapped IPv6 address, reach a socket.
const reserved = new BlockList();
for (const [base, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]
]) reserved.addSubnet(base, bits);
const unicast = new BlockList();
unicast.addSubnet('2000::', 3, 'ipv6');
for (const [base, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  reserved.addSubnet(base, bits, 'ipv6');
}

function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(Error('lookup_failed'));
    const allowed = addresses.filter(({ address, family }) => family === 4
      ? !reserved.check(address)
      : family === 6 && unicast.check(address, 'ipv6') && !reserved.check(address, 'ipv6'));
    if (!allowed.length) return callback(Error('lookup_failed'));
    if (options.all) return callback(null, allowed);
    callback(null, allowed[0].address, allowed[0].family);
  });
}

export async function sendPush(subscription, keys, kind, origin) {
  try {
    if (kind !== 'approval' && kind !== 'completed') throw Error('invalid_kind');
    const { endpoint, keys: { p256dh, auth } } = validateSubscription(subscription);
    const subject = normalizeRelayOrigin(origin);
    if (!subject || !origin.startsWith('https://') || new URL(subject).hostname === 'localhost') {
      throw Error('invalid_subject');
    }
    const { publicKey, privateKey } = keys;
    const vapid = createECDH('prime256v1');
    vapid.setPrivateKey(decode(privateKey, 32));
    if (!vapid.getPublicKey().equals(decode(publicKey, 65))) throw Error('invalid_keypair');
    const url = new URL(endpoint);
    const encoding = 'aes128gcm';
    const { Authorization } = webPush.getVapidHeaders(url.origin, subject, publicKey,
      privateKey, encoding, Math.floor(Date.now() / 1000) + 600);
    const { cipherText } = webPush.encrypt(p256dh, auth, JSON.stringify({ kind }), encoding);
    // https.request does not follow redirects. A fresh connection enforces
    // the lookup above, and the deadline includes DNS and TLS negotiation.
    const status = await new Promise((resolve, reject) => {
      const request = https.request(url, {
        method: 'POST', agent: false, lookup: publicLookup, rejectUnauthorized: true,
        signal: AbortSignal.timeout(8000),
        headers: {
          Authorization, TTL: 120, Urgency: 'normal',
          'Content-Type': 'application/octet-stream', 'Content-Encoding': encoding,
          'Content-Length': cipherText.length
        }
      }, response => {
        resolve(response.statusCode);
        response.destroy();
      });
      request.on('error', reject);
      request.end(cipherText);
    });
    if (status === 404 || status === 410) return 'expired';
    if (status >= 200 && status < 300) return 'sent';
  } catch {
    // Library and network errors may carry subscription URLs or key data.
  }
  throw Error('push_failed');
}
