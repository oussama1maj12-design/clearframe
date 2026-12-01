import sharp from 'sharp';
import fs from 'node:fs';
import { makeImage, addC2paJpeg } from '../test/helpers.js';
const out = process.argv[2];
const photo = async (fmt, w, h, exif) => {
  const raw = Buffer.alloc(w * h * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (Math.sin(i / 131) * 70 + 128 + Math.random() * 50) | 0;
  let p = sharp(raw, { raw: { width: w, height: h, channels: 3 } });
  if (exif) p = p.withExif({ IFD0: { Make: 'PrivateCam', Model: 'X100' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '48/1 51/1 30/1', GPSLongitudeRef: 'E', GPSLongitude: '2/1 21/1 7/1' } });
  return fmt === 'jpeg' ? p.jpeg({ quality: 97 }).toBuffer() : fmt === 'png' ? p.png().toBuffer() : p.webp({ quality: 97 }).toBuffer();
};
fs.writeFileSync(`${out}/holiday.jpg`, await photo('jpeg', 1600, 1000, true));
fs.writeFileSync(`${out}/screenshot.png`, await photo('png', 800, 500, true));
fs.writeFileSync(`${out}/banner.webp`, await photo('webp', 1200, 600, true));
fs.writeFileSync(`${out}/ai-art.jpg`, addC2paJpeg(await photo('jpeg', 900, 900, true)));
fs.writeFileSync(`${out}/notes.txt`, 'this is not an image');
fs.writeFileSync(`${out}/fake.jpg`, 'I am a text file pretending to be a JPG');
fs.writeFileSync(`${out}/huge.jpg`, Buffer.alloc(30 * 1024 * 1024, 7)); // bigger than the 25 MB limit
console.log('fixtures ok');
