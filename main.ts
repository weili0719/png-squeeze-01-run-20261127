// png-squeeze-01-run-20261127 entry.
// Lossless PNG re-encoder: colour-type reduction (palette / grey / RGB / RGBA,
// with tRNS), per-row filter choice (unfiltered vs brute-force per-row search),
// and a custom optimal-parse DEFLATE (hash-chain matcher, shortest-path DP over
// 128 KB blocks with three cost iterations, package-merge length-limited
// Huffman), with Node zlib level 9 as a safety net. Pure Node built-ins, no
// network, fully deterministic (no clock, no randomness).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
// v2 encoder (dev): colour reduction + per-row filter search + optimal-parse DEFLATE.
// Written fresh for this bounty. Pure Node built-ins.

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out.set([type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)], 4);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function pngOf(chunks) {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  let size = 8;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(sig, 0);
  let at = 8;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}
function ihdr(w, h, ct) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, w);
  new DataView(d.buffer).setUint32(4, h);
  d[8] = 8; d[9] = ct;
  return d;
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev ? prev[i] : 0);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev ? prev[i] : 0)) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => {
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      return { r: b[0], g: b[1], b: b[2], a: b[3], word, count };
    });
  }
  return { opaque, grey, colours };
}

function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0, tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  return paletteFormEntries(rgba, entries);
}

function paletteFormEntries(rgba, entries) {
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// Filter `samples` (height rows of width*bpp) by `choice`:
// number = fixed filter; 'minsum' = min signed-sum per row; 'brute' = per-row
// zlib-4 cost with the previous 32 KiB as dictionary (kit's brute idea).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  const trialRow = new Uint8Array(stride + 1);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0, best = Infinity;
    const before = raw.subarray(Math.max(0, at - 32768), at);
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else {
        trialRow[0] = t;
        trialRow.set(trial[t], 1);
        cost = deflateSync(trialRow, before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ ct: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns,
        filters: [0] });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    filters: [0, 'brute'] });
  return forms;
}

const chunkBytes = (f) => (f.plte ? 12 + f.plte.length : 0) + (f.trns ? 12 + f.trns.length : 0);

function encode(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = z.length + chunkBytes(form);
      if (best === null || bytes < best.bytes) best = { form, data, bytes, choice };
    }
  }
  // Final: optimal-parse DEFLATE on the winning filtered data; zlib-9 as a
  // safety net (take whichever stream is smaller; both are deterministic).
  const stride = width * best.form.bpp + 1;
  let z9 = deflateOptimal(best.data);
  const z9plain = deflateSync(best.data, { level: 9, memLevel: 9 });
  if (z9plain.length < z9.length) z9 = z9plain;
  const chunks = [chunk('IHDR', ihdr(width, height, best.form.ct))];
  if (best.form.plte) chunks.push(chunk('PLTE', best.form.plte));
  if (best.form.trns) chunks.push(chunk('tRNS', best.form.trns));
  chunks.push(chunk('IDAT', new Uint8Array(z9)));
  chunks.push(chunk('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

// Custom optimal-parse DEFLATE (zopfli-style), written from scratch for this bounty.
// Pure Node built-ins only. Deterministic: no clock, no randomness.
// API: deflateOptimal(data: Uint8Array) -> Uint8Array (a zlib stream).

const MAX_CHAIN = 512;
const MAX_OPT = 8;          // hash-chain walk limit per position
const BLOCK = 131072;          // DEFLATE block size (bytes of input)
const WINDOW = 32768;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

// DEFLATE length codes: [base length, extra bits] for symbols 257..285.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// DEFLATE distance codes: [base distance, extra bits] for symbols 0..29.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymbol(len) {
  // binary search over LEN_BASE
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo; // 0..28 -> symbol 257+lo
}
function distSymbol(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}

// Package-merge length-limited Huffman (derived from Moffat-Turpin).
// Packages are linked nodes: {w, sym} singleton or {w, a, b} pair.
function packageMergeLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  const m = syms.length;
  if (m === 0) return lengths;
  if (m === 1) { lengths[syms[0]] = 1; return lengths; }
  // singletons sorted by weight (stable by symbol)
  const singles = syms.map(s => ({ w: freq[s], sym: s })).sort((a, b) => a.w - b.w || a.sym - b.sym);
  let list = singles;
  for (let level = 1; level < maxBits; level++) {
    // package: pair consecutive items, drop last if odd
    const packaged = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packaged.push({ w: list[i].w + list[i + 1].w, a: list[i], b: list[i + 1] });
    }
    // merge packaged + singles, both sorted by weight
    const merged = [];
    let i = 0, j = 0;
    while (i < packaged.length && j < singles.length) {
      if (packaged[i].w <= singles[j].w) merged.push(packaged[i++]);
      else merged.push(singles[j++]);
    }
    while (i < packaged.length) merged.push(packaged[i++]);
    while (j < singles.length) merged.push(singles[j++]);
    list = merged;
  }
  // take the smallest 2m-2 packages of the final list; count symbol occurrences
  const take = Math.min(2 * m - 2, list.length);
  const count = (pkg) => {
    if (pkg.sym !== undefined) lengths[pkg.sym]++;
    else { count(pkg.a); count(pkg.b); }
  };
  for (let k = 0; k < take; k++) count(list[k]);
  return lengths;
}


