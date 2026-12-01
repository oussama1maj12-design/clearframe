// Clearframe metadata engine.
//
// Works directly on the file container (JPEG segments, PNG chunks, WebP RIFF
// chunks). Pixels are never decoded or re-encoded, so removing metadata is
// lossless. Provenance data (C2PA / JUMBF and AI-origin markers) is always
// copied through byte-for-byte.

import { inflateSync, crc32 } from 'node:zlib';

// ---------- categories shown to the user ----------
const LABELS = {
  location: 'GPS location',
  camera: 'Camera & lens details',
  settings: 'Exposure settings',
  datetime: 'Date & time taken',
  software: 'Editing software',
  author: 'Author / copyright / owner',
  description: 'Captions & comments',
  thumbnail: 'Embedded thumbnail',
  makernote: 'Manufacturer-private data',
  xmp: 'XMP metadata',
  iptc: 'IPTC / Photoshop metadata',
  text: 'Embedded text notes',
  timestamp: 'Saved-at timestamp',
  other: 'Other EXIF fields',
};
export const label = (id) => LABELS[id] || id;

// Anything matching this is treated as provenance / AI-origin information and is kept.
const PROVENANCE_RE =
  /c2pa|contentauth|jumbf|digitalSourceType|trainedAlgorithmicMedia|compositeSynthetic|algorithmicMedia|cai:/i;
const hasProvenance = (buf) => PROVENANCE_RE.test(Buffer.from(buf).toString('latin1'));

// ---------- format detection (by content, never by file extension) ----------
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export function detectFormat(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length > 8 && b.subarray(0, 8).equals(PNG_SIG)) return 'png';
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

// ---------- EXIF / TIFF parsing ----------
// Harmless "how to draw the picture" tags that we neither report nor treat as private.
const TECHNICAL = new Set([
  0x0100, 0x0101, 0x0102, 0x0103, 0x0106, 0x0111, 0x0115, 0x0117, 0x011a, 0x011b, 0x011c, 0x0128,
  0x0201, 0x0202, 0x0213, 0x9000, 0x9101, 0xa000, 0xa001, 0xa002, 0xa003, 0xa20e, 0xa20f, 0xa210,
]);
const CAMERA = new Set([0x010f, 0x0110, 0xa431, 0xa432, 0xa433, 0xa434, 0xa435, 0xc62f]);
const SETTINGS = new Set([
  0x829a, 0x829d, 0x8822, 0x8827, 0x8830, 0x8831, 0x8832, 0x8833, 0x8834, 0x8835, 0x9201, 0x9202,
  0x9203, 0x9204, 0x9205, 0x9206, 0x9207, 0x9208, 0x9209, 0x920a, 0x9214, 0xa217, 0xa300, 0xa301,
  0xa401, 0xa402, 0xa403, 0xa404, 0xa405, 0xa406, 0xa407, 0xa408, 0xa409, 0xa40a, 0xa40c,
]);
const DATETIME = new Set([0x0132, 0x9003, 0x9004, 0x9010, 0x9011, 0x9012, 0x9290, 0x9291, 0x9292]);
const AUTHOR = new Set([0x013b, 0x8298, 0xa430]);
const DESCRIPTION = new Set([0x010e, 0x9286, 0x9c9b, 0x9c9c, 0x9c9f]);

/** Returns { orientation, found } for a TIFF block (the payload of an EXIF segment). */
export function parseTiff(t) {
  const found = new Set();
  let orientation = 1;
  const order = t.length >= 8 ? t.toString('latin1', 0, 2) : '';
  if (order !== 'II' && order !== 'MM') return { orientation, found };
  const le = order === 'II';
  const u16 = (o) => (o + 2 <= t.length ? (le ? t.readUInt16LE(o) : t.readUInt16BE(o)) : 0);
  const u32 = (o) => (o + 4 <= t.length ? (le ? t.readUInt32LE(o) : t.readUInt32BE(o)) : 0);
  const visited = new Set();

  function readIfd(off, isThumbnail) {
    if (!off || off + 2 > t.length || visited.has(off)) return 0;
    visited.add(off);
    const n = Math.min(u16(off), 512);
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      if (e + 12 > t.length) break;
      const tag = u16(e);
      if (isThumbnail) { found.add('thumbnail'); continue; }
      if (tag === 0x0112) { const v = u16(e + 8); if (v >= 1 && v <= 8) orientation = v; }
      else if (tag === 0x8769) readIfd(u32(e + 8), false); // pointer to the Exif sub-block
      else if (tag === 0x8825) found.add('location'); // pointer to the GPS sub-block
      else if (tag === 0xa005) continue; // interoperability pointer
      else if (tag === 0x927c) found.add('makernote');
      else if (CAMERA.has(tag)) found.add('camera');
      else if (SETTINGS.has(tag)) found.add('settings');
      else if (DATETIME.has(tag)) found.add('datetime');
      else if (tag === 0x0131) found.add('software');
      else if (AUTHOR.has(tag)) found.add('author');
      else if (DESCRIPTION.has(tag)) found.add('description');
      else if (!TECHNICAL.has(tag)) found.add('other');
    }
    return u32(off + 2 + n * 12);
  }
  const next = readIfd(u32(4), false);
  if (next) readIfd(next, true);
  return { orientation, found };
}

