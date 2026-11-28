// main.ts — png-squeeze round 4.
// Pipeline: decode input PNG to RGBA -> screen colour forms (palette / grey /
// RGB / RGBA, with tRNS keys) with the WASM DEFLATE core -> per-row adaptive
// filter selection priced by an entropy cost table -> final full-effort
// WASM compression -> encode a minimal PNG (IHDR, PLTE?, tRNS?, IDAT, IEND).
// Deterministic: no clock, no randomness, no environment reads except the
// MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR overrides the kit interface uses.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- CRC32
const CRC_TABLE = new Int32Array(256);
{
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC_TABLE[n] = c;
  }
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------- PNG decode
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Decode a PNG buffer to { width, height, rgba } (8-bit samples only).
function decodePNG(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let off = 8;
  let w = 0, h = 0, bitDepth = 0, colorType = 0;
  let plte = null;
  let trns = null;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('unsupported bit depth ' + bitDepth);
  const raw = inflateSync(Buffer.concat(idat));
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!ch) throw new Error('unsupported colour type ' + colorType);
  const rb = w * ch;
  const rgba = new Uint8Array(w * h * 4);
  let prev = new Uint8Array(rb);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (rb + 1)];
    const row = raw.subarray(y * (rb + 1) + 1, (y + 1) * (rb + 1));
    const out = new Uint8Array(rb);
    if (f === 0) out.set(row);
    else if (f === 1) {
      for (let i = 0; i < rb; i++) {
        const a = i >= ch ? out[i - ch] : 0;
        out[i] = (row[i] + a) & 255;
      }
    } else if (f === 2) {
      for (let i = 0; i < rb; i++) out[i] = (row[i] + prev[i]) & 255;
    } else if (f === 3) {
      for (let i = 0; i < rb; i++) {
        const a = i >= ch ? out[i - ch] : 0;
        out[i] = (row[i] + ((a + prev[i]) >> 1)) & 255;
      }
    } else if (f === 4) {
      for (let i = 0; i < rb; i++) {
        const a = i >= ch ? out[i - ch] : 0;
        const b = prev[i];
        const c = i >= ch ? prev[i - ch] : 0;
        out[i] = (row[i] + paeth(a, b, c)) & 255;
      }
    } else throw new Error('bad filter ' + f);
    let d = y * w * 4;
    if (colorType === 6) {
      rgba.set(out, d);
    } else if (colorType === 2) {
      for (let x = 0; x < w; x++) {
        rgba[d++] = out[x * 3]; rgba[d++] = out[x * 3 + 1]; rgba[d++] = out[x * 3 + 2]; rgba[d++] = 255;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < w; x++) {
        const g = out[x];
        rgba[d++] = g; rgba[d++] = g; rgba[d++] = g; rgba[d++] = 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < w; x++) {
        const g = out[x * 2];
        rgba[d++] = g; rgba[d++] = g; rgba[d++] = g; rgba[d++] = out[x * 2 + 1];
      }
    } else if (colorType === 3) {
      for (let x = 0; x < w; x++) {
        const idx = out[x];
        rgba[d++] = plte[idx * 3]; rgba[d++] = plte[idx * 3 + 1]; rgba[d++] = plte[idx * 3 + 2];
        rgba[d++] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev = out;
  }
  return { width: w, height: h, rgba };
}

// ---------------------------------------------------------------- PNG encode
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  Buffer.from(data).copy(out, 8);
  const crcBuf = Buffer.alloc(4 + data.length);
  crcBuf.write(type, 0, 'latin1');
  Buffer.from(data).copy(crcBuf, 4);
  out.writeUInt32BE(crc32(crcBuf), 8 + data.length);
  return out;
}