// Canonical codes from lengths: returns {codes: Uint16Array, lengths}.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l !== 0) codes[i] = nextCode[l]++;
  }
  return codes;
}

// ---- Bit writer (LSB-first accumulator) ----
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  writeBits(value, count) {
    this.acc |= (value & ((count === 32 ? 0xffffffff : (1 << count) - 1))) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code, len) {
    // Huffman codes are emitted MSB-first: reverse the code bits.
    let rev = 0;
    for (let i = 0; i < len; i++) { rev = (rev << 1) | ((code >> i) & 1); }
    this.writeBits(rev, len);
  }
  align() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
  }
  toBytes() { return Uint8Array.from(this.bytes); }
}

function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Fixed Huffman tables.
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(32).fill(5);

// Cost tables from lengths: litCost[256], lenCost[3..258], distCost[1..32768].
function makeCosts(litLen, distLen) {
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLen[i];
  const lenCost = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const s = lenSymbol(len);
    lenCost[len] = litLen[257 + s] + LEN_EXT[s];
  }
  const distCost = new Float64Array(WINDOW + 1);
  for (let d = 1; d <= WINDOW; d++) {
    const s = distSymbol(d);
    distCost[d] = distLen[s] + DIST_EXT[s];
  }
  return { litCost, lenCost, distCost };
}

