import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { processImage, parseOptions, UserError } from '../src/process.js';
import { analyzeMetadata } from '../src/metadata.js';
import { makeImage, addC2paJpeg, addC2paPng, addC2paWebp, FAKE_C2PA, pixels } from './helpers.js';

const noisy = async (format, w = 600, h = 400) => { // photo-like content so compression has something to do
  const raw = Buffer.alloc(w * h * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (Math.sin(i / 97) * 60 + 128 + Math.random() * 40) | 0;
  let p = sharp(raw, { raw: { width: w, height: h, channels: 3 } }).withExif({ IFD0: { Make: 'SecretCam' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '1/1 2/1 3/1' } });
  return format === 'jpeg' ? p.jpeg({ quality: 98 }).toBuffer() : format === 'png' ? p.png().toBuffer() : p.webp({ quality: 98 }).toBuffer();
};

test('option validation rejects bad input', () => {
  assert.throws(() => parseOptions({ quality: '0' }), UserError);
  assert.throws(() => parseOptions({ quality: '101' }), UserError);
  assert.throws(() => parseOptions({ width: '-5' }), UserError);
  assert.throws(() => parseOptions({ width: '99999' }), UserError);
  assert.throws(() => parseOptions({ format: 'gif' }), UserError);
  assert.throws(() => parseOptions({ mode: 'x' }), UserError);
  assert.deepEqual(parseOptions({}), { mode: 'optimize', format: 'original', quality: 80, width: null, height: null });
});

test('metadata mode: lossless, same pixels, GPS gone, report filled', async () => {
  const img = await noisy('jpeg');
  const r = await processImage(img, { mode: 'metadata' });
  assert.equal(r.info.reencoded, false);
  assert.ok(r.info.removed.some((x) => x.id === 'location'));
  assert.deepEqual(analyzeMetadata(r.data).removed, []);
  assert.ok((await pixels(img)).data.equals((await pixels(r.data)).data));
});

test('compression: lower quality gives a smaller file and removes metadata', async () => {
  const img = await noisy('jpeg');
  const hi = await processImage(img, { mode: 'optimize', quality: '90' });
  const lo = await processImage(img, { mode: 'optimize', quality: '40' });
  assert.ok(lo.data.length < hi.data.length, 'quality 40 must be smaller than 90');
  assert.ok(lo.info.savedPercent > 30, `saved ${lo.info.savedPercent}%`);
  assert.ok(!lo.data.toString('latin1').includes('SecretCam'));
  assert.deepEqual(analyzeMetadata(lo.data).removed, []);
  assert.equal(lo.info.reencoded, true);
});

test('conversion between all formats produces real files of the right type', async () => {
  const sources = { jpeg: await noisy('jpeg'), png: await noisy('png'), webp: await noisy('webp') };
  for (const from of Object.keys(sources)) for (const to of ['jpeg', 'png', 'webp']) {
    const r = await processImage(sources[from], { mode: 'optimize', format: to, quality: '80' });
    const meta = await sharp(r.data).metadata();
    assert.equal(meta.format, to, `${from} -> ${to}`);
    assert.equal(r.info.format, to);
    assert.equal(r.mime, { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[to]);
    assert.equal(meta.width, 600);
  }
});

test('resize keeps aspect ratio, never enlarges', async () => {
  const img = await noisy('jpeg', 600, 400);
  let r = await processImage(img, { mode: 'optimize', width: '300' });
  assert.deepEqual([r.info.width, r.info.height], [300, 200]);
  r = await processImage(img, { mode: 'optimize', width: '1000', height: '1000' });
  assert.deepEqual([r.info.width, r.info.height], [600, 400]);
  r = await processImage(img, { mode: 'optimize', width: '300', height: '100' });
  assert.deepEqual([r.info.width, r.info.height], [150, 100]);
});

test('rotation is applied when EXIF is dropped by re-encoding', async () => {
  const w = 120, h = 80;
  const img = await sharp({ create: { width: w, height: h, channels: 3, background: '#f00' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const r = await processImage(img, { mode: 'optimize', quality: '80' });
  assert.deepEqual([r.info.width, r.info.height], [80, 120]);
  assert.equal((await sharp(r.data).metadata()).orientation, undefined);
});

test('transparent PNG -> JPG warns and flattens on white', async () => {
  const img = await sharp({ create: { width: 20, height: 20, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
  const r = await processImage(img, { mode: 'optimize', format: 'jpeg' });
  assert.ok(r.info.warnings.some((w) => /transparen/i.test(w)));
  const px = await sharp(r.data).raw().toBuffer();
  assert.ok(px[0] > 240 && px[1] > 240 && px[2] > 240);
});

test('already-optimized same-format image is never made bigger', async () => {
  const img = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).png({ compressionLevel: 9 }).toBuffer();
  const r = await processImage(img, { mode: 'optimize' });
  assert.ok(r.data.length <= img.length);
});

for (const [fmt, add] of [['jpeg', addC2paJpeg], ['png', addC2paPng], ['webp', addC2paWebp]]) {
  test(`${fmt} with credentials is NOT re-encoded, credentials kept, privacy data removed`, async () => {
    const img = add(await noisy(fmt));
    const r = await processImage(img, { mode: 'optimize', format: 'webp', quality: '30', width: '100' });
    assert.equal(r.info.reencoded, false);
    assert.equal(r.info.format, fmt);               // not converted
    assert.equal(r.info.width, 600);                 // not resized
    assert.ok(r.data.includes(FAKE_C2PA));           // credentials intact
    assert.equal(r.info.hasC2pa, true);
    assert.ok(r.info.warnings.length >= 2);
    assert.ok(r.info.warnings[0].includes('NOT'));
    assert.ok(!r.data.toString('latin1').includes('SecretCam'));
    assert.ok(r.info.removed.some((x) => x.id === 'location'));
  });
}

test('garbage and truncated files give friendly errors', async () => {
  await assert.rejects(processImage(Buffer.from('not an image at all'), {}), (e) => e instanceof UserError && e.status === 415);
  const good = await noisy('jpeg');
  await assert.rejects(processImage(good.subarray(0, 3000), { mode: 'optimize' }), (e) => e instanceof UserError);
});

test('pixel bomb is refused', async () => {
  const big = await sharp({ create: { width: 12000, height: 12000, channels: 3, background: '#fff' } }).png({ compressionLevel: 9 }).toBuffer();
  await assert.rejects(processImage(big, { mode: 'optimize' }), (e) => e instanceof UserError && e.status === 413);
});
