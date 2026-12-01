// Real-browser test: starts the server, drives the website with Chromium, then inspects
// the files the browser actually downloaded.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import sharp from 'sharp';
import { createApp, loadConfig } from '../server.js';
import { analyzeMetadata } from '../src/metadata.js';
import { FAKE_C2PA } from '../test/helpers.js';

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require('playwright'); } catch { playwright = require(process.env.PLAYWRIGHT_PATH || '/home/claude/.npm-global/lib/node_modules/playwright'); }
const { chromium } = playwright;
const FX = process.argv[2] || '/tmp/fx';
const OUT = process.argv[3] || '/tmp/e2e-out';
fs.mkdirSync(OUT, { recursive: true });

const server = createApp({ ...loadConfig({}), port: 0, ratePerMin: 1000 });
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
const problems = [];
page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) problems.push(`[${step}] ${m.type()}: ${m.text()} @ ${m.location().url.slice(0, 60)}`); });
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));

let passed = 0; let step = '';
const check = (name, fn) => { step = name; return fn().then(() => { passed++; console.log(`  ok  ${name}`); }, (e) => { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }); };
const card = (name) => page.locator('.file', { hasText: name });
const waitIdle = () => page.waitForFunction(() => /All done|Finished/.test(document.getElementById('overallText').textContent), null, { timeout: 60000 });
const download = async (locator, file) => { const [d] = await Promise.all([page.waitForEvent('download'), locator.click()]); await d.saveAs(file); return d.suggestedFilename(); };
const noOverflow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

await page.goto(base);
await check('homepage renders with brand, logo and drop zone', async () => {
  assert.match(await page.title(), /Clearframe/);
  assert.ok(await page.locator('.brand img').first().evaluate((i) => i.complete && i.naturalWidth > 0));
  assert.ok(await page.locator('#dropzone').isVisible());
  await page.screenshot({ path: `${OUT}/01-home-desktop.png` });
});

await check('uploads: unsupported + oversized files rejected with clear messages', async () => {
  await page.setInputFiles('#fileInput', [`${FX}/notes.txt`, `${FX}/huge.jpg`]);
  const t = await page.locator('#notices').innerText();
  assert.match(t, /notes\.txt.*only JPG, PNG and WebP/s);
  assert.match(t, /huge\.jpg.*limit/s);
  assert.equal(await page.locator('.file').count(), 0);
});

await check('multi-upload shows previews and file sizes', async () => {
  await page.setInputFiles('#fileInput', ['holiday.jpg', 'screenshot.png', 'banner.webp', 'ai-art.jpg', 'fake.jpg'].map((f) => `${FX}/${f}`));
  assert.equal(await page.locator('.file').count(), 5);
  assert.match(await card('holiday.jpg').innerText(), /1\.21 MB/);
  assert.ok(await card('holiday.jpg').locator('img.thumb').evaluate((i) => i.complete && i.naturalWidth > 0));
  assert.match(await page.locator('#processBtn').innerText(), /Process 5 images/);
});

await check('drag-and-drop adds a file', async () => {
  const data = fs.readFileSync(`${FX}/screenshot.png`).toString('base64');
  await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer(); dt.items.add(new File([bytes], 'dropped.png', { type: 'image/png' }));
    document.getElementById('dropzone').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, data);
  assert.equal(await page.locator('.file').count(), 6);
  await card('dropped.png').getByRole('button', { name: 'Remove' }).click();
  assert.equal(await page.locator('.file').count(), 5);
});

await check('optimize: webp @70, max width 800 -> real processing with progress UI', async () => {
  await page.selectOption('#format', 'webp');
  await page.fill('#quality', '70'); await page.locator('#quality').dispatchEvent('input');
  await page.fill('#width', '800');
  await page.click('#processBtn');
  assert.ok(await page.locator('#overall').isVisible());
  await waitIdle();
  await page.screenshot({ path: `${OUT}/02-results-desktop.png`, fullPage: true });
  assert.match(await card('holiday.jpg').innerText(), /Done/);
  assert.match(await card('holiday.jpg').innerText(), /% smaller/);
});

await check('results show side-by-side original + processed, sizes, removed categories', async () => {
  const c = card('holiday.jpg');
  const t = await c.innerText();
  assert.match(t, /Original/); assert.match(t, /Clearframe · WebP · 800×500/);
  assert.match(t, /GPS location/); assert.match(t, /Camera & lens details/);
  assert.equal(await c.locator('.pane-img img').count(), 2);
  for (const i of await c.locator('.pane-img img').all()) assert.ok(await i.evaluate((x) => x.complete && x.naturalWidth > 0));
});

await check('downloaded holiday.jpg result: webp, 800 wide, no GPS/camera, smaller', async () => {
  const name = await download(card('holiday.jpg').getByRole('link', { name: 'Download' }), `${OUT}/holiday-result.webp`);
  assert.equal(name, 'holiday-clearframe.webp');
  const buf = fs.readFileSync(`${OUT}/holiday-result.webp`);
  const m = await sharp(buf).metadata();
  assert.deepEqual([m.format, m.width, m.height], ['webp', 800, 500]);
  assert.deepEqual(analyzeMetadata(buf).removed, []);
  assert.ok(!buf.toString('latin1').includes('PrivateCam'));
  assert.ok(buf.length < fs.statSync(`${FX}/holiday.jpg`).size / 3);
});

