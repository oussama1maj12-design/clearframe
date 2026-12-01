import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createApp, loadConfig } from '../server.js';
import { makeImage, addC2paJpeg, FAKE_C2PA } from './helpers.js';

let server, base;
const cfg = { ...loadConfig({}), maxBytes: 200_000, ratePerMin: 1000, maxConcurrent: 4 };
before(async () => { server = createApp(cfg); await new Promise((r) => server.listen(0, r)); base = `http://127.0.0.1:${server.address().port}`; });
after(() => new Promise((r) => server.close(r)));

const post = (qs, body) => fetch(`${base}/api/process?${qs}`, { method: 'POST', body });
const info = (res) => JSON.parse(decodeURIComponent(res.headers.get('x-clearframe-info')));

test('serves the website with security headers', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('config + health endpoints', async () => {
  assert.equal((await (await fetch(`${base}/api/health`)).json()).ok, true);
  assert.equal(typeof (await (await fetch(`${base}/api/config`)).json()).maxFileMB, 'number');
});

test('path traversal is blocked', async () => {
  for (const p of ['/../server.js', '/%2e%2e/server.js', '/..%2fpackage.json', '/src/process.js']) {
    const res = await fetch(`${base}${p}`);
    assert.ok([403, 404].includes(res.status), `${p} -> ${res.status}`);
  }
});

test('real upload -> processed image + report in headers', async () => {
  const img = await makeImage('jpeg', { exif: true });
  const res = await post('mode=metadata', img);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  const data = Buffer.from(await res.arrayBuffer());
  assert.ok(!data.toString('latin1').includes('TestCam'));
  const i = info(res);
  assert.ok(i.removed.some((x) => x.id === 'location'));
  assert.equal(i.originalSize, img.length);
  assert.equal(i.newSize, data.length);
});

test('conversion over HTTP', async () => {
  const img = await makeImage('png', { w: 300, h: 200 });
  const res = await post('mode=optimize&format=webp&quality=70&width=150', img);
  assert.equal(res.status, 200);
  const out = Buffer.from(await res.arrayBuffer());
  const m = await sharp(out).metadata();
  assert.deepEqual([m.format, m.width, m.height], ['webp', 150, 100]);
});

test('credentials file is protected over HTTP', async () => {
  const img = addC2paJpeg(await makeImage('jpeg', { exif: true }));
  const res = await post('mode=optimize&format=png&quality=10', img);
  const out = Buffer.from(await res.arrayBuffer());
  assert.ok(out.includes(FAKE_C2PA));
  assert.equal(info(res).reencoded, false);
});

test('errors are clear and use the right status codes', async () => {
  let r = await post('mode=metadata', Buffer.from('definitely not an image'));
  assert.equal(r.status, 415); assert.match((await r.json()).error, /not a valid/i);
  r = await post('mode=metadata', Buffer.alloc(0));
  assert.equal(r.status, 400);
  r = await post('quality=999', await makeImage('jpeg'));
  assert.equal(r.status, 400);
  r = await post('mode=metadata', Buffer.alloc(300_000, 1)); // over the 200 KB test limit
  assert.equal(r.status, 413);
  r = await fetch(`${base}/api/process`);
  assert.equal(r.status, 405);
  r = await fetch(`${base}/api/nope`);
  assert.equal(r.status, 404);
});

test('rate limiter returns 429', async () => {
  const s = createApp({ ...cfg, ratePerMin: 2 });
  await new Promise((r) => s.listen(0, r));
  const b = `http://127.0.0.1:${s.address().port}`;
  const img = await makeImage('jpeg');
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await fetch(`${b}/api/process?mode=metadata`, { method: 'POST', body: img })).status);
  await new Promise((r) => s.close(r));
  assert.deepEqual(codes, [200, 200, 429, 429]);
});