// Match finder for one block, with a per-position options cache shared by the
// DP passes over the block. Options per position: record-breaking matches
// (longest at each length, smallest distance) plus, when the longest match is
// >= 32, the length-code boundary lengths at the best distance for that length
// (zopfli-style sublen choices, sampled at the lengths where the cost changes).
// When the longest match is >= 64, only it is offered (the DP adds a literal).
class Matcher {
  constructor(d, start, end) {
    this.d = d; this.start = start; this.end = end;
    this.base = Math.max(0, start - WINDOW);
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(end - this.base).fill(-1);
    this.inserted = this.base;
    const n = end - start;
    this.optLen = new Int32Array(n * MAX_OPT);
    this.optDist = new Int32Array(n * MAX_OPT);
    this.optCount = new Uint8Array(n);
    this.computed = new Uint8Array(n);
    this.curLen = new Int32Array(MAX_OPT);
    this.curDist = new Int32Array(MAX_OPT);
    this.recLen = new Int32Array(64);
    this.recDist = new Int32Array(64);
  }
  hash(pos) {
    const d = this.d;
    return (Math.imul(Math.imul(Math.imul(d[pos], 257) + d[pos + 1], 257) + d[pos + 2], 2654435761) >>> (32 - HASH_BITS)) & HASH_MASK;
  }
  insertUpTo(pos) {
    const d = this.d, end = this.end;
    while (this.inserted < pos) {
      const p = this.inserted++;
      if (p + 2 >= end) continue;
      const h = this.hash(p);
      this.prev[p - this.base] = this.head[h];
      this.head[h] = p;
    }
  }
  // Compute (or fetch cached) options at absolute position pos.
  // Fills this.curLen/curDist (Int32Array(MAX_OPT)) and returns the count.
  options(pos) {
    const i = pos - this.start;
    if (this.computed[i]) {
      const c = this.optCount[i];
      for (let k = 0; k < c; k++) {
        this.curLen[k] = this.optLen[i * MAX_OPT + k];
        this.curDist[k] = this.optDist[i * MAX_OPT + k];
      }
      return c;
    }
    this.computed[i] = 1;
    const d = this.d, end = this.end;
    if (pos + 2 >= end) { this.optCount[i] = 0; return 0; }
    this.insertUpTo(pos);
    const h = this.hash(pos);
    let cand = this.head[h];
    if (cand < 0) { this.optCount[i] = 0; return 0; }
    const maxLen = Math.min(258, end - pos);
    const recLen = this.recLen, recDist = this.recDist;
    let best = 2, count = 0, chain = 0;
    const windowStart = Math.max(this.base, pos - WINDOW);
    while (cand >= windowStart && chain < MAX_CHAIN) {
      chain++;
      if (best < maxLen && d[cand + best] === d[pos + best]) {
        let l = 0;
        while (l < maxLen && d[pos + l] === d[cand + l]) l++;
        if (l > best) {
          best = l;
          recLen[count] = l;
          recDist[count] = pos - cand;
          count++;
          if (l >= maxLen) break;
        }
      }
      cand = this.prev[cand - this.base];
    }
    // Assemble the option list: records, then boundary lengths when useful.
    let nOpt = 0;
    for (let k = 0; k < count && nOpt < MAX_OPT; k++) {
      this.curLen[nOpt] = recLen[k];
      this.curDist[nOpt] = recDist[k];
      nOpt++;
    }
    if (best >= 32) {
      for (let bi = 0; bi < LEN_BASE.length && nOpt < MAX_OPT; bi++) {
        const b = LEN_BASE[bi];
        if (b >= best) break;
        if (b < 3) continue;
        for (let k = 0; k < count; k++) {
          if (recLen[k] >= b) {
            let dup = false;
            for (let j = 0; j < nOpt; j++) if (this.curLen[j] === b) { dup = true; break; }
            if (!dup) { this.curLen[nOpt] = b; this.curDist[nOpt] = recDist[k]; nOpt++; }
            break;
          }
        }
      }
    }
    for (let k = 0; k < nOpt; k++) {
      this.optLen[i * MAX_OPT + k] = this.curLen[k];
      this.optDist[i * MAX_OPT + k] = this.curDist[k];
    }
    this.optCount[i] = nOpt;
    return nOpt;
  }
}

// Optimal-parse DP over one block, reusing the matcher's cached options.
// litLen/distLen are the cost tables' lengths.
function optimalParse(d, start, end, litLen, distLen, scratch, matcher) {
  const n = end - start;
  const { litCost, lenCost, distCost } = makeCosts(litLen, distLen);
  const cost = scratch.cost;
  const prevLen = scratch.prevLen;
  const prevDist = scratch.prevDist;
  cost.fill(Infinity, 0, n + 1);
  cost[0] = 0;
  prevLen[0] = -1;
  const curLen = matcher.curLen, curDist = matcher.curDist;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const pos = start + i;
    const lc = ci + litCost[d[pos]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; prevLen[i + 1] = 0; prevDist[i + 1] = 0; }
    const cnt = matcher.options(pos);
    for (let k = 0; k < cnt; k++) {
      const len = curLen[k];
      const mc = ci + lenCost[len] + distCost[curDist[k]];
      const j = i + len;
      if (mc < cost[j]) { cost[j] = mc; prevLen[j] = len; prevDist[j] = curDist[k]; }
    }
  }
  return { costBits: cost[n], prevLen, prevDist };
}