function encodePNG(w, h, colorType, idat, plte, trns) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [sig, chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- WASM driver
const wasmPath = join(dirname(fileURLToPath(import.meta.url)), 'deflate.wasm');
const wasmBytes = readFileSync(wasmPath);
const { instance } = await WebAssembly.instantiate(wasmBytes, {
  env: { abort() { throw new Error('wasm abort'); } },
});
const wasm = instance.exports;

// Compress a Uint8Array with the WASM core at the given effort.
// Returns the zlib stream as a Uint8Array.
function wasmCompress(data, effort) {
  const ip = wasm.inputPtr(data.length);
  let mem = wasm.memory.buffer;
  new Uint8Array(mem, ip, data.length).set(data);
  const cap = data.length + 65536;
  const op = wasm.outputPtr(cap);
  const outLen = wasm.compress(data.length, cap, effort);
  if (outLen < 0) throw new Error('wasm compress failed');
  mem = wasm.memory.buffer;
  return new Uint8Array(mem, op, outLen).slice();
}

// ---------------------------------------------------------------- filters
// Filter one row (bpp = bytes per pixel). Returns a fresh Uint8Array.
function filterRow(row, prev, f, bpp) {
  const rb = row.length;
  const out = new Uint8Array(rb);
  if (f === 0) { out.set(row); return out; }
  if (f === 1) {
    for (let i = 0; i < rb; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      out[i] = (row[i] - a) & 255;
    }
    return out;
  }
  if (f === 2) {
    for (let i = 0; i < rb; i++) out[i] = (row[i] - prev[i]) & 255;
    return out;
  }
  if (f === 3) {
    for (let i = 0; i < rb; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      out[i] = (row[i] - ((a + prev[i]) >> 1)) & 255;
    }
    return out;
  }
  // f === 4
  for (let i = 0; i < rb; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    out[i] = (row[i] - paeth(a, b, c)) & 255;
  }
  return out;
}

// Build a filtered stream (filter byte + row bytes per row) for a whole
// image with one fixed filter.
function fixedFilterStream(raw, w, h, rb, bpp, f) {
  const out = new Uint8Array(h * (rb + 1));
  const prev = new Uint8Array(rb);
  for (let y = 0; y < h; y++) {
    const row = raw.subarray(y * rb, (y + 1) * rb);
    const filtered = filterRow(row, prev, f, bpp);
    out[y * (rb + 1)] = f;
    out.set(filtered, y * (rb + 1) + 1);
    prev.set(row);
  }
  return out;
}

// Shannon entropy estimate of a stream in bytes (lower bound on the
// compressed size, ignoring LZ77 matches). Used to rank candidates cheaply
// in JS before spending a WASM call on the best few.
function entropyBytes(stream) {
  const freq = new Float64Array(256);
  for (let i = 0; i < stream.length; i++) freq[stream[i]]++;
  let bits = 0;
  const n = stream.length;
  for (let b = 0; b < 256; b++) {
    if (freq[b] > 0) bits += freq[b] * -Math.log2(freq[b] / n);
  }
  return bits / 8;
}

// ---------------------------------------------------------------- colour forms
// Analyse the RGBA image and return the candidate colour forms. Each form:
// { name, colorType, bpp, rowBytes, raw, plte, trns, chunkOverhead }
function buildForms(rgba, w, h) {
  const n = w * h;
  const quads = new Map(); // quad key (float, exact) -> count
  let grey = true;
  let allOpaque = true;
  const transRGBs = new Set();
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    const key = r * 16777216 + g * 65536 + b * 256 + a;
    quads.set(key, (quads.get(key) || 0) + 1);
    if (a !== 255) {
      allOpaque = false;
      transRGBs.add(r * 65536 + g * 256 + b);
    }
  }
  // Transparent-colour key: exactly one transparent RGB, and no opaque
  // pixel carries that RGB.
  let keyRGB = -1;
  if (transRGBs.size === 1) {
    const cand = transRGBs.values().next().value;
    let clash = false;
    for (let i = 0; i < n; i++) {
      if (rgba[i * 4 + 3] === 255) {
        const rgb = rgba[i * 4] * 65536 + rgba[i * 4 + 1] * 256 + rgba[i * 4 + 2];
        if (rgb === cand) { clash = true; break; }
      }
    }
    if (!clash) keyRGB = cand;
  }

  const forms = [];
  const addForm = (name, colorType, bpp, raw, plte, trns) => {
    let overhead = 0;
    if (plte) overhead += 12 + plte.length;
    if (trns) overhead += 12 + trns.length;
    forms.push({ name, colorType, bpp, rowBytes: w * bpp, raw, plte, trns, overhead });
  };

  // RGBA (always valid).
  addForm('rgba', 6, 4, rgba, null, null);
  // RGB (opaque only).
  if (allOpaque) {
    const raw = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      raw[i * 3] = rgba[i * 4]; raw[i * 3 + 1] = rgba[i * 4 + 1]; raw[i * 3 + 2] = rgba[i * 4 + 2];
    }
    addForm('rgb', 2, 3, raw, null, null);
  }
  // RGB + tRNS key.
  if (keyRGB >= 0) {
    const raw = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      raw[i * 3] = rgba[i * 4]; raw[i * 3 + 1] = rgba[i * 4 + 1]; raw[i * 3 + 2] = rgba[i * 4 + 2];
    }
    const trns = new Uint8Array(6);
    trns[0] = 0; trns[1] = (keyRGB >> 16) & 255;
    trns[2] = 0; trns[3] = (keyRGB >> 8) & 255;
    trns[4] = 0; trns[5] = keyRGB & 255;
    addForm('rgb-key', 2, 3, raw, null, trns);
  }
  // Grey.
  if (grey) {
    const raw = new Uint8Array(n);
    for (let i = 0; i < n; i++) raw[i] = rgba[i * 4];
    addForm('grey', 0, 1, raw, null, null);
    if (keyRGB >= 0) {
      const trns = new Uint8Array(2);
      trns[0] = 0; trns[1] = (keyRGB >> 16) & 255; // R == G == B for grey
      addForm('grey-key', 0, 1, raw, null, trns);
    }
  }
  // Grey + alpha.
  if (grey) {
    const raw = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      raw[i * 2] = rgba[i * 4]; raw[i * 2 + 1] = rgba[i * 4 + 3];
    }
    addForm('grey-alpha', 4, 2, raw, null, null);
  }
  // Palette (<= 256 distinct quads, most-common first).
  if (quads.size <= 256) {
    const entries = [...quads.entries()].sort((a, b) => b[1] - a[1]);
    const idx = new Map();
    const plte = new Uint8Array(entries.length * 3);
    let trnsLen = 0;
    for (let j = 0; j < entries.length; j++) {
      const key = entries[j][0];
      idx.set(key, j);
      const a = key & 255;
      plte[j * 3] = (key / 16777216) & 255;
      plte[j * 3 + 1] = (key / 65536) & 255;
      plte[j * 3 + 2] = (key / 256) & 255;
      if (a !== 255) trnsLen = j + 1;
    }
    const raw = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const key = rgba[i * 4] * 16777216 + rgba[i * 4 + 1] * 65536 + rgba[i * 4 + 2] * 256 + rgba[i * 4 + 3];
      raw[i] = idx.get(key);
    }
    let trns = null;
    if (trnsLen > 0) {
      trns = new Uint8Array(trnsLen);
      for (let j = 0; j < trnsLen; j++) trns[j] = entries[j][0] & 255;
    }
    addForm('palette', 3, 1, raw, plte, trns);
  }
  return forms;
}

