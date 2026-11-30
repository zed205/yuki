/*
 * Makes the "not connected" toolbar icons for the Yuki Browser Control extension.
 *
 * The shipped icons are a violet gradient (hue ~246-260deg). We keep every pixel's
 * lightness/alpha and re-map just the violet family to an orange family, so the
 * glyph, antialiasing and gradient direction survive while the state is unmistakable.
 *
 *   node scripts/make-off-icons.js
 *
 * Output: extension/icons/icon{16,32,48,128}-off.png
 * (committed — the service worker can't draw at runtime, so the files must exist)
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ICON_DIR = path.join(__dirname, '..', 'extension', 'icons');
const SIZES = [16, 32, 48, 128];

// ---- PNG decode (8-bit RGB/RGBA, all filter types) --------------------------
function decode(file) {
  const buf = fs.readFileSync(file);
  let o = 8, w = 0, h = 0, color = 0;
  const idat = [];
  while (o < buf.length) {
    const len = buf.readUInt32BE(o);
    const type = buf.toString('ascii', o + 4, o + 8);
    const data = buf.slice(o + 8, o + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); color = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    o += 12 + len;
  }
  const ch = color === 6 ? 4 : color === 2 ? 3 : color === 0 ? 1 : 0;
  if (!ch) throw new Error('unsupported color type ' + color);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const out = Buffer.alloc(h * stride);
  let pos = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[pos++];
    const line = raw.slice(pos, pos + stride); pos += stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= ch ? out[y * stride + x - ch] : 0;
      const up = y > 0 ? out[(y - 1) * stride + x] : 0;
      let v = line[x];
      if (filter === 1) v = (v + left) & 255;
      else if (filter === 2) v = (v + up) & 255;
      else if (filter === 3) v = (v + left + up) & 255;
      out[y * stride + x] = v;
    }
  }
  return { w, h, ch, pixels: out };
}

// ---- PNG encode (RGBA, filter 0) -------------------------------------------
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function encode(file, w, h, rgba) {
  const stride = w * 4;
  const raw = Buffer.alloc(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0; // filter byte
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0)),
  ]));
}

// ---- colour remap ----------------------------------------------------------
function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0, s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return [h, s, l];
}
function hue2rgb(p, q, t) {
  if (t < 0) t += 1; if (t > 1) t -= 1;
  if (t < 1 / 6) return p + (q - p) * 6 * t;
  if (t < 1 / 2) return q;
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
  return p;
}
function hslToRgb(h, s, l) {
  if (!s) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  h /= 360;
  return [hue2rgb(p, q, h + 1 / 3), hue2rgb(p, q, h), hue2rgb(p, q, h - 1 / 3)]
    .map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255));
}

// Round-trip sanity: a bad conversion silently produced magenta once already.
for (const c of [[85, 68, 230], [117, 59, 235], [255, 255, 255], [0, 0, 0], [200, 30, 90]]) {
  const [h, s, l] = rgbToHsl(c[0], c[1], c[2]);
  const back = hslToRgb(h, s, l);
  const d = Math.max(Math.abs(back[0] - c[0]), Math.abs(back[1] - c[1]), Math.abs(back[2] - c[2]));
  if (d > 1) throw new Error(`hsl round-trip off by ${d} for rgb(${c}) -> ${back}`);
}

function toOff(im) {
  const n = im.w * im.h;
  const rgba = Buffer.alloc(n * 4);
  const src = im.pixels;
  let shifted = 0;
  for (let i = 0; i < n; i++) {
    let r, g, b, a;
    if (im.ch === 4) { r = src[i * 4]; g = src[i * 4 + 1]; b = src[i * 4 + 2]; a = src[i * 4 + 3]; }
    else if (im.ch === 3) { r = src[i * 3]; g = src[i * 3 + 1]; b = src[i * 3 + 2]; a = 255; }
    else { const v = src[i]; r = g = b = v; a = 255; }
    const [h, s, l] = rgbToHsl(r, g, b);
    if (s > 0.12 && h >= 215 && h <= 300) {
      const out = 22 + (h - 252) * 1.25;
      const [R, G, B] = hslToRgb(((out % 360) + 360) % 360, Math.min(1, s * 1.06), l);
      r = R; g = G; b = B;
      shifted++;
    }
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = a;
  }
  return { rgba, shifted };
}

// ---- main ---------------------------------------------------------------
for (const size of SIZES) {
  const base = path.join(ICON_DIR, `icon${size}.png`);
  if (!fs.existsSync(base)) { console.warn(`skip (no base): icon${size}.png`); continue; }
  const im = decode(base);
  const { rgba, shifted } = toOff(im);
  const out = path.join(ICON_DIR, `icon${size}-off.png`);
  encode(out, im.w, im.h, rgba);
  console.log(`icon${size}-off.png  ${im.w}x${im.h}  retinted ${shifted}/${im.w * im.h} px`);
}
console.log(`done -> ${ICON_DIR}`);