// Walk the parse backwards, counting symbol frequencies.
function parseFrequencies(d, start, end, prevLen, prevDist) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(32);
  const n = end - start;
  let i = n;
  while (i > 0) {
    const len = prevLen[i];
    if (len === 0) {
      litFreq[d[start + i - 1]]++;
      i--;
    } else {
      const s = lenSymbol(len);
      litFreq[257 + s]++;
      distFreq[distSymbol(prevDist[i])]++;
      i -= len;
    }
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

const lenExtra = (sym) => (sym >= 257 && sym <= 285 ? LEN_EXT[sym - 257] : 0);
function fixedCost(litFreq, distFreq) {
  let bits = 3;
  for (let i = 0; i < 288; i++) if (litFreq[i]) bits += litFreq[i] * (FIXED_LIT_LEN[i] + lenExtra(i));
  for (let i = 0; i < 30; i++) if (distFreq[i]) bits += distFreq[i] * (5 + DIST_EXT[i]);
  return bits;
}
function dynamicCost(litFreq, distFreq, litLen, distLen) {
  let bits = 3 + dynamicHeaderBits(litLen, distLen).bits;
  for (let i = 0; i < 288; i++) if (litFreq[i]) bits += litFreq[i] * (litLen[i] + lenExtra(i));
  for (let i = 0; i < 30; i++) if (distFreq[i]) bits += distFreq[i] * (distLen[i] + DIST_EXT[i]);
  return bits;
}

// RLE-encode the code lengths for the dynamic header; returns the CL sequence
// as an array of symbols (0..18) and the lit/dist lengths trimmed.
function rleLengths(litLen, distLen) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = [];
  for (let i = 0; i < hlit; i++) all.push(litLen[i]);
  for (let i = 0; i < hdist; i++) all.push(distLen[i]);
  const seq = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); seq.push(18, take - 11); r -= take; }
      if (r >= 3) { seq.push(17, r - 3); r = 0; }
      while (r > 0) { seq.push(0); r--; }
    } else {
      seq.push(v);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); seq.push(16, take - 3); r -= take; }
      while (r > 0) { seq.push(v); r--; }
    }
    i += run;
  }
  return { seq, hlit, hdist };
}

