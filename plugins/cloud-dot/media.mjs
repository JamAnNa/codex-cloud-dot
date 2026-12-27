import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export const imageLimit = 3 * 1024 * 1024;
const encodedLimit = 4 * Math.ceil(imageLimit / 3);
const dimensions = (w, h) => w > 0 && h > 0 && w * h <= 40_000_000;

// Check the raster container and dimensions before passing it to either client.
// SVG, HTML, remote URLs, file paths and strings with extra bytes are not images.
function raster(bytes) {
  if (bytes.length < 24 || bytes.length > imageLimit) return;
  if (bytes.toString('hex', 0, 16) === '89504e470d0a1a0a0000000d49484452' &&
      dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20))) {
    let data = false;
    for (let i = 8; i + 12 <= bytes.length;) {
      const length = bytes.readUInt32BE(i), type = bytes.toString('latin1', i + 4, i + 8);
      i += length + 12;
      if (type === 'IDAT' && length) data = true;
      if (type === 'IEND' && !length && data && i === bytes.length) return 'png';
    }
  }
  if (bytes.readUInt16BE(0) === 0xffd8 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9) {
    let frame = false;
    for (let i = 2; i + 4 <= bytes.length && bytes[i] === 0xff;) {
      while (bytes[i] === 0xff) i++;
      const marker = bytes[i++];
      if (i + 2 > bytes.length) return;
      const length = bytes.readUInt16BE(i);
      if (length < 2 || i + length > bytes.length - 2) return;
      if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8) {
        frame = dimensions(bytes.readUInt16BE(i + 3), bytes.readUInt16BE(i + 5));
      }
      if (marker === 0xda && frame && length >= 6) return 'jpeg';
      i += length;
    }
  }
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.readUInt32LE(4) + 8 === bytes.length &&
      bytes.toString('latin1', 8, 12) === 'WEBP') {
    for (let i = 12; i + 8 <= bytes.length;) {
      const type = bytes.toString('latin1', i, i + 4), length = bytes.readUInt32LE(i + 4);
      i += 8;
      if (i + length > bytes.length) return;
      if (type === 'VP8 ' && length >= 10 && bytes.readUIntLE(i + 3, 3) === 0x2a019d &&
          dimensions(bytes.readUInt16LE(i + 6) & 0x3fff, bytes.readUInt16LE(i + 8) & 0x3fff)) return 'webp';
      if (type === 'VP8L' && length >= 5 && bytes[i] === 0x2f) {
        const bits = bytes.readUInt32LE(i + 1);
        if (dimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1)) return 'webp';
      }
      i += length + (length % 2);
    }
  }
}

function fromBase64(encoded, mime, size) {
  if (typeof encoded !== 'string' || encoded.length > encodedLimit || encoded.length % 4) return;
  const bytes = Buffer.from(encoded, 'base64');
  if ((size != null && size !== bytes.length) || bytes.toString('base64') !== encoded) return;
  const type = raster(bytes);
  if (type && (!mime || type === mime)) return 'data:image/' + type + ';base64,' + encoded;
}

export function validImage(value) {
  if (typeof value !== 'string' || value.length > encodedLimit + 23) return false;
  const match = /^data:image\/(png|jpeg|webp);base64,/.exec(value);
  return !!match && !!fromBase64(value.slice(match[0].length), match[1]);
}

const inline = /!\[([^\]\n]{0,300})\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)|data:image\/[\w.+-]+;base64,[\w+/=-]+/gi;
export function withoutImages(text) {
  return text.replace(inline, '[图片]');
}

function splitImages(value) {
  const links = [];
  const raw = value.replace(inline, (match, alt, target) => {
    const source = target?.trim().replace(/^<|>$/g, '') || match;
    if (/^https?:\/\//i.test(source)) return match; // Phone renders an explicit link, never a network image.
    links.push({ alt, target: source });
    return '';
  });
  return { raw, links };
}

function safePath(path) {
  return typeof path === 'string' && isAbsolute(path) && !/^[\\/]{2}/.test(path) &&
    !/[\x00-\x1f:]/.test(path.slice(parse(path).root.length)) &&
    !path.split(/[\\/]/).some(part => /[. ]$/.test(part)) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path));
}