/** Smallest valid EXIF block: it only says how to rotate the picture, nothing else. */
function orientationTiff(o) {
  const b = Buffer.alloc(26);
  b.write('MM', 0, 'latin1'); b.writeUInt16BE(42, 2); b.writeUInt32BE(8, 4);
  b.writeUInt16BE(1, 8); b.writeUInt16BE(0x0112, 10); b.writeUInt16BE(3, 12);
  b.writeUInt32BE(1, 14); b.writeUInt16BE(o, 18);
  return b;
}

// ---------- shared result helpers ----------
const newReport = (format) => ({ format, hasC2pa: false, provenanceKept: [], found: new Set(), orientationKept: false });
function finish(r, data) {
  return {
    data,
    report: {
      format: r.format,
      hasC2pa: r.hasC2pa,
      hasProvenance: r.hasC2pa || r.provenanceKept.length > 0,
      provenanceKept: r.provenanceKept,
      orientationKept: r.orientationKept,
      removed: [...r.found].map((id) => ({ id, label: label(id) })),
    },
  };
}

// ---------- JPEG ----------
const EXIF_SIG = Buffer.from('Exif\0\0', 'latin1');
const XMP_SIG = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');

function processJpeg(buf, strip) {
  const r = newReport('jpeg');
  const out = [buf.subarray(0, 2)];
  let pos = 2;
  while (pos + 2 <= buf.length) {
    if (buf[pos] !== 0xff) throw new Error('Corrupt JPEG: bad marker');
    const m = buf[pos + 1];
    if (m === 0xff) { pos++; continue; }
    if (m === 0xd9 || m === 0xda) { out.push(buf.subarray(pos)); break; } // pixels begin: copy the rest untouched
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { out.push(buf.subarray(pos, pos + 2)); pos += 2; continue; }
    if (pos + 4 > buf.length) throw new Error('Corrupt JPEG: truncated segment');
    const len = buf.readUInt16BE(pos + 2);
    const end = pos + 2 + len;
    if (len < 2 || end > buf.length) throw new Error('Corrupt JPEG: bad segment length');
    const seg = buf.subarray(pos, end);
    const payload = buf.subarray(pos + 4, end);
    let keep = true;

    if (m === 0xe1 && payload.subarray(0, 6).equals(EXIF_SIG)) {
      const { orientation, found } = parseTiff(payload.subarray(6));
      found.forEach((c) => r.found.add(c));
      if (strip) {
        keep = false;
        if (orientation !== 1) { // keep the picture upright without leaking anything else
          const t = orientationTiff(orientation);
          const hdr = Buffer.from([0xff, 0xe1, 0, 0]);
          hdr.writeUInt16BE(2 + EXIF_SIG.length + t.length, 2);
          out.push(hdr, EXIF_SIG, t);
          r.orientationKept = true;
        }
      }
    } else if (m === 0xe1 && payload.subarray(0, XMP_SIG.length).equals(XMP_SIG)) {
      if (hasProvenance(payload)) r.provenanceKept.push('XMP provenance fields');
      else { r.found.add('xmp'); keep = !strip; }
    } else if (m === 0xeb) { // APP11 = JUMBF, where C2PA lives. Always kept.
      if (payload.includes('c2pa')) r.hasC2pa = true;
      r.provenanceKept.push('JUMBF / C2PA segment');
    } else if (m === 0xed) { // APP13 = Photoshop / IPTC
      if (hasProvenance(payload)) r.provenanceKept.push('IPTC provenance fields');
      else { r.found.add('iptc'); keep = !strip; }
    } else if (m === 0xfe) { // COM = free-text comment
      r.found.add('description'); keep = !strip;
    }
    if (keep) out.push(seg);
    pos = end;
  }
  return finish(r, strip ? Buffer.concat(out) : buf);
}

// ---------- PNG ----------
function pngTextInfo(type, d) {
  const z = d.indexOf(0);
  if (z < 0) return { key: '', text: '' };
  const key = d.toString('latin1', 0, z);
  try {
    if (type === 'tEXt') return { key, text: d.toString('latin1', z + 1) };
    if (type === 'zTXt') return { key, text: inflateSync(d.subarray(z + 2)).toString('latin1') };
    // iTXt layout: key\0 compressionFlag compressionMethod language\0 translatedKey\0 text
    const compressed = d[z + 1];
    let p = d.indexOf(0, z + 3) + 1;
    p = d.indexOf(0, p) + 1;
    const body = d.subarray(p);
    return { key, text: (compressed ? inflateSync(body) : body).toString('latin1') };
  } catch {
    return { key, text: '' };
  }
}

