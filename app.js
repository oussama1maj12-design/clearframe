import { createZip } from '/zip.js';

const MAX_FILES = 30;
const ALLOWED = { 'image/jpeg': 1, 'image/png': 1, 'image/webp': 1 };
const ALLOWED_EXT = /\.(jpe?g|png|webp)$/i;
const CONCURRENCY = 2;

const $ = (id) => document.getElementById(id);
const dz = $('dropzone'), input = $('fileInput'), list = $('fileList');
let maxBytes = 25 * 1024 * 1024;
let nextId = 1;
let running = false;
/** @type {Array<{id:number,file:File,previewUrl:string,status:string,progress:number,error:string,result:null|{blob:Blob,url:string,info:object,name:string}}>} */
const items = [];

// ---------- small helpers ----------
function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null) node.append(kid);
  return node;
}
function fmtSize(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1048576).toFixed(2)} MB`;
}
const baseName = (n) => n.replace(/\.[^.]+$/, '');
const typeLabel = { jpeg: 'JPG', png: 'PNG', webp: 'WebP' };

function notify(message) {
  const n = el('div', { class: 'notice' }, el('span', { text: message }), el('button', { type: 'button', 'aria-label': 'Dismiss', text: '×', onclick: () => n.remove() }));
  $('notices').append(n);
  setTimeout(() => n.remove(), 9000);
}

// ---------- settings ----------
function settings() {
  const mode = document.querySelector('input[name="mode"]:checked').value;
  const q = new URLSearchParams({ mode });
  if (mode === 'optimize') {
    q.set('format', $('format').value);
    q.set('quality', $('quality').value);
    if ($('width').value) q.set('width', $('width').value);
    if ($('height').value) q.set('height', $('height').value);
  }
  return q;
}
function syncSettingsUi() {
  const optimize = document.querySelector('input[name="mode"]:checked').value === 'optimize';
  $('optimizeOptions').classList.toggle('disabled', !optimize);
  for (const id of ['format', 'quality', 'width', 'height']) $(id).disabled = !optimize;
  $('qualityOut').textContent = $('quality').value;
  $('qualityHint').textContent = $('format').value === 'png'
    ? 'PNG is always lossless, so quality does not apply to PNG output.'
    : 'Lower = smaller file. 75–85 looks great for most photos.';
}

// ---------- adding files ----------
function addFiles(fileList) {
  for (const file of fileList) {
    if (items.length >= MAX_FILES) { notify(`You can add up to ${MAX_FILES} images at a time.`); break; }
    if (!(ALLOWED[file.type] || (!file.type && ALLOWED_EXT.test(file.name))) || !ALLOWED_EXT.test(file.name)) {
      notify(`“${file.name}” was skipped: only JPG, PNG and WebP images are supported.`); continue;
    }
    if (file.size > maxBytes) { notify(`“${file.name}” was skipped: it is ${fmtSize(file.size)} and the limit is ${fmtSize(maxBytes)}.`); continue; }
    if (file.size === 0) { notify(`“${file.name}” was skipped: the file is empty.`); continue; }
    items.push({ id: nextId++, file, previewUrl: URL.createObjectURL(file), status: 'ready', progress: 0, error: '', result: null });
  }
  render();
}
function removeItem(id) {
  const i = items.findIndex((x) => x.id === id);
  if (i < 0) return;
  const [gone] = items.splice(i, 1);
  render(); // redraw first, so nothing on screen still points at the memory we are about to free
  URL.revokeObjectURL(gone.previewUrl);
  if (gone.result) URL.revokeObjectURL(gone.result.url);
}
function clearAll() {
  if (running) return;
  const gone = items.splice(0); // remove everything at once, redraw once, then free memory
  render();
  for (const g of gone) { URL.revokeObjectURL(g.previewUrl); if (g.result) URL.revokeObjectURL(g.result.url); }
  $('notices').replaceChildren();
}

// ---------- processing (real upload to /api/process) ----------
function uploadOne(item, query) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/process?${query}`);
    xhr.responseType = 'blob';
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      item.progress = (e.loaded / e.total) * 0.7; // upload = first 70% of the bar
      item.status = e.loaded >= e.total ? 'processing' : 'uploading';
      updateProgress();
    };
    xhr.onload = async () => {
      if (xhr.status === 200) {
        try {
          const info = JSON.parse(decodeURIComponent(xhr.getResponseHeader('X-Clearframe-Info')));
          if (item.result) URL.revokeObjectURL(item.result.url);
          const ext = { jpeg: 'jpg', png: 'png', webp: 'webp' }[info.format];
          item.result = { blob: xhr.response, url: URL.createObjectURL(xhr.response), info, name: `${baseName(item.file.name)}-clearframe.${ext}` };
          item.status = 'done'; item.progress = 1; item.error = '';
        } catch { item.status = 'error'; item.error = 'The server sent an unexpected reply. Please try again.'; }
      } else {
        item.status = 'error'; item.progress = 0;
        try { item.error = JSON.parse(await xhr.response.text()).error || 'Processing failed.'; }
        catch { item.error = 'Processing failed. Please try again.'; }
      }
      resolve();
    };
    xhr.onerror = () => { item.status = 'error'; item.progress = 0; item.error = 'Could not reach the server. Check your internet connection and try again.'; resolve(); };
    xhr.ontimeout = xhr.onerror;
    xhr.timeout = 180000;
    item.status = 'uploading'; item.progress = 0; item.error = '';
    xhr.send(item.file);
  });
}