function inside(root, path) {
  if (!safePath(root) || resolve(root) === parse(root).root) return false;
  const tail = relative(root, path);
  return tail && !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep);
}

// Only structured, local App Server image items can reach this function. Check
// every ancestor, and recheck metadata before releasing the read result.
async function localImage(request, home, cwd, item) {
  const generated = item.type === 'imageGeneration';
  const path = generated ? item.savedPath : item.path;
  if (!safePath(path) || !/\.(png|jpe?g|webp)$/i.test(path)) return;
  const clipboard = item.type === 'localImage' && relative(tmpdir(), dirname(path)) === '' &&
    /^codex-clipboard-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.(png|jpe?g|webp)$/i.test(basename(path));
  if (!clipboard && !inside(cwd, path) && !(generated && inside(join(home, 'generated_images'), path))) return;
  const metadata = path => request('fs/getMetadata', { path }, 'image_unavailable');
  const root = parse(path).root;
  const parts = relative(root, path).split(sep);
  async function directories() {
    let folder = root;
    for (const part of parts.slice(0, -1)) {
      folder = join(folder, part);
      const dir = await metadata(folder);
      if (dir.isSymlink !== false || !dir.isDirectory) return false;
    }
    return true;
  }
  if (!await directories()) return;
  const file = await metadata(path);
  if (file.isSymlink !== false || !file.isFile || !Number.isSafeInteger(file.sizeBytes) ||
      file.sizeBytes <= 0 || file.sizeBytes > imageLimit) return;
  const { dataBase64 } = await request('fs/readFile', { path }, 'image_unavailable');
  const after = await metadata(path);
  if (after.isSymlink !== false || !after.isFile || !await directories() || file.sizeBytes !== after.sizeBytes ||
      file.createdAtMs !== after.createdAtMs || file.modifiedAtMs !== after.modifiedAtMs) return;
  const mime = path.split('.').at(-1).toLowerCase().replace(/^jpg$/, 'jpeg');
  return fromBase64(dataBase64, mime, file.sizeBytes);
}

function pathKey(cwd, value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || !safePath(cwd)) return;
  const path = resolve(cwd, value);
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

// Summary turns can omit tool items. Only look up the same visible turn, and
// only use structured image items. Never turn Markdown into a filesystem call.
async function extraImages(request, threadId, turnId, cwd, targets) {
  const images = [];
  const pending = new Set(targets);
  let cursor;
  do {
    const page = await request('thread/items/list', {
      threadId, turnId, sortDirection: 'desc', limit: 32, cursor
    }, 'history_failed');
    for (const row of page.data) {
      if (row.turnId !== turnId) continue;
      const { item } = row;
      const path = item.type === 'imageGeneration' ? item.savedPath :
        item.type === 'imageView' ? item.path : undefined;
      if (path && pending.delete(pathKey(cwd, path))) images.push(item);
    }
    cursor = page.nextCursor;
  } while (pending.size && cursor);
  return images;
}

function unavailable(reason = '图片无法安全读取，请在电脑查看') {
  return { id: randomUUID(), alt: reason, unavailable: true };
}

