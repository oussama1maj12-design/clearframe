import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { analyzeMetadata, stripPrivateMetadata, detectFormat } from '../src/metadata.js';
import { makeImage, addC2paJpeg, addC2paPng, addC2paWebp, FAKE_C2PA, pixels } from './helpers.js';

const ids = (r) => r.removed.map((x) => x.id).sort();

for (const fmt of ['jpeg', 'webp']) {
  test(`${fmt}: finds and removes GPS, camera, date, software, author, description`, async () => {
    const img = await makeImage(fmt, { exif: true });
    const before = analyzeMetadata(img);
    for (const c of ['location', 'camera', 'datetime', 'software', 'author', 'description']) assert.ok(ids(before).includes(c), `expected to detect ${c}, got ${ids(before)}`);

    const { data, report } = stripPrivateMetadata(img);
    assert.deepEqual(ids(report), ids(before));          // reports what it removed
    assert.deepEqual(analyzeMetadata(data).removed, []);   // nothing private left
    assert.ok(!data.toString('latin1').includes('TestCam'));
    assert.ok(!data.toString('latin1').includes('Jane Doe'));

    const a = await pixels(img), b = await pixels(data);   // lossless: same pixels
    assert.deepEqual(b.info.width, a.info.width);
    assert.ok(a.data.equals(b.data), 'pixels must be identical');
    assert.equal(detectFormat(data), fmt);
    assert.ok(data.length < img.length);
  });

  test(`${fmt}: keeps rotation but nothing else`, async () => {
    const img = await makeImage(fmt, { exif: true, orientation: 6 });
    const { data, report } = stripPrivateMetadata(img);
    assert.equal(report.orientationKept, true);
    assert.equal((await sharp(data).metadata()).orientation, 6);
    assert.deepEqual(analyzeMetadata(data).removed, []);
    assert.ok(!data.toString('latin1').includes('TestCam'));
  });
}

test('png: removes text chunks, eXIf and timestamp', async () => {
  const base = await makeImage('png', { exif: true });
  // add a tEXt chunk the way AI tools / editors do
  const { crc32 } = await import('node:zlib');
  const body = Buffer.from('Comment\0my secret prompt', 'latin1');
  const c = Buffer.alloc(12 + body.length); c.writeUInt32BE(body.length, 0); c.write('tEXt', 4); body.copy(c, 8);
  c.writeUInt32BE(crc32(c.subarray(4, 8 + body.length)) >>> 0, 8 + body.length);
  const img = Buffer.concat([base.subarray(0, 33), c, base.subarray(33)]);
  const before = analyzeMetadata(img);
  assert.ok(ids(before).includes('text'));
  assert.ok(ids(before).includes('location'));
  const { data } = stripPrivateMetadata(img);
  assert.deepEqual(analyzeMetadata(data).removed, []);
  assert.ok(!data.toString('latin1').includes('my secret prompt'));
  const a = await pixels(img), b = await pixels(data);
  assert.ok(a.data.equals(b.data));
});

for (const [fmt, add] of [['jpeg', addC2paJpeg], ['png', addC2paPng], ['webp', addC2paWebp]]) {
  test(`${fmt}: C2PA block survives byte-for-byte while EXIF is removed`, async () => {
    const img = add(await makeImage(fmt, { exif: true }));
    const before = analyzeMetadata(img);
    assert.equal(before.hasC2pa, true);
    assert.equal(before.hasProvenance, true);
    const { data, report } = stripPrivateMetadata(img);
    assert.equal(report.hasC2pa, true);
    assert.ok(data.includes(FAKE_C2PA), 'C2PA bytes must be preserved exactly');
    assert.ok(ids(report).includes('location'));
    assert.deepEqual(analyzeMetadata(data).removed, []);
    assert.ok(!data.toString('latin1').includes('TestCam'));
  });
}

test('AI-origin XMP markers are kept, other XMP is removed', async () => {
  const mk = (xml) => {
    const sig = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
    const seg = Buffer.alloc(4); seg[0] = 0xff; seg[1] = 0xe1; seg.writeUInt16BE(2 + sig.length + xml.length, 2);
    return { seg, sig, xml: Buffer.from(xml) };
  };
  const base = await makeImage('jpeg');
  const ai = mk('<x:xmpmeta Iptc4xmpExt:DigitalSourceType="trainedAlgorithmicMedia"/>'.replace('Iptc4xmpExt:DigitalSourceType', 'digitalSourceType'));
  const plain = mk('<x:xmpmeta><dc:creator>Jane Doe</dc:creator></x:xmpmeta>');
  const withAi = Buffer.concat([base.subarray(0, 2), ai.seg, ai.sig, ai.xml, base.subarray(2)]);
  const withPlain = Buffer.concat([base.subarray(0, 2), plain.seg, plain.sig, plain.xml, base.subarray(2)]);
  assert.ok(stripPrivateMetadata(withAi).data.includes('trainedAlgorithmicMedia'));
  assert.equal(stripPrivateMetadata(withAi).report.hasProvenance, true);
  assert.ok(!stripPrivateMetadata(withPlain).data.includes('Jane Doe'));
});

test('rejects non-images and truncated files', () => {
  assert.throws(() => analyzeMetadata(Buffer.from('hello world, not an image')), /Unsupported/);
  assert.throws(() => stripPrivateMetadata(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 1, 2])), /Corrupt/);
});