// Bits of the dynamic header (excluding the 3 block-header bits) for given lengths.
function dynamicHeaderBits(litLen, distLen) {
  const { seq, hlit, hdist } = rleLengths(litLen, distLen);
  const clFreq = new Int32Array(19);
  for (let k = 0; k < seq.length; k += (seq[k] === 16 || seq[k] === 17 || seq[k] === 18) ? 2 : 1) clFreq[seq[k]]++;
  const clLen = packageMergeLengths(clFreq, 7);
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[order[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + 3 * hclen;
  for (let k = 0; k < seq.length;) {
    const s = seq[k];
    bits += clLen[s];
    k += (s === 16 || s === 17 || s === 18) ? 2 : 1;
  }
  return { bits, seq, hlit, hdist, clLen, hclen };
}

// Emit one block.
function emitBlock(bw, d, start, end, prevLen, prevDist, litLen, distLen, useFixed, isLast) {
  const litCodes = canonicalCodes(useFixed ? FIXED_LIT_LEN : litLen);
  const distCodes = canonicalCodes(useFixed ? FIXED_DIST_LEN : distLen);
  bw.writeBits(isLast ? 1 : 0, 1);
  if (useFixed) {
    bw.writeBits(1, 2); // BTYPE 01
  } else {
    bw.writeBits(2, 2); // BTYPE 10
    const { seq, hlit, hdist, clLen, hclen } = dynamicHeaderBits(litLen, distLen);
    const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    bw.writeBits(hlit - 257, 5);
    bw.writeBits(hdist - 1, 5);
    bw.writeBits(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) bw.writeBits(clLen[order[k]], 3);
    const clCodes = canonicalCodes(clLen);
    for (let k = 0; k < seq.length;) {
      const s = seq[k];
      bw.writeCode(clCodes[s], clLen[s]);
      if (s === 16) { bw.writeBits(seq[k + 1], 2); k += 2; }
      else if (s === 17) { bw.writeBits(seq[k + 1], 3); k += 2; }
      else if (s === 18) { bw.writeBits(seq[k + 1], 7); k += 2; }
      else k += 1;
    }
  }
  const n = end - start;
  // Walk the parse forwards: reconstruct the symbol sequence from prev arrays.
  const ops = []; // [isMatch, len|sym, dist]
  let i = n;
  while (i > 0) {
    const len = prevLen[i];
    if (len === 0) { ops.push([0, d[start + i - 1], 0]); i--; }
    else { ops.push([1, len, prevDist[i]]); i -= len; }
  }
  for (let k = ops.length - 1; k >= 0; k--) {
    const [isMatch, a, dist] = ops[k];
    if (!isMatch) {
      bw.writeCode(litCodes[a], (useFixed ? FIXED_LIT_LEN : litLen)[a]);
    } else {
      const ls = lenSymbol(a);
      bw.writeCode(litCodes[257 + ls], (useFixed ? FIXED_LIT_LEN : litLen)[257 + ls]);
      if (LEN_EXT[ls]) bw.writeBits(a - LEN_BASE[ls], LEN_EXT[ls]);
      const ds = distSymbol(dist);
      bw.writeCode(distCodes[ds], (useFixed ? FIXED_DIST_LEN : distLen)[ds]);
      if (DIST_EXT[ds]) bw.writeBits(dist - DIST_BASE[ds], DIST_EXT[ds]);
    }
  }
  bw.writeCode(litCodes[256], (useFixed ? FIXED_LIT_LEN : litLen)[256]);
}

function deflateOptimal(data) {
  // (BitWriter wrote 0x9c as the first byte already; fix: rebuild properly.)
  // Simpler: construct the zlib wrapper around the raw deflate bytes afterwards.
  const raw = new BitWriter();
  const scratch = {
    cost: new Float64Array(BLOCK + 1),
    prevLen: new Int32Array(BLOCK + 1),
    prevDist: new Int32Array(BLOCK + 1),
  };
  const nblocks = Math.max(1, Math.ceil(data.length / BLOCK));
  for (let b = 0; b < nblocks; b++) {
    const start = b * BLOCK;
    const end = Math.min(data.length, start + BLOCK);
    const isLast = b === nblocks - 1;
    // Pass 1: DP with fixed costs (builds the matcher's option cache).
    const matcher = new Matcher(data, start, end);
    let parse = optimalParse(data, start, end, FIXED_LIT_LEN, FIXED_DIST_LEN, scratch, matcher);
    let { litFreq, distFreq } = parseFrequencies(data, start, end, parse.prevLen, parse.prevDist);
    let litLen = packageMergeLengths(litFreq, 15);
    let distLen = packageMergeLengths(distFreq, 15);
    if (distFreq.reduce((a, v) => a + v, 0) === 0) { distLen = new Uint8Array(32); distLen[0] = 1; }
    // Ensure at least two lit symbols for a valid dynamic code.
    let litUsed = 0;
    for (let i = 0; i < 288; i++) if (litLen[i] > 0) litUsed++;
    if (litUsed < 2) { litLen[0] = 1; litLen[1] = 1; }
    const dynBits1 = dynamicCost(litFreq, distFreq, litLen, distLen);
    const fixBits1 = fixedCost(litFreq, distFreq);
    // Pass 2: DP with the dynamic lengths from pass 1.
    const scratch2 = {
      cost: new Float64Array(BLOCK + 1),
      prevLen: new Int32Array(BLOCK + 1),
      prevDist: new Int32Array(BLOCK + 1),
    };
    const parse2 = optimalParse(data, start, end, litLen, distLen, scratch2, matcher);
    const f2 = parseFrequencies(data, start, end, parse2.prevLen, parse2.prevDist);
    const litLen2 = packageMergeLengths(f2.litFreq, 15);
    let distLen2 = packageMergeLengths(f2.distFreq, 15);
    if (f2.distFreq.reduce((a, v) => a + v, 0) === 0) { distLen2 = new Uint8Array(32); distLen2[0] = 1; }
    let litUsed2 = 0;
    for (let i = 0; i < 288; i++) if (litLen2[i] > 0) litUsed2++;
    if (litUsed2 < 2) { litLen2[0] = 1; litLen2[1] = 1; }
    const dynBits2 = dynamicCost(f2.litFreq, f2.distFreq, litLen2, distLen2);
    const fixBits2 = fixedCost(f2.litFreq, f2.distFreq);
    // Pass 3: DP with the dynamic lengths from pass 2.
    const scratch3 = {
      cost: new Float64Array(BLOCK + 1),
      prevLen: new Int32Array(BLOCK + 1),
      prevDist: new Int32Array(BLOCK + 1),
    };
    const parse3 = optimalParse(data, start, end, litLen2, distLen2, scratch3, matcher);
    const f3 = parseFrequencies(data, start, end, parse3.prevLen, parse3.prevDist);
    const litLen3 = packageMergeLengths(f3.litFreq, 15);
    let distLen3 = packageMergeLengths(f3.distFreq, 15);
    if (f3.distFreq.reduce((a, v) => a + v, 0) === 0) { distLen3 = new Uint8Array(32); distLen3[0] = 1; }
    let litUsed3 = 0;
    for (let i = 0; i < 288; i++) if (litLen3[i] > 0) litUsed3++;
    if (litUsed3 < 2) { litLen3[0] = 1; litLen3[1] = 1; }
    const dynBits3 = dynamicCost(f3.litFreq, f3.distFreq, litLen3, distLen3);
    const fixBits3 = fixedCost(f3.litFreq, f3.distFreq);
    // Pick the best of the six (parse, header) combos.
    const cands = [
      { bits: dynBits1, fixed: false, parse, litLen, distLen, freq: { litFreq, distFreq } },
      { bits: fixBits1, fixed: true, parse, litLen, distLen, freq: { litFreq, distFreq } },
      { bits: dynBits2, fixed: false, parse: parse2, litLen: litLen2, distLen: distLen2, freq: f2 },
      { bits: fixBits2, fixed: true, parse: parse2, litLen: litLen2, distLen: distLen2, freq: f2 },
      { bits: dynBits3, fixed: false, parse: parse3, litLen: litLen3, distLen: distLen3, freq: f3 },
      { bits: fixBits3, fixed: true, parse: parse3, litLen: litLen3, distLen: distLen3, freq: f3 },
    ];
    cands.sort((a, b) => a.bits - b.bits);
    const best = cands[0];
    emitBlock(raw, data, start, end, best.parse.prevLen, best.parse.prevDist,
      best.litLen, best.distLen, best.fixed, isLast);
  }
  raw.align();
  const deflated = raw.toBytes();
  const out = new Uint8Array(2 + deflated.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(deflated, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// ---- PNG decoder (bit depth 8, non-interlaced; colour types 0/2/3/4/6) ----
function decodePng(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) throw new Error('not a PNG');
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  let plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG');
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!ch) throw new Error('unsupported colour type ' + colorType);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * ch;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  let p = 0;
  // tRNS key for grey / RGB inputs (16-bit values, high byte used).
  const keyGrey = (colorType === 0 && trns) ? trns[1] : -1;
  const keyRgb = (colorType === 2 && trns) ? [trns[1], trns[3], trns[5]] : null;
  for (let y = 0; y < height; y++) {
    const f = raw[p++];
    const row = raw.subarray(p, p + stride); p += stride;
    const out = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? out[i - ch] : 0;
      const b = prev[i];
      const c = i >= ch ? prev[i - ch] : 0;
      let v = row[i];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) v = (v + paeth(a, b, c)) & 0xff;
      out[i] = v;
    }
    prev.set(out);
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colorType === 6) {
        rgba[o] = out[x * 4]; rgba[o + 1] = out[x * 4 + 1];
        rgba[o + 2] = out[x * 4 + 2]; rgba[o + 3] = out[x * 4 + 3];
      } else if (colorType === 2) {
        rgba[o] = out[x * 3]; rgba[o + 1] = out[x * 3 + 1]; rgba[o + 2] = out[x * 3 + 2];
        rgba[o + 3] = (keyRgb && out[x * 3] === keyRgb[0] && out[x * 3 + 1] === keyRgb[1] && out[x * 3 + 2] === keyRgb[2]) ? 0 : 255;
      } else if (colorType === 0) {
        const g = out[x];
        rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g;
        rgba[o + 3] = (g === keyGrey) ? 0 : 255;
      } else if (colorType === 4) {
        const g = out[x * 2];
        rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = out[x * 2 + 1];
      } else { // colour type 3 (palette)
        const idx = out[x];
        rgba[o] = plte[idx * 3]; rgba[o + 1] = plte[idx * 3 + 1]; rgba[o + 2] = plte[idx * 3 + 2];
        rgba[o + 3] = (trns && idx < trns.length) ? trns[idx] : 255;
      }
    }
  }
  return { rgba, width, height };
}

// ---- main: read /input (or MAKEFUN_INPUT_DIR), write /output (or MAKEFUN_OUTPUT_DIR) ----
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(rgba, width, height));
}