await check('credential-bearing image is protected: not re-encoded, credentials intact, user warned', async () => {
  const c = card('ai-art.jpg');
  const t = await c.innerText();
  assert.match(t, /NOT compressed, converted or resized/);
  assert.match(t, /C2PA content credentials/);
  await download(c.getByRole('link', { name: 'Download' }), `${OUT}/ai-art-result.jpg`);
  const buf = fs.readFileSync(`${OUT}/ai-art-result.jpg`);
  assert.ok(buf.includes(FAKE_C2PA));
  assert.equal((await sharp(buf).metadata()).format, 'jpeg');
  assert.equal((await sharp(buf).metadata()).width, 900);
  assert.ok(!buf.toString('latin1').includes('PrivateCam'));
});

await check('fake image shows a clear error, others unaffected', async () => {
  const t = await card('fake.jpg').innerText();
  assert.match(t, /Failed/); assert.match(t, /not a valid JPG, PNG or WebP/);
  assert.match(await page.locator('#summary').innerText(), /4 images done/);
});

await check('bulk zip download is a valid archive with every processed image', async () => {
  await download(page.locator('#zipBtn'), `${OUT}/all.zip`);
  const py = `import zipfile,sys;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print(sorted(z.namelist()))`;
  const names = execFileSync('python3', ['-c', py, `${OUT}/all.zip`]).toString();
  for (const n of ['holiday-clearframe.webp', 'screenshot-clearframe.webp', 'banner-clearframe.webp', 'ai-art-clearframe.jpg']) assert.ok(names.includes(n), `${n} missing in ${names}`);
  assert.ok(!names.includes('fake'));
});

await check('metadata-only mode is lossless (same pixels) and keeps format', async () => {
  await page.locator('.seg label', { hasText: 'Clean only' }).click();
  await page.click('#processBtn');
  await waitIdle();
  await download(card('holiday.jpg').getByRole('link', { name: 'Download' }), `${OUT}/holiday-clean.jpg`);
  const a = await sharp(`${FX}/holiday.jpg`).raw().toBuffer();
  const b = await sharp(`${OUT}/holiday-clean.jpg`).raw().toBuffer();
  assert.ok(a.equals(b), 'pixels must be identical');
  assert.deepEqual(analyzeMetadata(fs.readFileSync(`${OUT}/holiday-clean.jpg`)).removed, []);
  assert.match(await card('holiday.jpg').innerText(), /Clearframe · JPG · 1600×1000/);
});

await check('PNG -> JPG conversion at quality 60', async () => {
  await page.locator('.seg label', { hasText: 'Clean + optimize' }).click();
  await page.selectOption('#format', 'jpeg'); await page.fill('#width', '');
  await page.fill('#quality', '60'); await page.locator('#quality').dispatchEvent('input');
  await page.click('#processBtn'); await waitIdle();
  await download(card('screenshot.png').getByRole('link', { name: 'Download' }), `${OUT}/shot.jpg`);
  assert.equal((await sharp(`${OUT}/shot.jpg`).metadata()).format, 'jpeg');
  assert.equal((await sharp(`${OUT}/shot.jpg`).metadata()).width, 800);
});

await check('remove one image and clear all', async () => {
  await card('banner.webp').getByRole('button', { name: 'Remove' }).click();
  assert.equal(await page.locator('.file').count(), 4);
  await page.click('#clearBtn');
  assert.equal(await page.locator('.file').count(), 0);
  assert.ok(await page.locator('#workspace').isHidden());
});

await check('server error surfaces in the UI (network down)', async () => {
  await page.setInputFiles('#fileInput', `${FX}/holiday.jpg`);
  await page.route('**/api/process*', (r) => r.abort());
  await page.click('#processBtn');
  await page.waitForFunction(() => /Failed/.test(document.querySelector('.file')?.innerText || ''));
  assert.match(await card('holiday.jpg').innerText(), /Could not reach the server/);
  await page.unroute('**/api/process*');
  await page.click('#clearBtn');
});

for (const [label, w, h] of [['tablet', 820, 1100], ['mobile', 390, 844]]) {
  await check(`${label} layout (${w}px): no sideways scrolling, results readable`, async () => {
    const p = await ctx.newPage(); await p.setViewportSize({ width: w, height: h });
    p.on('console', (m) => { if (['error', 'warning'].includes(m.type())) problems.push(`${label} ${m.type()}: ${m.text()}`); });
    await p.goto(base);
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'home overflows horizontally');
    await p.setInputFiles('#fileInput', [`${FX}/holiday.jpg`, `${FX}/ai-art.jpg`]);
    await p.click('#processBtn');
    await p.waitForFunction(() => /All done/.test(document.getElementById('overallText').textContent), null, { timeout: 60000 });
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'results overflow horizontally');
    await p.screenshot({ path: `${OUT}/03-results-${label}.png`, fullPage: true });
    await p.close();
  });
}

// Expected noise: the browser logs failed requests that this test causes ON PURPOSE
// (the fake.jpg upload returns HTTP 415, and one request is aborted to simulate a network outage).
const expected = (p) => /status of 415/.test(p) || /ERR_FAILED @ .*\/api\/process/.test(p);
await check('no unexpected console errors or CSP violations anywhere', async () => assert.deepEqual(problems.filter((p) => !expected(p)), []));

await browser.close();
await new Promise((r) => server.close(r));
console.log(`\n${passed} browser checks passed${process.exitCode ? ', SOME FAILED' : ''}`);