export function createMedia(home, request) {
  const cache = new Map();
  let stored = 0, current;
  function select(id) {
    if (current === id) return;
    current = id;
    stored = 0;
    cache.clear();
  }
  function remember(threadId, value, alt) {
    if (!value || current !== threadId) return unavailable();
    const ref = { id: randomUUID(), alt };
    cache.set(ref.id, { value, ref });
    stored += value.length;
    while (cache.size > 64 || stored > 16 * 1024 * 1024 + 128) {
      const first = cache.keys().next().value;
      const expired = cache.get(first);
      stored -= expired.value.length;
      expired.ref.unavailable = true;
      expired.ref.alt = '图片缓存已释放，请重新打开这条对话';
      cache.delete(first);
    }
    return ref;
  }

  async function messages({ id, cwd }, turn, safeText, live = false) {
    const output = [], byPath = new Map();
    let last;
    async function image(item, alt) {
      const path = item.type === 'imageGeneration' ? item.savedPath :
        ['localImage', 'imageView'].includes(item.type) ? item.path : undefined;
      const key = pathKey(cwd, path);
      if (key && byPath.has(key)) return byPath.get(key);
      let url = item.type === 'imageGeneration' ? item.result : item.type === 'image' ? item.url : undefined;
      if (typeof url === 'string' && item.type === 'imageGeneration' && !url.startsWith('data:')) {
        url = fromBase64(url);
      }
      if (!validImage(url)) {
        url = path && await localImage(request, home, cwd, item).catch(() => null);
      }
      const ref = remember(id, url, alt);
      if (key) byPath.set(key, ref);
      return ref;
    }
    function linkKey(target) {
      let path = target;
      try { path = decodeURIComponent(target); } catch { /* An exact structured match is still required. */ }
      return pathKey(cwd, path);
    }
    async function appendLinks(images, links, view) {
      for (const { alt, target } of links) {
        const caption = alt && !/[\\/:]/.test(alt) ? safeText(alt).slice(0, 100) : '';
        const label = caption || '图片';
        if (/^data:/i.test(target)) {
          images.push(remember(id, validImage(target) && target, label));
          continue;
        }
        const key = linkKey(target);
        const source = key && view?.get(key);
        const ref = byPath.get(key) || (source && await image(source, label));
        if (!ref) images.push(unavailable('图片没有可验证的本地来源，请在电脑查看'));
        else if (!images.includes(ref)) images.push(ref);
      }
    }
    for (const item of turn.items) {
      if (item.type === 'agentMessage') last = item;
      if (item.type !== 'userMessage' || live || item.hidden || item.visible === false || item.delivery ||
          item.moderation?.moderated || (item.moderation?.display && item.moderation.display.mode !== 'show')) continue;
      const { raw, links } = splitImages(item.content.filter(x => x.type === 'text' && typeof x.text === 'string')
        .map(x => x.text).join('\n'));
      const text = safeText(raw);
      if (raw.trim() && !text) continue;
      const images = [];
      for (const part of item.content) {
        if (part.type === 'image' || part.type === 'localImage') images.push(await image(part, '用户图片'));
      }
      await appendLinks(images, links);
      if (text || images.length) output.push({ side: 'me', text, ...(images.length && { images }) });
    }
    if (turn.status !== 'completed' || last?.hidden || last?.visible === false || last?.delivery || last?.moderation?.moderated ||
        (last?.phase != null && last.phase !== 'final_answer') ||
        (last?.moderation?.display && last.moderation.display.mode !== 'show')) return output;

    const { raw, links } = splitImages(last?.text ?? '');
    const text = safeText(raw);
    if (raw.trim() && !text) return output;
    const images = [];
    const local = links.filter(x => !/^data:/i.test(x.target)).map(x => linkKey(x.target))
      .filter(key => key && !byPath.has(key) && !turn.items.some(item =>
        item.type === 'imageView' && key === pathKey(cwd, item.path)));
    let items = turn.items;
    if (local.length && turn.id && !live) {
      const extras = await extraImages(request, id, turn.id, cwd, local).catch(() => []);
      items = items.concat(extras.filter(extra => !items.some(item => item.id === extra.id)));
    }
    const view = new Map();
    for (const item of items) {
      if (item.type === 'imageGeneration' && item.status === 'completed' && !item.failure) {
        images.push(await image(item, '生成的图片'));
      }
      if (item.type === 'imageView' && safePath(item.path) &&
          (!last?.fileEnvironment || last.fileEnvironment.environmentId === 'local')) {
        view.set(pathKey(cwd, item.path), item);
      }
    }
    await appendLinks(images, links, view);
    if (text || images.length) output.push({ side: 'computer', text, ...(images.length && { images }) });
    return output;
  }
  return { select, messages, get: (threadId, id) => current === threadId && cache.get(id)?.value };
}