function pngChunk(type, data) {
  const b = Buffer.alloc(12 + data.length);
  b.writeUInt32BE(data.length, 0); b.write(type, 4, 'latin1'); data.copy(b, 8);
  b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
  return b;
}

function processPng(buf, strip) {
  const r = newReport('png');
  const out = [PNG_SIG];
  let pos = 8;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const end = pos + 12 + len;
    if (end > buf.length) throw new Error('Corrupt PNG: chunk exceeds file');
    const data = buf.subarray(pos + 8, pos + 8 + len);
    let keep = true;

    if (type === 'caBX') { r.hasC2pa = true; r.provenanceKept.push('caBX / C2PA chunk'); }
    else if (type === 'eXIf') {
      const { orientation, found } = parseTiff(data);
      found.forEach((c) => r.found.add(c));
      if (strip) {
        keep = false;
        if (orientation !== 1) { out.push(pngChunk('eXIf', orientationTiff(orientation))); r.orientationKept = true; }
      }
    } else if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const { key, text } = pngTextInfo(type, data);
      if (hasProvenance(Buffer.from(`${key} ${text}`, 'latin1'))) r.provenanceKept.push(`Text chunk "${key}" (provenance)`);
      else { r.found.add(/xmp/i.test(key) ? 'xmp' : 'text'); keep = !strip; }
    } else if (type === 'tIME') { r.found.add('timestamp'); keep = !strip; }

    if (keep) out.push(buf.subarray(pos, end));
    pos = end;
    if (type === 'IEND') break;
  }
  return finish(r, strip ? Buffer.concat(out) : buf);
}

// ---------- WebP ----------
function riffChunk(type, data) {
  const b = Buffer.alloc(8 + data.length + (data.length % 2));
  b.write(type, 0, 'latin1'); b.writeUInt32LE(data.length, 4); data.copy(b, 8);
  return b;
}

function processWebp(buf, strip) {
  const r = newReport('webp');
  const chunks = [];
  let orientation = 1;
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const type = buf.toString('latin1', pos, pos + 4);
    const len = buf.readUInt32LE(pos + 4);
    if (pos + 8 + len > buf.length) throw new Error('Corrupt WebP: chunk exceeds file');
    const end = pos + 8 + len + (len % 2);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    let keep = true;
    if (type === 'C2PA') { r.hasC2pa = true; r.provenanceKept.push('C2PA chunk'); }
    else if (type === 'EXIF') {
      const t = data.subarray(0, 6).equals(EXIF_SIG) ? data.subarray(6) : data;
      const p = parseTiff(t);
      p.found.forEach((c) => r.found.add(c));
      orientation = p.orientation;
      keep = !strip;
    } else if (type === 'XMP ') {
      if (hasProvenance(data)) r.provenanceKept.push('XMP provenance fields');
      else { r.found.add('xmp'); keep = !strip; }
    }
    if (keep) chunks.push({ type, data, whole: buf.subarray(pos, Math.min(end, buf.length)) });
    pos = end;
  }
  if (!strip) return finish(r, buf);

  if (orientation !== 1) { // re-add an orientation-only EXIF chunk so the picture stays upright
    const idx = chunks.findIndex((c) => c.type === 'VP8X');
    chunks.splice(idx + 1, 0, { type: 'EXIF', data: Buffer.alloc(0), whole: riffChunk('EXIF', orientationTiff(orientation)) });
    r.orientationKept = true;
  }
  const vp8x = chunks.find((c) => c.type === 'VP8X'); // keep its feature flags truthful
  if (vp8x) {
    const d = Buffer.from(vp8x.data);
    const has = (t) => chunks.some((c) => c.type === t);
    d[0] = has('EXIF') ? d[0] | 0x08 : d[0] & ~0x08;
    d[0] = has('XMP ') ? d[0] | 0x04 : d[0] & ~0x04;
    vp8x.whole = riffChunk('VP8X', d);
  }
  const body = Buffer.concat(chunks.map((c) => c.whole));
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(4 + body.length, 4); head.write('WEBP', 8, 'latin1');
  return finish(r, Buffer.concat([head, body]));
}

// ---------- public API ----------
function run(buf, strip) {
  const fmt = detectFormat(buf);
  if (!fmt) throw new Error('Unsupported or corrupt file: not a JPEG, PNG or WebP image.');
  if (fmt === 'jpeg') return processJpeg(buf, strip);
  if (fmt === 'png') return processPng(buf, strip);
  return processWebp(buf, strip);
}

/** Look inside a file without changing it. */
export const analyzeMetadata = (buf) => run(buf, false).report;

/** Remove private metadata. Provenance (C2PA etc.) is preserved byte-for-byte. */
export const stripPrivateMetadata = (buf) => run(buf, true);
