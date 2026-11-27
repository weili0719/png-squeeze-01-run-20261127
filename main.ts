// png-squeeze round 3 — lossless PNG re-encoder.
// Node 22, pure built-ins, no network, fully deterministic.
// Reads 1280x720 RGBA screenshots from <input>/<id>/image.png and writes
// the smallest lossless PNG it can to <output>/<id>/image.png.
// Env overrides: MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

// ---------------------------------------------------------------- CRC32
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer | Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(data: Uint8Array): number {
  let a = 1, b = 0;
  const n = data.length;
  let i = 0;
  while (i < n) {
    const end = Math.min(i + 5552, n);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return (((b % 65521) << 16) | (a % 65521)) >>> 0;
}

// ---------------------------------------------------------------- PNG decode
// Decodes an 8-bit, non-interlaced PNG (colour types 0, 2, 3, 4, 6) to RGBA.
interface DecodedImage { width: number; height: number; rgba: Buffer; }

function paethPredictor(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

function decodePng(file: Buffer): DecodedImage {
  if (file.length < 8 || file[0] !== 137 || file[1] !== 80) throw new Error('not a PNG');
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colourType = 0, interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatParts: Buffer[] = [];
  while (pos + 12 <= file.length) {
    const len = file.readUInt32BE(pos);
    const type = file.toString('ascii', pos + 4, pos + 8);
    const data = file.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colourType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') { palette = Buffer.from(data); }
    else if (type === 'tRNS') { trns = Buffer.from(data); }
    else if (type === 'IDAT') { idatParts.push(Buffer.from(data)); }
    else if (type === 'IEND') { break; }
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('only bit depth 8 supported');
  if (interlace !== 0) throw new Error('interlaced PNG not supported');
  const channels = colourType === 6 ? 4 : colourType === 2 ? 3 : colourType === 4 ? 2 : 1;
  const stride = width * channels;
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  const rgba = Buffer.alloc(width * height * 4);
  const prevRow = new Uint8Array(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const row = raw.subarray(p, p + stride); p += stride;
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? cur[x - channels] : 0;
      const up = prevRow[x];
      const upLeft = x >= channels ? prevRow[x - channels] : 0;
      let v = row[x];
      if (filter === 1) v = (v + left) & 255;
      else if (filter === 2) v = (v + up) & 255;
      else if (filter === 3) v = (v + ((left + up) >> 1)) & 255;
      else if (filter === 4) v = (v + paethPredictor(left, up, upLeft)) & 255;
      cur[x] = v;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colourType === 6) {
        rgba[o] = cur[x * 4]; rgba[o + 1] = cur[x * 4 + 1];
        rgba[o + 2] = cur[x * 4 + 2]; rgba[o + 3] = cur[x * 4 + 3];
      } else if (colourType === 2) {
        rgba[o] = cur[x * 3]; rgba[o + 1] = cur[x * 3 + 1];
        rgba[o + 2] = cur[x * 3 + 2]; rgba[o + 3] = 255;
      } else if (colourType === 0) {
        const g = cur[x];
        rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g;
        if (trns && trns.length >= 2) {
          const key = (trns[0] << 8) | trns[1];
          rgba[o + 3] = g === key ? 0 : 255;
        } else rgba[o + 3] = 255;
      } else if (colourType === 4) {
        const g = cur[x * 2];
        rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = cur[x * 2 + 1];
      } else if (colourType === 3) {
        const idx = cur[x];
        if (palette) {
          rgba[o] = palette[idx * 3]; rgba[o + 1] = palette[idx * 3 + 1]; rgba[o + 2] = palette[idx * 3 + 2];
        }
        rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prevRow.set(cur);
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- Analysis
// One scan of the RGBA pixels gathers everything the form choice needs:
// distinct-colour histogram (only kept while it stays small), whether the
// image is grey, whether any alpha varies, and whether a single RGB colour
// key could stand in for transparency (all sub-opaque pixels share one RGB
// and no opaque pixel uses it, and every sub-opaque pixel is fully clear).
interface ScanResult {
  histogram: Map<number, number> | null; // null when more than 256 colours
  firstSeen: Map<number, number>;
  isGrey: boolean;
  isOpaque: boolean;
  keyRgb: number; // -1 when no tRNS colour key is possible
  hasAlpha: boolean;
}

function scanPixels(rgba: Buffer): ScanResult {
  const n = rgba.length / 4;
  const histogram = new Map<number, number>();
  const firstSeen = new Map<number, number>();
  let over = false;
  let isGrey = true;
  let isOpaque = true;
  let keyRgb = -1;
  let keySet = false;
  let keyBroken = false;
  const opaqueRgbs = new Set<number>();
  const clearRgbs = new Set<number>();
  for (let p = 0; p < n; p++) {
    const r = rgba[p * 4], g = rgba[p * 4 + 1], b = rgba[p * 4 + 2], a = rgba[p * 4 + 3];
    if (r !== g || g !== b) isGrey = false;
    if (a !== 255) isOpaque = false;
    const rgb = (r << 16) | (g << 8) | b;
    if (a === 255) opaqueRgbs.add(rgb);
    else if (a === 0) clearRgbs.add(rgb);
    else keyBroken = true; // a partial alpha can never be a colour key
    if (!over) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const prev = histogram.get(key);
      if (prev === undefined) {
        if (histogram.size >= 256) { over = true; }
        else { histogram.set(key, 1); firstSeen.set(key, p); }
      } else histogram.set(key, prev + 1);
    }
  }
  if (!keyBroken && clearRgbs.size === 1 && opaqueRgbs.size > 0) {
    const only = [...clearRgbs][0];
    if (!opaqueRgbs.has(only)) { keyRgb = only; keySet = true; }
  }
  void keySet;
  return { histogram: over ? null : histogram, firstSeen, isGrey, isOpaque, keyRgb, hasAlpha: !isOpaque };
}

// ---------------------------------------------------------------- Forms
// A form is one way to store the pixels before filtering: which colour type
// and how many bytes each pixel takes in the plane.
type FormKind = 'palette' | 'grey' | 'greyalpha' | 'rgb' | 'rgba' | 'rgbkey';
interface Form {
  kind: FormKind;
  colourType: number;
  bytesPerPixel: number;
  palette?: Buffer; // RGB triples, palette kind only
  trns?: Buffer;    // alpha per palette entry, or 6-byte RGB key
}

function buildForms(img: DecodedImage, scan: ScanResult): Form[] {
  const forms: Form[] = [];
  const { rgba } = img;
  if (scan.histogram) {
    // Palette, most-common first; ties keep first-seen order (stable).
    const entries = [...scan.histogram.entries()].sort((x, y) => {
      if (y[1] !== x[1]) return y[1] - x[1];
      return (scan.firstSeen.get(x[0]) ?? 0) - (scan.firstSeen.get(y[0]) ?? 0);
    });
    const palette = Buffer.alloc(entries.length * 3);
    const trns = Buffer.alloc(entries.length);
    const indexOf = new Map<number, number>();
    let needTrns = false;
    entries.forEach(([key,], i) => {
      indexOf.set(key, i);
      palette[i * 3] = (key >>> 24) & 255;
      palette[i * 3 + 1] = (key >>> 16) & 255;
      palette[i * 3 + 2] = (key >>> 8) & 255;
      const a = key & 255;
      trns[i] = a;
      if (a !== 255) needTrns = true;
    });
    let lastOpaque = entries.length;
    while (lastOpaque > 0 && trns[lastOpaque - 1] === 255) lastOpaque--;
    forms.push({
      kind: 'palette', colourType: 3, bytesPerPixel: 1, palette,
      trns: needTrns ? trns.subarray(0, lastOpaque) : undefined,
      // stash the index map on the form for plane building
      // (kept in a side table below instead of on the object)
    } as Form);
    // keep the map reachable: rebuild it in buildPlane from the palette
    (forms[forms.length - 1] as unknown as { indexOf: Map<number, number> }).indexOf = indexOf;
  }
  if (scan.isGrey) {
    forms.push({ kind: 'grey', colourType: 0, bytesPerPixel: 1 });
    if (scan.hasAlpha) forms.push({ kind: 'greyalpha', colourType: 4, bytesPerPixel: 2 });
  }
  if (scan.isOpaque) {
    forms.push({ kind: 'rgb', colourType: 2, bytesPerPixel: 3 });
  } else {
    forms.push({ kind: 'rgba', colourType: 6, bytesPerPixel: 4 });
    if (scan.keyRgb >= 0) {
      const trns = Buffer.alloc(6);
      trns.writeUInt16BE((scan.keyRgb >> 16) & 255, 0);
      trns.writeUInt16BE((scan.keyRgb >> 8) & 255, 2);
      trns.writeUInt16BE(scan.keyRgb & 255, 4);
      forms.push({ kind: 'rgbkey', colourType: 2, bytesPerPixel: 3, trns });
    }
  }
  return forms;
}

// Expand the RGBA pixels into one form's unfiltered plane.
function buildPlane(img: DecodedImage, form: Form): Uint8Array {
  const { width, height, rgba } = img;
  const n = width * height;
  const plane = new Uint8Array(n * form.bytesPerPixel);
  if (form.kind === 'palette') {
    const indexOf = (form as unknown as { indexOf: Map<number, number> }).indexOf;
    for (let p = 0; p < n; p++) {
      const key = ((rgba[p * 4] << 24) | (rgba[p * 4 + 1] << 16) | (rgba[p * 4 + 2] << 8) | rgba[p * 4 + 3]) >>> 0;
      plane[p] = indexOf.get(key) ?? 0;
    }
  } else if (form.kind === 'grey') {
    for (let p = 0; p < n; p++) plane[p] = rgba[p * 4];
  } else if (form.kind === 'greyalpha') {
    for (let p = 0; p < n; p++) { plane[p * 2] = rgba[p * 4]; plane[p * 2 + 1] = rgba[p * 4 + 3]; }
  } else if (form.kind === 'rgb' || form.kind === 'rgbkey') {
    for (let p = 0; p < n; p++) {
      plane[p * 3] = rgba[p * 4]; plane[p * 3 + 1] = rgba[p * 4 + 1]; plane[p * 3 + 2] = rgba[p * 4 + 2];
    }
  } else { // rgba
    plane.set(rgba);
  }
  return plane;
}

// ---------------------------------------------------------------- Filtering
// One pass over the plane computes all five filter variants per row and
// keeps seven candidates: each fixed filter 0-4, a per-row adaptive pick
// by smallest sum of |signed filtered byte|, and a per-row adaptive pick
// by fewest distinct adjacent byte pairs.
interface FilteredSet {
  fixed: Buffer[];
  adaptive: Buffer;
  pairs: Buffer;
}

function filterPlane(plane: Uint8Array, width: number, height: number, bpp: number): FilteredSet {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const fixed: Buffer[] = [];
  for (let f = 0; f < 5; f++) fixed.push(Buffer.alloc(rowLen * height));
  const adaptive = Buffer.alloc(rowLen * height);
  const pairs = Buffer.alloc(rowLen * height);
  const variants: Uint8Array[] = [];
  for (let f = 0; f < 5; f++) variants.push(new Uint8Array(stride));
  const prev = new Uint8Array(stride);
  // Generation-stamped set for counting distinct adjacent byte pairs.
  const seen = new Uint32Array(65536);
  let gen = 0;
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    const cur = plane.subarray(rowStart, rowStart + stride);
    const v0 = variants[0], v1 = variants[1], v2 = variants[2], v3 = variants[3], v4 = variants[4];
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0;
    let p0 = 0, p1 = 0, p2 = 0, p3 = 0, p4 = 0;
    const g0 = ++gen, g1 = ++gen, g2 = ++gen, g3 = ++gen, g4 = ++gen;
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0;
    for (let x = 0; x < stride; x++) {
      const c = cur[x];
      const left = x >= bpp ? cur[x - bpp] : 0;
      const up = prev[x];
      const upLeft = x >= bpp ? prev[x - bpp] : 0;
      const a0 = c;
      const a1 = (c - left) & 255;
      const a2 = (c - up) & 255;
      const a3 = (c - ((left + up) >> 1)) & 255;
      const a4 = (c - paethPredictor(left, up, upLeft)) & 255;
      v0[x] = a0; v1[x] = a1; v2[x] = a2; v3[x] = a3; v4[x] = a4;
      s0 += a0 >= 128 ? 256 - a0 : a0;
      s1 += a1 >= 128 ? 256 - a1 : a1;
      s2 += a2 >= 128 ? 256 - a2 : a2;
      s3 += a3 >= 128 ? 256 - a3 : a3;
      s4 += a4 >= 128 ? 256 - a4 : a4;
      if (x > 0) {
        let pair = (b0 << 8) | a0;
        if (seen[pair] !== g0) { seen[pair] = g0; p0++; }
        pair = (b1 << 8) | a1;
        if (seen[pair] !== g1) { seen[pair] = g1; p1++; }
        pair = (b2 << 8) | a2;
        if (seen[pair] !== g2) { seen[pair] = g2; p2++; }
        pair = (b3 << 8) | a3;
        if (seen[pair] !== g3) { seen[pair] = g3; p3++; }
        pair = (b4 << 8) | a4;
        if (seen[pair] !== g4) { seen[pair] = g4; p4++; }
      }
      b0 = a0; b1 = a1; b2 = a2; b3 = a3; b4 = a4;
    }
    let best = 0, bestSum = s0;
    if (s1 < bestSum) { best = 1; bestSum = s1; }
    if (s2 < bestSum) { best = 2; bestSum = s2; }
    if (s3 < bestSum) { best = 3; bestSum = s3; }
    if (s4 < bestSum) { best = 4; bestSum = s4; }
    let bestP = 0, bestPairs = p0;
    if (p1 < bestPairs) { bestP = 1; bestPairs = p1; }
    if (p2 < bestPairs) { bestP = 2; bestPairs = p2; }
    if (p3 < bestPairs) { bestP = 3; bestPairs = p3; }
    if (p4 < bestPairs) { bestP = 4; bestPairs = p4; }
    const out = y * rowLen;
    for (let f = 0; f < 5; f++) { fixed[f][out] = f; fixed[f].set(variants[f], out + 1); }
    adaptive[out] = best; adaptive.set(variants[best], out + 1);
    pairs[out] = bestP; pairs.set(variants[bestP], out + 1);
    prev.set(cur);
  }
  return { fixed, adaptive, pairs };
}

// ---------------------------------------------------------------- DEFLATE tables
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Length symbol for every match length 3..258.
const LEN_SYM: Uint8Array = (() => {
  const t = new Uint8Array(259);
  for (let s = 0; s < 29; s++) {
    const max = LEN_BASE[s] + ((1 << LEN_EXTRA[s]) - 1);
    for (let l = LEN_BASE[s]; l <= max && l <= 258; l++) t[l] = s;
  }
  return t;
})();
// Distance symbol for every distance 1..32768.
const DIST_SYM: Uint8Array = (() => {
  const t = new Uint8Array(32769);
  for (let s = 0; s < 30; s++) {
    const max = DIST_BASE[s] + ((1 << DIST_EXTRA[s]) - 1);
    for (let d = DIST_BASE[s]; d <= max && d <= 32768; d++) t[d] = s;
  }
  return t;
})();
// Fixed Huffman lengths.
const FIXED_LIT_LEN: Uint8Array = (() => {
  const t = new Uint8Array(288);
  for (let i = 0; i < 144; i++) t[i] = 8;
  for (let i = 144; i < 256; i++) t[i] = 9;
  for (let i = 256; i < 280; i++) t[i] = 7;
  for (let i = 280; i < 288; i++) t[i] = 8;
  return t;
})();

// ---------------------------------------------------------------- Length-limited Huffman (package-merge)
// Returns a length per symbol (0 = unused), every used length in [1, maxBits].
function limitedLengths(freqs: Int32Array | number[], maxBits: number): Uint8Array {
  const n = freqs.length;
  const out = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return out;
  if (syms.length === 1) { out[syms[0]] = 1; return out; }
  interface Pkg { w: number; members: number[]; }
  const singles: Pkg[] = syms.map((s) => ({ w: freqs[s], members: [s] }));
  singles.sort((a, b) => a.w - b.w || a.members[0] - b.members[0]);
  let cur: Pkg[] = singles.map((p) => ({ w: p.w, members: p.members }));
  for (let level = 1; level < maxBits; level++) {
    const pkgs: Pkg[] = [];
    for (let i = 0; i + 1 < cur.length; i += 2) {
      pkgs.push({ w: cur[i].w + cur[i + 1].w, members: cur[i].members.concat(cur[i + 1].members) });
    }
    if (cur.length % 2 === 1) pkgs.push(cur[cur.length - 1]);
    // Merge pkgs with the singletons, both sorted by weight.
    const merged: Pkg[] = [];
    let a = 0, b = 0;
    while (a < pkgs.length && b < singles.length) {
      if (pkgs[a].w <= singles[b].w) merged.push(pkgs[a++]);
      else merged.push(singles[b++]);
    }
    while (a < pkgs.length) merged.push(pkgs[a++]);
    while (b < singles.length) merged.push(singles[b++]);
    cur = merged;
  }
  // The length of a symbol is how many of the smallest 2m-2 packages hold it.
  const take = cur.slice(0, 2 * syms.length - 2);
  for (const pkg of take) for (const s of pkg.members) out[s]++;
  // Safety net: any used symbol that ended up length 0 gets length maxBits
  // (keeps the code valid; the caller verifies Kraft on its own data).
  for (const s of syms) if (out[s] === 0) out[s] = maxBits;
  return out;
}

// Canonical Huffman codes from lengths (MSB-first code values, as DEFLATE wants).
function buildCodes(lengths: Uint8Array): Int32Array {
  let maxBits = 0;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > maxBits) maxBits = lengths[i];
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i];
    if (len > 0) codes[i] = nextCode[len]++;
  }
  return codes;
}

