import jsQR from '../web/vendor/jsQR.js';

// Only the single-frame, black-and-white GIF87a emitted by vendor/qrcode.mjs.
// Read actual pixels so a broken encoder or unscannable QR fails the fixture.
export function decodeQR(dataURL) {
  const prefix = 'data:image/gif;base64,';
  if (!dataURL?.startsWith(prefix)) throw Error('Expected a QR GIF');
  const gif = Buffer.from(dataURL.slice(prefix.length), 'base64');
  const width = gif.readUInt16LE(6), height = gif.readUInt16LE(8);
  if (gif.toString('ascii', 0, 6) !== 'GIF87a' || gif[10] !== 0x80 ||
      gif[19] !== 0x2c || gif[28] !== 0 || gif[29] !== 2 ||
      !width || width !== height || width > 1024 ||
      gif.readUInt16LE(24) !== width || gif.readUInt16LE(26) !== height) {
    throw Error('Unexpected QR GIF layout');
  }

  const blocks = [];
  let pos = 30;
  while (gif[pos]) {
    const length = gif[pos++];
    blocks.push(gif.subarray(pos, pos + length));
    pos += length;
  }
  if (gif[pos] !== 0 || gif[pos + 1] !== 0x3b) throw Error('Incomplete QR GIF');
  const bytes = Buffer.concat(blocks);
  const pixels = new Uint8ClampedArray(width * height * 4);
  // GIF LZW with minimum code size 2. Codes 4 and 5 reset and end the stream.
  let bits = 3, offset = 0, output = 0, previous;
  const dictionary = [[0], [1], null, null, null, null];
  while (offset + bits <= bytes.length * 8) {
    let code = 0;
    for (let i = 0; i < bits; i++, offset++) {
      code |= ((bytes[offset >> 3] >> (offset & 7)) & 1) << i;
    }
    if (code === 5) break;
    if (code === 4) {
      dictionary.length = 6;
      previous = undefined;
      bits = 3;
      continue;
    }
    const row = code === dictionary.length && previous
      ? [...previous, previous[0]] : dictionary[code];
    if (!row || output + row.length * 4 > pixels.length) throw Error('Invalid QR GIF pixels');
    for (const index of row) {
      const start = 13 + index * 3;
      pixels.set(gif.subarray(start, start + 3), output);
      pixels[output + 3] = 255;
      output += 4;
    }
    if (previous && dictionary.length < 4096) {
      dictionary.push([...previous, row[0]]);
      if (dictionary.length === 1 << bits && bits < 12) bits++;
    }
    previous = row;
  }
  if (output !== pixels.length) throw Error('Truncated QR GIF');
  const value = jsQR(pixels, width, height)?.data;
  if (!/^cloud-dot:pair:v1:[A-Za-z0-9_-]{43}$/.test(value)) throw Error('Invalid fixture QR');
  return value;
}
