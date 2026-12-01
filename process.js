// Clearframe processing engine.
//
// Two modes:
//   "metadata" - lossless. Only private metadata is removed (see metadata.js).
//   "optimize" - compress / convert / resize with sharp, then metadata is gone
//                because re-encoding writes a brand-new file.
//
// C2PA rule: re-encoding destroys content credentials. So a file that carries
// credentials or AI-origin markers is NEVER re-encoded. It gets the lossless
// metadata-only treatment instead, and the user is told why.

import sharp from 'sharp';
import { analyzeMetadata, stripPrivateMetadata, detectFormat } from './metadata.js';

export const MAX_PIXELS = 100_000_000; // refuse decompression bombs (about 10000 x 10000)
export const MAX_DIMENSION = 16000;

const FORMATS = { jpeg: { mime: 'image/jpeg', ext: 'jpg' }, png: { mime: 'image/png', ext: 'png' }, webp: { mime: 'image/webp', ext: 'webp' } };
export const formatInfo = (f) => FORMATS[f];

export class UserError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/** Turn untrusted input (query string values) into safe, validated options. */
export function parseOptions(raw = {}) {
  const mode = raw.mode ?? 'optimize';
  if (!['metadata', 'optimize'].includes(mode)) throw new UserError('Invalid mode.');
  const format = raw.format ?? 'original';
  if (!['original', 'jpeg', 'png', 'webp'].includes(format)) throw new UserError('Invalid output format.');
  const int = (v, name, min, max, fallback) => {
    if (v === undefined || v === null || v === '') return fallback;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new UserError(`${name} must be a whole number from ${min} to ${max}.`);
    return n;
  };
  return {
    mode,
    format,
    quality: int(raw.quality, 'Quality', 1, 100, 80),
    width: int(raw.width, 'Width', 1, MAX_DIMENSION, null),
    height: int(raw.height, 'Height', 1, MAX_DIMENSION, null),
  };
}

const pct = (orig, now) => (orig > 0 ? Math.round(((orig - now) / orig) * 1000) / 10 : 0);

function metadataOnly(input, inFormat, report, notes, warnings) {
  const { data, report: r } = stripPrivateMetadata(input);
  return { data, outFormat: inFormat, reencoded: false, report: r, notes, warnings };
}

export async function processImage(input, rawOptions) {
  const opts = parseOptions(rawOptions);
  const inFormat = detectFormat(input);
  if (!inFormat) throw new UserError('This file is not a valid JPG, PNG or WebP image.', 415);

  let before;
  try { before = analyzeMetadata(input); }
  catch (e) { throw new UserError('This image file looks damaged and could not be read.'); }

  const notes = [];
  const warnings = [];
  const wantsReencode = opts.mode === 'optimize';
  let result;

  if (before.hasProvenance) {
    // Protected file: lossless metadata removal only.
    if (wantsReencode) {
      warnings.push('Content credentials / AI-origin information found. To protect them, this image was NOT compressed, converted or resized.');
    }
    warnings.push('Credentials were kept in the file, but any change to a file\u2019s bytes can make a verifier report the signature as no longer matching. Keep your original too.');
    result = metadataOnly(input, inFormat, before, notes, warnings);
  } else if (!wantsReencode) {
    result = metadataOnly(input, inFormat, before, notes, warnings);
  } else {
    result = await optimize(input, inFormat, before, opts, notes, warnings);
  }

  const { data, outFormat } = result;
  let meta;
  try { meta = await sharp(data, { limitInputPixels: MAX_PIXELS }).metadata(); }
  catch { throw new Error('Output verification failed.'); } // our own output must always be readable
  return {
    data,
    mime: FORMATS[outFormat].mime,
    ext: FORMATS[outFormat].ext,
    info: {
      format: outFormat,
      width: meta.width,
      height: meta.height,
      originalSize: input.length,
      newSize: data.length,
      savedPercent: pct(input.length, data.length),
      reencoded: result.reencoded,
      removed: before.removed,
      hasProvenance: before.hasProvenance,
      hasC2pa: before.hasC2pa,
      provenanceKept: before.provenanceKept,
      notes: result.notes,
      warnings: result.warnings,
    },
  };
}

async function optimize(input, inFormat, before, opts, notes, warnings) {
  const outFormat = opts.format === 'original' ? inFormat : opts.format;
  const base = sharp(input, { limitInputPixels: MAX_PIXELS, failOn: 'error' });
  let meta;
  try { meta = await base.metadata(); }
  catch (e) {
    if (/pixel limit/i.test(e.message)) throw new UserError('This image has too many pixels (limit 100 megapixels).', 413);
    throw new UserError('This image file looks damaged and could not be read.');
  }
  const animated = (meta.pages || 1) > 1;
  const keepAnimation = animated && outFormat === 'webp';
  if (animated && !keepAnimation) warnings.push('This is an animated image. Only the first frame was kept.');

  let img = sharp(input, { limitInputPixels: MAX_PIXELS, failOn: 'error', animated: keepAnimation });
  if (!keepAnimation) img = img.rotate(); // apply the rotation tag, because the tag itself is dropped
  if (opts.width || opts.height) {
    img = img.resize({ width: opts.width ?? undefined, height: opts.height ?? undefined, fit: 'inside', withoutEnlargement: true });
  }
  if (outFormat === 'jpeg') {
    if (meta.hasAlpha) { img = img.flatten({ background: '#ffffff' }); warnings.push('JPG has no transparency. Transparent areas were filled with white.'); }
    img = img.jpeg({ quality: opts.quality, mozjpeg: true });
  } else if (outFormat === 'png') {
    img = img.png({ compressionLevel: 9, effort: 7 }); // PNG is always lossless
    if (opts.quality < 100 && inFormat !== 'png') notes.push('PNG is lossless, so the quality setting does not apply to PNG output.');
  } else {
    img = img.webp({ quality: opts.quality, effort: 5, lossless: opts.quality === 100 && !animated });
  }
  img = img.keepIccProfile(); // colour profile is not private, and keeps colours accurate

  let out;
  try { out = await img.toBuffer(); }
  catch (e) { throw new UserError('This image could not be processed. The file may be damaged.'); }

  // Never hand back something bigger than a metadata-only copy of the original.
  const stripped = stripPrivateMetadata(input);
  const sameFormat = outFormat === inFormat;
  if (sameFormat && out.length >= stripped.data.length && !didResize(meta, out, opts)) {
    notes.push('This image was already well optimized, so the original pixels were kept and only private metadata was removed.');
    return { data: stripped.data, outFormat: inFormat, reencoded: false, report: stripped.report, notes, warnings };
  }
  if (out.length > input.length) notes.push('The converted file is larger than the original. Try a lower quality or a different format.');
  return { data: out, outFormat, reencoded: true, report: before, notes, warnings };
}

// True if the requested dimensions would actually change this image.
function didResize(meta, out, opts) {
  const w = opts.width ?? Infinity, h = opts.height ?? Infinity;
  return (meta.width > w || meta.height > h);
}
