// Builds real test images. The "C2PA" blocks are FAKE stand-ins (random bytes in the
// right container slot) used only to prove our code copies them through untouched.
import sharp from 'sharp';
import { crc32 } from 'node:zlib';

export const EXIF = {
  IFD0: { Make: 'TestCam', Model: 'Model X', Software: 'EditorPro 9', Copyright: 'Jane Doe', ImageDescription: 'Home address photo' },
  IFD2: { DateTimeOriginal: '2024:05:01 10:00:00' },
  IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '48/1 51/1 30/1', GPSLongitudeRef: 'E', GPSLongitude: '2/1 21/1 7/1' },
};

export async function makeImage(format, { exif = false, orientation, w = 120, h = 80 } = {}) {
  // a gradient so that re-encoding mistakes would be visible in a pixel comparison
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 3; raw[i] = x * 2; raw[i + 1] = y * 3; raw[i + 2] = (x + y) % 256;
  }
  let p = sharp(raw, { raw: { width: w, height: h, channels: 3 } });
  if (exif) p = p.withExif(EXIF);
  if (orientation) p = p.withMetadata({ orientation });
  if (format === 'jpeg') return p.jpeg({ quality: 90 }).toBuffer();
  if (format === 'png') return p.png().toBuffer();
  return p.webp({ lossless: true }).toBuffer();
}

export const FAKE_C2PA = Buffer.concat([Buffer.from('JP\0\0\0\0\0\0jumb\0\0\0\x20jumdc2pa', 'latin1'), Buffer.from('SIGNED-MANIFEST-BYTES-0123456789')]);

export function addC2paJpeg(buf) {
  const seg = Buffer.alloc(4); seg[0] = 0xff; seg[1] = 0xeb; seg.writeUInt16BE(2 + FAKE_C2PA.length, 2);
  return Buffer.concat([buf.subarray(0, 2), seg, FAKE_C2PA, buf.subarray(2)]);
}
export function addC2paPng(buf) {
  const chunk = Buffer.alloc(12 + FAKE_C2PA.length);
  chunk.writeUInt32BE(FAKE_C2PA.length, 0); chunk.write('caBX', 4, 'latin1'); FAKE_C2PA.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + FAKE_C2PA.length)) >>> 0, 8 + FAKE_C2PA.length);
  return Buffer.concat([buf.subarray(0, 33), chunk, buf.subarray(33)]); // after the 25-byte IHDR chunk
}
export function addC2paWebp(buf) {
  const d = Buffer.concat([FAKE_C2PA, Buffer.alloc(FAKE_C2PA.length % 2)]);
  const c = Buffer.alloc(8); c.write('C2PA', 0, 'latin1'); c.writeUInt32LE(FAKE_C2PA.length, 4);
  const out = Buffer.concat([buf, c, d]); out.writeUInt32LE(out.length - 8, 4); return out;
}
export const pixels = async (buf) => (await sharp(buf).raw().toBuffer({ resolveWithObject: true }));
