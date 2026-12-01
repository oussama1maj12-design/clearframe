// Clearframe server. Uses only Node's built-in modules plus sharp (via src/process.js).
//
// Privacy design: an uploaded image lives only in memory while it is being processed.
// This file never writes uploads to disk, never logs file names or contents.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { processImage, UserError } from './src/process.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');

try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* no .env file: defaults are fine */ }

export function loadConfig(env = process.env) {
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    port: num(env.PORT, 3000),
    maxBytes: Math.floor(num(env.MAX_FILE_MB, 25) * 1024 * 1024),
    ratePerMin: num(env.RATE_LIMIT_PER_MIN, 60),
    maxConcurrent: num(env.MAX_CONCURRENT, 4),
    trustProxy: String(env.TRUST_PROXY).toLowerCase() === 'true',
  };
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

function sendJson(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body), ...extra });
  res.end(body);
}

export function createApp(config = loadConfig()) {
  const hits = new Map(); // ip -> array of timestamps (sliding one-minute window)
  let active = 0;

  const sweep = setInterval(() => {
    const cutoff = Date.now() - 60_000;
    for (const [ip, list] of hits) { const keep = list.filter((t) => t > cutoff); keep.length ? hits.set(ip, keep) : hits.delete(ip); }
  }, 30_000);
  sweep.unref();

  function clientIp(req) {
    if (config.trustProxy) {
      const fwd = req.headers['x-forwarded-for'];
      if (fwd) return String(fwd).split(',')[0].trim();
    }
    return req.socket.remoteAddress || 'unknown';
  }
  function rateLimited(ip) {
    const now = Date.now();
    const list = (hits.get(ip) || []).filter((t) => t > now - 60_000);
    list.push(now); hits.set(ip, list);
    return list.length > config.ratePerMin;
  }

  // Read the request body into memory, stopping early if it grows past the limit.
  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > limit) return reject(new UserError(`File is too large. The limit is ${Math.floor(limit / 1048576)} MB per image.`, 413));
      const parts = []; let size = 0; let done = false;
      req.on('data', (c) => {
        if (done) return;
        size += c.length;
        if (size > limit) { done = true; reject(new UserError(`File is too large. The limit is ${Math.floor(limit / 1048576)} MB per image.`, 413)); req.resume(); return; }
        parts.push(c);
      });
      req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(parts)); } });
      req.on('error', (e) => { if (!done) { done = true; reject(e); } });
      req.on('aborted', () => { if (!done) { done = true; reject(new UserError('Upload was interrupted.', 400)); } });
    });
  }

  async function handleProcess(req, res) {
    if (rateLimited(clientIp(req))) return sendJson(res, 429, { error: 'Too many images in a short time. Please wait a minute and try again.' }, { 'Retry-After': '60' });
    if (active >= config.maxConcurrent) return sendJson(res, 503, { error: 'The server is busy right now. Please try again in a few seconds.' }, { 'Retry-After': '5' });
    active++;
    try {
      const url = new URL(req.url, 'http://localhost');
      const options = Object.fromEntries(url.searchParams);
      const input = await readBody(req, config.maxBytes);
      if (input.length === 0) throw new UserError('No image data was received.');
      const out = await processImage(input, options);
      res.writeHead(200, {
        'Content-Type': out.mime,
        'Content-Length': out.data.length,
        'Cache-Control': 'no-store',
        'X-Clearframe-Info': encodeURIComponent(JSON.stringify(out.info)),
        'Access-Control-Expose-Headers': 'X-Clearframe-Info',
      });
      res.end(out.data);
    } catch (e) {
      if (e instanceof UserError) return sendJson(res, e.status, { error: e.message });
      console.error('Processing error:', e.message); // message only: never file names or contents
      sendJson(res, 500, { error: 'Something went wrong while processing this image. Please try another file.' });
    } finally {
      active--;
    }
  }

  async function handleStatic(req, res, pathname) {
    let rel = decodeURIComponent(pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 403, { error: 'Forbidden' });
    try {
      const data = await readFile(file);
      const ext = path.extname(file).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': data.length,
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch {
      sendJson(res, 404, { error: 'Not found' });
    }
  }

  const server = http.createServer(async (req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    try {
      const { pathname } = new URL(req.url, 'http://localhost');
      if (pathname === '/api/config' && req.method === 'GET') return sendJson(res, 200, { maxFileMB: Math.floor(config.maxBytes / 1048576) });
      if (pathname === '/api/health' && req.method === 'GET') return sendJson(res, 200, { ok: true });
      if (pathname === '/api/process') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use POST.' }, { Allow: 'POST' });
        return await handleProcess(req, res);
      }
      if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found' });
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed' });
      return await handleStatic(req, res, pathname);
    } catch {
      if (!res.headersSent) sendJson(res, 400, { error: 'Bad request' });
    }
  });
  server.requestTimeout = 120_000;
  server.headersTimeout = 20_000;
  server.on('close', () => clearInterval(sweep));
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const config = loadConfig();
  createApp(config).listen(config.port, () => console.log(`Clearframe is running at http://localhost:${config.port}`));
}