// ---------------------------------------------------------------- Bit writer (LSB-first, DEFLATE order)
class BitWriter {
  buf: Buffer;
  pos = 0;
  bitBuf = 0;
  bitCount = 0;
  constructor(capacity: number) { this.buf = Buffer.allocUnsafe(Math.max(1024, capacity)); }
  ensure(extra: number): void {
    if (this.pos + extra > this.buf.length) {
      const nb = Buffer.allocUnsafe(Math.max(this.buf.length * 2, this.pos + extra));
      this.buf.copy(nb, 0, 0, this.pos);
      this.buf = nb;
    }
  }
  write(bits: number, count: number): void {
    this.bitBuf += bits * (2 ** this.bitCount);
    this.bitCount += count;
    while (this.bitCount >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf % 256;
      this.bitBuf = Math.floor(this.bitBuf / 256);
      this.bitCount -= 8;
    }
  }
  // Write a Huffman code: the code value is stored MSB-first, emit LSB-first.
  writeCode(code: number, len: number): void {
    let rev = 0;
    for (let i = 0; i < len; i++) { rev = (rev << 1) | ((code >> i) & 1); }
    this.write(rev, len);
  }
  finish(): Buffer {
    if (this.bitCount > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf % 256;
      this.bitBuf = 0; this.bitCount = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}

// ---------------------------------------------------------------- LZ77 matcher
// Hash chains over the whole filtered stream. Per position two candidates
// are kept: the longest match found, and the first (smallest-distance)
// match of length >= 3 found, which is often far cheaper to encode.
interface MatchTables {
  lenLong: Uint16Array; distLong: Uint16Array;
  lenNear: Uint16Array; distNear: Uint16Array;
}

function findMatches(data: Uint8Array, chainDepth: number, goodLen: number, stallLimit: number): MatchTables {
  const n = data.length;
  // 20-bit multiplicative hash: buckets hold (almost) only true 3-byte
  // matches, so chain walks stay short even on noisy data.
  const head = new Int32Array(1 << 20).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const lenLong = new Uint16Array(n);
  const distLong = new Uint16Array(n);
  const lenNear = new Uint16Array(n);
  const distNear = new Uint16Array(n);
  for (let i = 0; i + 3 <= n; i++) {
    const h = (Math.imul(((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]), 2654435761) >>> 12) & 1048575;
    let cand = head[h];
    let bestLen = 0, bestDist = 0, nearLen = 0, nearDist = 0;
    let depth = 0;
    let stall = 0;
    while (cand !== -1 && depth < chainDepth) {
      depth++;
      const dist = i - cand;
      if (dist > 32768) break;
      if (bestLen < 258 && data[cand + bestLen] !== data[i + bestLen]) {
        if (++stall >= stallLimit) break;
        cand = prev[cand]; continue;
      }
      const maxLen = Math.min(258, n - i);
      let len = 0;
      while (len < maxLen && data[cand + len] === data[i + len]) len++;
      if (len >= 3) {
        if (nearLen === 0) { nearLen = len; nearDist = dist; }
        if (len > bestLen) {
          bestLen = len; bestDist = dist; stall = 0;
          if (len >= goodLen) break;
        } else if (++stall >= stallLimit) break;
      } else if (++stall >= stallLimit) break;
      cand = prev[cand];
    }
    lenLong[i] = bestLen; distLong[i] = bestDist;
    lenNear[i] = nearLen; distNear[i] = nearDist;
    prev[i] = head[h]; head[h] = i;
  }
  return { lenLong, distLong, lenNear, distNear };
}

// ---------------------------------------------------------------- Optimal-parse DEFLATE
const BLOCK_BYTES = 131072;
const INF32 = 1 << 30;

interface ParseCosts {
  litCost: Int32Array; // per literal/length symbol 0..287 (lengths only, no extra bits)
  lenCost: Int32Array; // per length symbol 0..28 (length bits + extra bits)
  distCost: Int32Array; // per distance symbol 0..29 (distance bits + extra bits)
}

function fixedCosts(): ParseCosts {
  const litCost = new Int32Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = FIXED_LIT_LEN[i];
  const lenCost = new Int32Array(29);
  for (let s = 0; s < 29; s++) lenCost[s] = FIXED_LIT_LEN[257 + s] + LEN_EXTRA[s];
  const distCost = new Int32Array(30);
  for (let d = 0; d < 30; d++) distCost[d] = 5 + DIST_EXTRA[d];
  return { litCost, lenCost, distCost };
}

function costsFromLengths(litLens: Uint8Array, distLens: Uint8Array): ParseCosts {
  const litCost = new Int32Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = litLens[i] > 0 ? litLens[i] : 12;
  const lenCost = new Int32Array(29);
  for (let s = 0; s < 29; s++) lenCost[s] = (litLens[257 + s] > 0 ? litLens[257 + s] : 12) + LEN_EXTRA[s];
  const distCost = new Int32Array(30);
  for (let d = 0; d < 30; d++) distCost[d] = (distLens[d] > 0 ? distLens[d] : 12) + DIST_EXTRA[d];
  return { litCost, lenCost, distCost };
}

// Shortest path over one block. choice[i] says how position i is reached:
// 1 = literal, otherwise len | (dist << 10).
function shortestPath(
  data: Uint8Array, bs: number, be: number, m: MatchTables,
  costs: ParseCosts, dp: Int32Array, choice: Int32Array,
): void {
  const blen = be - bs;
  dp[0] = 0;
  for (let i = 1; i <= blen; i++) dp[i] = INF32;
  const { litCost, lenCost, distCost } = costs;
  for (let i = 0; i < blen; i++) {
    const base = dp[i];
    if (base === INF32) continue;
    const pos = bs + i;
    const lit = base + litCost[data[pos]];
    if (lit < dp[i + 1]) { dp[i + 1] = lit; choice[i + 1] = 1; }
    const la = m.lenLong[pos];
    if (la >= 3) {
      const da = m.distLong[pos];
      const dc = distCost[DIST_SYM[da]];
      const maxLen = Math.min(la, blen - i);
      for (let s = 0; s < 29; s++) {
        if (LEN_BASE[s] > maxLen) break;
        const top = LEN_BASE[s] + ((1 << LEN_EXTRA[s]) - 1);
        const L = top < maxLen ? top : maxLen;
        const c = base + lenCost[s] + dc;
        if (c < dp[i + L]) { dp[i + L] = c; choice[i + L] = L | (da << 10); }
      }
    }
    const lb = m.lenNear[pos];
    const db = m.distNear[pos];
    if (lb >= 3 && db !== m.distLong[pos]) {
      const maxLen = Math.min(lb, blen - i);
      const s = LEN_SYM[maxLen];
      const c = base + lenCost[s] + distCost[DIST_SYM[db]];
      if (c < dp[i + maxLen]) { dp[i + maxLen] = c; choice[i + maxLen] = maxLen | (db << 10); }
    }
  }
}

// Walk the choices backwards; count symbol frequencies and, when asked,
// record the token stream (literal = byte, match = (1<<26) | len | dist<<10).
// Tokens come out in reverse order.
function backtrack(
  data: Uint8Array, bs: number, be: number, choice: Int32Array,
  freqLit: Int32Array, freqDist: Int32Array, tokens: Int32Array | null,
): number {
  freqLit.fill(0); freqDist.fill(0);
  let i = be - bs;
  let t = 0;
  while (i > 0) {
    const c = choice[i];
    if (c === 1) {
      const byte = data[bs + i - 1];
      freqLit[byte]++;
      if (tokens) tokens[t++] = byte;
      i--;
    } else {
      const len = c & 1023, dist = c >>> 10;
      freqLit[257 + LEN_SYM[len]]++;
      freqDist[DIST_SYM[dist]]++;
      if (tokens) tokens[t++] = (1 << 26) | len | (dist << 10);
      i -= len;
    }
  }
  freqLit[256]++; // end-of-block symbol
  return t;
}

// RLE-encode a literal/length + distance length sequence (DEFLATE 16/17/18).
interface RleItem { sym: number; extra: number; }
function rleLengths(lens: Uint8Array): RleItem[] {
  const items: RleItem[] = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    if (v === 0) {
      let run = 0;
      while (i + run < lens.length && lens[i + run] === 0 && run < 138) run++;
      while (run >= 11) {
        const take = Math.min(run, 138);
        items.push({ sym: 18, extra: take - 11 });
        i += take; run -= take;
      }
      if (run >= 3) { items.push({ sym: 17, extra: run - 3 }); i += run; }
      else { for (let k = 0; k < run; k++) items.push({ sym: 0, extra: 0 }); i += run; }
    } else {
      items.push({ sym: v, extra: 0 });
      i++;
      let run = 0;
      while (i + run < lens.length && lens[i + run] === v && run < 6) run++;
      while (run >= 3) {
        const take = Math.min(run, 6);
        items.push({ sym: 16, extra: take - 3 });
        i += take; run -= take;
      }
    }
  }
  return items;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Emit one block, dynamic or fixed, whichever is cheaper.
function emitBlock(
  w: BitWriter, data: Uint8Array, bs: number, be: number, choice: Int32Array, isLast: boolean,
): void {
  const freqLit = new Int32Array(288);
  const freqDist = new Int32Array(30);
  const tokenCount = be - bs;
  const tokens = new Int32Array(tokenCount);
  const t = backtrack(data, bs, be, choice, freqLit, freqDist, tokens);
  // Dynamic header: build lengths from the frequencies.
  const litLens = limitedLengths(freqLit, 15);
  // A distance code needs at least two symbols to be safe; add a dummy.
  let distUsed = 0;
  for (let d = 0; d < 30; d++) if (freqDist[d] > 0) distUsed++;
  const freqDistAdj = freqDist;
  if (distUsed === 0) { freqDistAdj[0] = 1; distUsed = 1; }
  if (distUsed === 1) {
    for (let d = 0; d < 30; d++) if (freqDistAdj[d] === 0) { freqDistAdj[d] = 1; break; }
  }
  const distLens = limitedLengths(freqDistAdj, 15);
  let hlit = 257;
  for (let i = 288; i > 257; i--) if (litLens[i - 1] > 0) { hlit = i; break; }
  let hdist = 1;
  for (let i = 30; i > 1; i--) if (distLens[i - 1] > 0) { hdist = i; break; }
  const allLens = new Uint8Array(hlit + hdist);
  allLens.set(litLens.subarray(0, hlit), 0);
  allLens.set(distLens.subarray(0, hdist), hlit);
  const items = rleLengths(allLens);
  const clFreq = new Int32Array(19);
  for (const it of items) clFreq[it.sym]++;
  // The code-length code also needs at least two symbols.
  let clUsed = 0;
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0) clUsed++;
  if (clUsed === 1) {
    for (let s = 0; s < 19; s++) if (clFreq[s] === 0) { clFreq[s] = 1; break; }
  }
  const clLens = limitedLengths(clFreq, 7);
  let hclen = 4;
  for (let i = 19; i > 4; i--) if (clLens[CL_ORDER[i - 1]] > 0) { hclen = i; break; }
  // Cost the two options.
  let dynDataBits = 0;
  for (let i = 0; i < 288; i++) dynDataBits += freqLit[i] * litLens[i];
  for (let d = 0; d < 30; d++) dynDataBits += freqDist[d] * distLens[d];
  let headerBits = 14 + 3 * hclen;
  for (const it of items) {
    headerBits += clLens[it.sym] + (it.sym === 16 ? 2 : it.sym === 17 ? 3 : it.sym === 18 ? 7 : 0);
  }
  let fixedDataBits = 0;
  for (let i = 0; i < 288; i++) fixedDataBits += freqLit[i] * FIXED_LIT_LEN[i];
  for (let d = 0; d < 30; d++) fixedDataBits += freqDist[d] * 5;
  if (headerBits + dynDataBits < 3 + fixedDataBits) {
    // Dynamic block.
    const litCodes = buildCodes(litLens);
    const distCodes = buildCodes(distLens);
    const clCodes = buildCodes(clLens);
    w.write(isLast ? 1 : 0, 1);
    w.write(2, 2);
    w.write(hlit - 257, 5);
    w.write(hdist - 1, 5);
    w.write(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) w.write(clLens[CL_ORDER[k]], 3);
    for (const it of items) {
      w.writeCode(clCodes[it.sym], clLens[it.sym]);
      if (it.sym === 16) w.write(it.extra, 2);
      else if (it.sym === 17) w.write(it.extra, 3);
      else if (it.sym === 18) w.write(it.extra, 7);
    }
    for (let k = t - 1; k >= 0; k--) {
      const tok = tokens[k];
      if (tok < (1 << 26)) {
        w.writeCode(litCodes[tok], litLens[tok]);
      } else {
        const len = tok & 1023, dist = (tok >>> 10) - 65536;
        const s = LEN_SYM[len];
        w.writeCode(litCodes[257 + s], litLens[257 + s]);
        if (LEN_EXTRA[s] > 0) w.write(len - LEN_BASE[s], LEN_EXTRA[s]);
        const ds = DIST_SYM[dist];
        w.writeCode(distCodes[ds], distLens[ds]);
        if (DIST_EXTRA[ds] > 0) w.write(dist - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    w.writeCode(litCodes[256], litLens[256]);
  } else {
    // Fixed block.
    const litCodes = buildCodes(FIXED_LIT_LEN);
    const distCodes = new Int32Array(32); // all 5-bit codes are the value itself
    for (let d = 0; d < 32; d++) distCodes[d] = d;
    w.write(isLast ? 1 : 0, 1);
    w.write(1, 2);
    for (let k = t - 1; k >= 0; k--) {
      const tok = tokens[k];
      if (tok < (1 << 26)) {
        w.writeCode(litCodes[tok], FIXED_LIT_LEN[tok]);
      } else {
        const len = tok & 1023, dist = (tok >>> 10) - 65536;
        const s = LEN_SYM[len];
        w.writeCode(litCodes[257 + s], FIXED_LIT_LEN[257 + s]);
        if (LEN_EXTRA[s] > 0) w.write(len - LEN_BASE[s], LEN_EXTRA[s]);
        const ds = DIST_SYM[dist];
        w.writeCode(distCodes[ds], 5);
        if (DIST_EXTRA[ds] > 0) w.write(dist - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    w.writeCode(litCodes[256], FIXED_LIT_LEN[256]);
  }
}

// Full optimal-parse DEFLATE stream (raw deflate bytes, no zlib wrapper).
function optimalDeflate(data: Uint8Array, chainDepth: number, goodLen: number, passes: number, stallLimit: number): Buffer {
  const matches = findMatches(data, chainDepth, goodLen, stallLimit);
  const w = new BitWriter(data.length + 1024);
  const dp = new Int32Array(BLOCK_BYTES + 1);
  const choice = new Int32Array(BLOCK_BYTES + 1);
  const freqLit = new Int32Array(288);
  const freqDist = new Int32Array(30);
  let costs = fixedCosts();
  const n = data.length;
  for (let bs = 0; bs < n; bs += BLOCK_BYTES) {
    const be = Math.min(bs + BLOCK_BYTES, n);
    const isLast = be === n;
    let litLens: Uint8Array | null = null;
    let distLens: Uint8Array | null = null;
    for (let pass = 0; pass < passes; pass++) {
      shortestPath(data, bs, be, matches, costs, dp, choice);
      backtrack(data, bs, be, choice, freqLit, freqDist, null);
      if (pass < passes - 1) {
        litLens = limitedLengths(freqLit, 15);
        distLens = limitedLengths(freqDist, 15);
        costs = costsFromLengths(litLens, distLens);
      }
    }
    void litLens; void distLens;
    emitBlock(w, data, bs, be, choice, isLast);
    costs = fixedCosts(); // next block starts from fixed pricing again
  }
  return w.finish();
}

function wrapZlib(deflateBytes: Buffer, raw: Uint8Array): Buffer {
  const out = Buffer.alloc(deflateBytes.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  deflateBytes.copy(out, 2);
  out.writeUInt32BE(adler32(raw), 2 + deflateBytes.length);
  return out;
}

// Smallest of: custom optimal parse, zlib level 9, zlib level 9 filtered.
function bestDeflate(filtered: Buffer): Buffer {
  const data = new Uint8Array(filtered.buffer, filtered.byteOffset, filtered.byteLength);
  const small = filtered.length <= 1200000;
  const chainDepth = 512;
  const passes = 3;
  // Small (one-byte) planes carry the most score per byte, so they get the
  // deeper chain walk; big RGB/RGBA planes get a tighter stall limit.
  const stallLimit = small ? 96 : 48;
  const mine = wrapZlib(optimalDeflate(data, chainDepth, 258, passes, stallLimit), data);
  let best = mine;
  const z9 = zlib.deflateSync(filtered, { level: 9 });
  if (z9.length < best.length) best = z9;
  const z9f = zlib.deflateSync(filtered, { level: 9, strategy: zlib.constants.Z_FILTERED });
  if (z9f.length < best.length) best = z9f;
  return best;
}

// ---------------------------------------------------------------- PNG writer
function chunk(type: string, data: Buffer | Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function writePng(img: DecodedImage, form: Form, zlibStream: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = form.colourType;
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0; // compression, filter, interlace
  const parts: Buffer[] = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (form.colourType === 3 && form.palette) parts.push(chunk('PLTE', form.palette));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', zlibStream));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- Main
function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const t0 = Date.now();
  const ids = fs.readdirSync(inputDir)
    .filter((d) => {
      try { return fs.statSync(path.join(inputDir, d, 'image.png')).isFile(); } catch { return false; }
    })
    .sort();
  let total = 0;
  for (const id of ids) {
    const start = Date.now();
    const img = decodePng(fs.readFileSync(path.join(inputDir, id, 'image.png')));
    const scan = scanPixels(img.rgba);
    const forms = buildForms(img, scan);
    // Screen every form's filter candidates with zlib level 6.
    interface Scored { form: Form; filtered: Buffer; screened: number; }
    const scored: Scored[] = [];
    for (const form of forms) {
      const plane = buildPlane(img, form);
      const filtered = filterPlane(plane, img.width, img.height, form.bytesPerPixel);
      const candidates = [...filtered.fixed, filtered.adaptive, filtered.pairs];
      for (const cand of candidates) {
        const size = zlib.deflateSync(cand, { level: 6 }).length;
        const prev = scored.find((s) => s.form === form);
        if (!prev || size < prev.screened) {
          if (prev) { prev.filtered = cand; prev.screened = size; }
          else scored.push({ form, filtered: cand, screened: size });
        }
      }
    }
    scored.sort((a, b) => a.screened - b.screened);
    // Optimal-parse the best form; also the runner-up when it is close.
    let bestStream: Buffer | null = null;
    let bestForm: Form | null = null;
    let bestFiltered: Buffer | null = null;
    const contenders = scored.filter((s, i) => i === 0 || s.screened <= scored[0].screened * 1.03);
    for (const c of contenders) {
      const stream = bestDeflate(c.filtered);
      if (!bestStream || stream.length < bestStream.length) {
        bestStream = stream; bestForm = c.form; bestFiltered = c.filtered;
      }
    }
    if (!bestStream || !bestForm || !bestFiltered) throw new Error('no form produced output for ' + id);
    const png = writePng(img, bestForm, bestStream);
    const outDir = path.join(outputDir, id);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'image.png'), png);
    total += png.length;
    console.error(
      `${id} ${bestForm.kind} screened=${scored[0].screened} out=${png.length} ` +
      `forms=${scored.map((s) => s.form.kind + ':' + s.screened).join(',')} ms=${Date.now() - start}`,
    );
  }
  console.error(`total=${total} images=${ids.length} wallMs=${Date.now() - t0}`);
}

main();