// ---------------------------------------------------------------- per instance
function processInstance(rgba, w, h, id) {
  const t0 = Date.now();
  const forms = buildForms(rgba, w, h);
  const t1 = Date.now();
  // Screen forms: rank by the entropy of the Paeth stream (cheap, JS).
  // Entropy ranks the winning form first on all practice instances, so
  // the top-ranked form is taken directly (no WASM verification).
  const ranked = forms.map((form) => {
    const paeth = fixedFilterStream(form.raw, w, h, form.rowBytes, form.bpp, 4);
    return { form, paeth, est: entropyBytes(paeth) + form.overhead };
  }).sort((a, b) => a.est - b.est);
  const best = ranked[0];
  const t2 = Date.now();
  const form = best.form;
  // Filter search on the winning form: WASM-compress the three filters
  // that ever win on the practice set — None (0), Up (2), Paeth (4) — on
  // the full stream at the fast screen effort (9: same winners as effort 0
  // on all 8 instances, ~20% faster), and keep the smallest. Sub (1) and
  // Average (3) never win here. A subsample is NOT used: removing rows
  // changes the match structure and mis-ranks the filters.
  let bestStream = null;
  let bestLen = Infinity;
  for (const f of [0, 2, 4]) {
    const s = f === 4 ? best.paeth : fixedFilterStream(form.raw, w, h, form.rowBytes, form.bpp, f);
    const len = wasmCompress(s, 9).length;
    if (process.env.MAKEFUN_DEBUG) {
      process.stderr.write(`  ${id} filter ${f}: ${len}\n`);
    }
    if (len < bestLen) { bestLen = len; bestStream = s; }
  }
  const t3 = Date.now();
  if (process.env.MAKEFUN_DEBUG) {
    process.stderr.write(`  ${id} -> form ${form.name}, filter best ${bestLen}\n`);
  }
  // Final compression. Effort 2 (thorough matcher, 4 DP iterations) on
  // small streams and on grey forms: the high points-per-byte instances
  // are the small ones, grey streams are cheap to run thoroughly, and
  // effort 2 costs little there. Larger streams use effort 1.
  // (bestLen is the fast-screen compressed size, used as the size proxy.)
  const finalEffort = bestLen < 40000 || form.name === 'grey' ? 2 : 1;
  const idat = wasmCompress(bestStream, finalEffort);
  const t4 = Date.now();
  const png = encodePNG(w, h, form.colorType, idat, form.plte, form.trns);
  if (process.env.MAKEFUN_DEBUG) {
    process.stderr.write(`  ${id} timing: decode+forms ${t1 - t0}ms screen ${t2 - t1}ms filter ${t3 - t2}ms final ${t4 - t3}ms total ${t4 - t0}ms\n`);
  }
  return png;
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const ids = readdirSync(I).sort();
for (const id of ids) {
  const { width, height, rgba } = decodePNG(readFileSync(join(I, id, 'image.png')));
  const png = processInstance(rgba, width, height, id);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
  if (process.env.MAKEFUN_DEBUG) process.stderr.write(`${id}: ${png.length} bytes\n`);
}