async function processAll() {
  if (running || items.length === 0) return;
  running = true;
  const query = settings().toString();
  items.forEach((x) => { x.status = 'queued'; x.progress = 0; x.error = ''; });
  $('processBtn').disabled = true;
  $('overall').hidden = false;
  render();
  const queue = [...items];
  const worker = async () => {
    while (queue.length) {
      const item = queue.shift();
      if (!items.includes(item)) continue;
      await uploadOne(item, query);
      render();
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  running = false;
  $('processBtn').disabled = false;
  render();
}

function updateProgress() {
  const total = items.length || 1;
  const sum = items.reduce((s, x) => s + (x.status === 'done' || x.status === 'error' ? 1 : x.progress), 0);
  const finished = items.filter((x) => x.status === 'done' || x.status === 'error').length;
  $('overallFill').style.width = `${Math.round((sum / total) * 100)}%`;
  $('overallText').textContent = running ? `Processing… ${finished} of ${items.length} finished` : '';
  document.querySelectorAll('[data-prog]').forEach((n) => {
    const it = items.find((x) => x.id === Number(n.dataset.prog));
    if (it) n.style.width = `${Math.round(it.progress * 100)}%`;
  });
}

// ---------- rendering ----------
function chips(title, labels, cls, emptyText) {
  return el('div', { class: 'chips' }, el('span', { class: 'chips-title', text: title }),
    labels.length ? labels.map((l) => el('span', { class: `chip ${cls}`, text: l })) : el('span', { class: 'chip none', text: emptyText }));
}

function resultView(item) {
  const { info, url } = item.result;
  const saved = info.savedPercent;
  const savedText = saved > 0 ? `${saved}% smaller` : saved < 0 ? `${Math.abs(saved)}% larger` : 'Same size';
  const removed = info.removed.map((r) => r.label);
  const kept = [];
  if (info.hasC2pa) kept.push('C2PA content credentials');
  if (info.hasProvenance && !info.hasC2pa) kept.push('AI-origin / provenance info');
  const view = el('div', {},
    el('div', { class: 'compare' },
      el('div', { class: 'pane' },
        el('div', { class: 'pane-label' }, el('span', { text: 'Original' }), el('span', { text: fmtSize(item.file.size) })),
        el('div', { class: 'pane-img' }, el('img', { src: item.previewUrl, alt: `Original ${item.file.name}` }))),
      el('div', { class: 'pane' },
        el('div', { class: 'pane-label' }, el('span', { text: `Clearframe · ${typeLabel[info.format]} · ${info.width}×${info.height}` }), el('span', { text: fmtSize(info.newSize) })),
        el('div', { class: 'pane-img' }, el('img', { src: url, alt: `Processed ${item.file.name}` })))),
    el('div', { class: 'saved' },
      el('span', { class: `saved-pct${saved <= 0 ? ' zero' : ''}`, text: savedText }),
      el('span', { class: 'saved-detail', text: `${fmtSize(item.file.size)} → ${fmtSize(info.newSize)}` })),
    chips('Removed', removed, '', 'No private metadata found'),
    kept.length ? chips('Kept', kept, 'keep', '') : null);
  const msgs = [...info.warnings.map((w) => el('div', { class: 'msg', text: w })), ...info.notes.map((n) => el('div', { class: 'msg info', text: n }))];
  if (msgs.length) view.append(el('div', { class: 'msgs' }, msgs));
  return view;
}

const STATUS = {
  ready: ['Ready', ''], queued: ['Waiting…', 'work'], uploading: ['Uploading…', 'work'],
  processing: ['Processing…', 'work'], done: ['Done', 'done'], error: ['Failed', 'error'],
};

function render() {
  $('workspace').hidden = items.length === 0;
  const n = items.length;
  const done = items.filter((x) => x.status === 'done');
  $('listTitle').textContent = `Your images (${n})`;
  $('processBtn').textContent = done.length ? `Process again with these settings` : `Process ${n} image${n === 1 ? '' : 's'}`;
  $('zipBtn').hidden = done.length < 2;
  $('clearBtn').disabled = running;

  const sumNode = $('summary');
  if (done.length) {
    const before = done.reduce((s, x) => s + x.file.size, 0);
    const after = done.reduce((s, x) => s + x.result.info.newSize, 0);
    const pct = before ? Math.round(((before - after) / before) * 1000) / 10 : 0;
    sumNode.hidden = false;
    sumNode.textContent = `${done.length} image${done.length === 1 ? '' : 's'} done · ${fmtSize(before)} → ${fmtSize(after)} (${pct}% saved in total)`;
  } else sumNode.hidden = true;

  list.replaceChildren(...items.map((item) => {
    const [label, cls] = STATUS[item.status];
    const top = el('div', { class: 'file-top' },
      el('img', { class: 'thumb', src: item.previewUrl, alt: '' }),
      el('div', { class: 'file-meta' },
        el('p', { class: 'file-name', text: item.file.name }),
        el('p', { class: 'file-sub' }, el('span', { class: `status ${cls}`, text: label }), ` ${fmtSize(item.file.size)}`),
        (item.status === 'uploading' || item.status === 'processing') ? el('div', { class: 'mini-bar' }, el('div', { class: 'mini-fill', 'data-prog': String(item.id) })) : null),
      el('div', { class: 'file-actions' },
        item.status === 'done' ? el('a', { class: 'btn btn-primary', href: item.result.url, download: item.result.name, text: 'Download' }) : null,
        el('button', { class: 'btn btn-outline', type: 'button', text: 'Remove', disabled: running ? 'true' : null, onclick: () => removeItem(item.id) })));
    if (!running) top.querySelector('button')?.removeAttribute('disabled');
    const card = el('li', { class: 'file' }, top);
    if (item.status === 'error') card.append(el('p', { class: 'err-text', role: 'alert', text: item.error }));
    if (item.status === 'done') card.append(resultView(item));
    return card;
  }));
  updateProgress();
  if (!running && items.length && items.every((x) => x.status === 'done' || x.status === 'error')) {
    $('overallText').textContent = items.some((x) => x.status === 'error') ? 'Finished — some images failed (see below).' : 'All done. Your images are ready to download.';
    $('overallFill').style.width = '100%';
  }
}

// ---------- bulk download ----------
async function downloadZip() {
  const done = items.filter((x) => x.status === 'done');
  if (!done.length) return;
  const used = new Set();
  const entries = [];
  for (const it of done) {
    let name = it.result.name, n = 2;
    while (used.has(name.toLowerCase())) name = it.result.name.replace(/(\.[^.]+)$/, `-${n++}$1`);
    used.add(name.toLowerCase());
    entries.push({ name, data: new Uint8Array(await it.result.blob.arrayBuffer()) });
  }
  const blob = createZip(entries);
  const a = el('a', { href: URL.createObjectURL(blob), download: 'clearframe-images.zip' });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// ---------- wiring ----------
dz.addEventListener('click', () => input.click());
dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
input.addEventListener('change', () => { addFiles(input.files); input.value = ''; });
for (const ev of ['dragenter', 'dragover']) dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('over'); });
for (const ev of ['dragleave', 'drop']) dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('over'); });
dz.addEventListener('drop', (e) => addFiles(e.dataTransfer.files));
// dropping on the page outside the dropzone must not navigate away to the image
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => { e.preventDefault(); if (!dz.contains(e.target)) addFiles(e.dataTransfer.files); });

document.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener('change', syncSettingsUi));
for (const id of ['quality', 'format']) $(id).addEventListener('input', syncSettingsUi);
$('processBtn').addEventListener('click', processAll);
$('zipBtn').addEventListener('click', downloadZip);
$('clearBtn').addEventListener('click', clearAll);

fetch('/api/config').then((r) => r.json()).then((c) => {
  maxBytes = c.maxFileMB * 1048576;
  $('maxMb').textContent = c.maxFileMB;
  document.querySelectorAll('.maxMbText').forEach((n) => { n.textContent = c.maxFileMB; });
}).catch(() => {});
syncSettingsUi();
