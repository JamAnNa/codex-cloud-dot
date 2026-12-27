import { deflateSync } from 'node:zlib';

// A valid, entirely synthetic PNG that cannot fit in one relay message.
export function screenshot() {
  function chunk(type, payload) {
    const data = Buffer.concat([Buffer.from(type),payload]);
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let n=0;n<8;++n) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    const frame=Buffer.alloc(data.length+8);
    frame.writeUInt32BE(payload.length);
    data.copy(frame,4);
    frame.writeUInt32BE((~crc)>>>0,frame.length-4);
    return frame;
  }
  const width=360, height=200;
  const header=Buffer.alloc(13);
  header.writeUInt32BE(width);header.writeUInt32BE(height,4);
  header[8]=8;header[9]=2;
  const pixels=Buffer.alloc((width*3+1)*height,237);
  for(let i=0;i<height;i++)pixels[i*(width*3+1)]=0;
  const png=Buffer.concat([
    Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(pixels,{level:0})),chunk('IEND',Buffer.alloc(0))
  ]);
  return 'data:image/png;base64,'+png.toString('base64');
}
