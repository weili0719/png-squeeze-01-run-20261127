// png-squeeze-01-run-20261127, round 2.
// A lossless PNG re-encoder rebuilt for speed. Round 1 timed out on the
// grade run: its three-pass optimal-parse DEFLATE with 512-deep hash chains
// plus a per-row deflate-every-filter search needed about 42 seconds of one
// CPU on the practice set, leaving no margin under the 60 second wall. This
// round keeps the same wins (colour-type reduction, palette, per-row filter
// choice) but bounds every search by the amount of work, never by the clock:
// every fixed filter plus two adaptive per-row heuristics, screened by zlib
// level 6, three shortest-path DEFLATE passes with short hash chains (each
// priced at the previous pass's dynamic Huffman lengths), and
// Node zlib level 9 as the fallback. Fully deterministic:
// no clock reads, no randomness, no network, pure Node built-ins.

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

// ---------- PNG container ----------

// Bit-by-bit CRC. No lookup table: the total bytes hashed here are small
// enough that the simple loop costs a few milliseconds per image.
function crcStep(state, buf, from, to) {
  let c = state;
  for (let i = from; i < to; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return c;
}
function crcOf(typeBytes, payload) {
  const c = crcStep(0xffffffff, typeBytes, 0, 4);
  return (crcStep(c, payload, 0, payload.length) ^ 0xffffffff) >>> 0;
}
function makeChunk(kind, payload) {
  const out = new Uint8Array(12 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, payload.length);
  out.set([kind.charCodeAt(0), kind.charCodeAt(1), kind.charCodeAt(2), kind.charCodeAt(3)], 4);
  out.set(payload, 8);
  view.setUint32(8 + payload.length, crcOf(out.subarray(4, 8), payload));
  return out;
}
function ihdrChunk(w, h, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, w);
  v.setUint32(4, h);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; // compression method
  d[11] = 0; // filter method
  d[12] = 0; // interlace method
  return makeChunk('IHDR', d);
}
function assemblePng(w, h, colourType, plte, trns, idat) {
  const parts = [ihdrChunk(w, h, colourType)];
  if (plte) parts.push(makeChunk('PLTE', plte));
  if (trns) parts.push(makeChunk('tRNS', trns));
  parts.push(makeChunk('IDAT', idat));
  parts.push(makeChunk('IEND', new Uint8Array(0)));
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  let total = 8;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  out.set(sig, 0);
  let at = 8;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ---------- PNG filters ----------

function paethPick(left, up, upLeft) {
  const est = left + up - upLeft;
  let da = est - left; if (da < 0) da = -da;
  let db = est - up; if (db < 0) db = -db;
  let dc = est - upLeft; if (dc < 0) dc = -dc;
  if (da <= db && da <= dc) return left;
  if (db <= dc) return up;
  return upLeft;
}

// Write one filtered row into `dst` (same length as `row`).
function filterInto(kind, row, above, step, dst) {
  const n = row.length;
  if (kind === 0) { dst.set(row); return; }
  if (kind === 1) {
    for (let i = 0; i < n; i++) {
      const l = i >= step ? row[i - step] : 0;
      dst[i] = (row[i] - l) & 0xff;
    }
    return;
  }
  if (kind === 2) {
    if (above) { for (let i = 0; i < n; i++) dst[i] = (row[i] - above[i]) & 0xff; }
    else dst.set(row);
    return;
  }
  if (kind === 3) {
    for (let i = 0; i < n; i++) {
      const l = i >= step ? row[i - step] : 0;
      const u = above ? above[i] : 0;
      dst[i] = (row[i] - ((l + u) >> 1)) & 0xff;
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const l = i >= step ? row[i - step] : 0;
    const u = above ? above[i] : 0;
    const ul = above && i >= step ? above[i - step] : 0;
    dst[i] = (row[i] - paethPick(l, u, ul)) & 0xff;
  }
}

// Cheap filter-quality estimate for a filtered row: the sum of the
// magnitudes of its signed bytes. Small values compress well.
function rowCost(bytes) {
  let s = 0;
  for (let i = 0; i < bytes.length; i++) {
    const v = bytes[i];
    s += v <= 127 ? v : 256 - v;
  }
  return s;
}

// ---------- PNG decoder ----------

function unpackPng(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const magic = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== magic[i]) throw new Error('bad PNG signature');
  let at = 8;
  let w = 0, h = 0, depth = 0, ctype = 0, lace = 0;
  let pal = null, trns = null;
  const idatParts = [];
  while (at + 8 <= bytes.length) {
    const len = bytes.readUInt32BE(at);
    const kind = bytes.toString('latin1', at + 4, at + 8);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (kind === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; ctype = data[9]; lace = data[12];
    } else if (kind === 'PLTE') pal = data;
    else if (kind === 'tRNS') trns = data;
    else if (kind === 'IDAT') idatParts.push(data);
    else if (kind === 'IEND') break;
    at += 12 + len;
  }
  if (depth !== 8 || lace !== 0) throw new Error('unsupported PNG depth/interlace');
  const chans = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
  if (!chans) throw new Error('unsupported colour type ' + ctype);
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  const stride = w * chans;
  const rgba = new Uint8Array(w * h * 4);
  const prevRow = new Uint8Array(stride);
  let p = 0;
  const greyKey = (ctype === 0 && trns) ? trns[1] : -1;
  const rgbKey = (ctype === 2 && trns) ? [trns[1], trns[3], trns[5]] : null;
  for (let y = 0; y < h; y++) {
    const f = raw[p++];
    const line = raw.subarray(p, p + stride); p += stride;
    const cur = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const l = i >= chans ? cur[i - chans] : 0;
      const u = prevRow[i];
      const ul = i >= chans ? prevRow[i - chans] : 0;
      let v = line[i];
      if (f === 1) v += l;
      else if (f === 2) v += u;
      else if (f === 3) v += (l + u) >> 1;
      else if (f === 4) v += paethPick(l, u, ul);
      cur[i] = v & 0xff;
    }
    prevRow.set(cur);
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (ctype === 6) {
        rgba[o] = cur[x * 4]; rgba[o + 1] = cur[x * 4 + 1];
        rgba[o + 2] = cur[x * 4 + 2]; rgba[o + 3] = cur[x * 4 + 3];
      } else if (ctype === 2) {
        rgba[o] = cur[x * 3]; rgba[o + 1] = cur[x * 3 + 1]; rgba[o + 2] = cur[x * 3 + 2];
        rgba[o + 3] = (rgbKey && cur[x * 3] === rgbKey[0] && cur[x * 3 + 1] === rgbKey[1] && cur[x * 3 + 2] === rgbKey[2]) ? 0 : 255;
      } else if (ctype === 0) {
        const g = cur[x];
        rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g;
        rgba[o + 3] = (g === greyKey) ? 0 : 255;
      } else if (ctype === 4) {
        const g = cur[x * 2];
        rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = cur[x * 2 + 1];
      } else {
        const ix = cur[x];
        rgba[o] = pal[ix * 3]; rgba[o + 1] = pal[ix * 3 + 1]; rgba[o + 2] = pal[ix * 3 + 2];
        rgba[o + 3] = (trns && ix < trns.length) ? trns[ix] : 255;
      }
    }
  }
  return { rgba, width: w, height: h };
}

// ---------- Pixel survey ----------

// One pass over the pixels. Collects: whether every pixel is opaque,
// whether every pixel is grey, the distinct colours (stops counting once
// there are more than 256), and whether all fully transparent pixels share
// a single colour that no opaque pixel uses (that colour can then be a
// tRNS key for the grey/RGB forms).
function survey(rgba) {
  const px = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, px);
  const tally = new Map();
  let opaque = true, grey = true, over = false;
  let trRgb = -1;      // RGB of fully transparent pixels, -1 when none seen
  let trMixed = false; // transparent pixels differ, or a partial alpha exists
  for (let i = 0, d = 0; i < px; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!over) {
      const w = words[i];
      const hit = tally.get(w);
      if (hit === undefined) {
        if (tally.size === 256) over = true;
        else tally.set(w, { count: 1, first: i });
      } else hit.count++;
    }
    if (a === 0) {
      const v = (r << 16) | (g << 8) | b;
      if (trRgb === -1) trRgb = v;
      else if (trRgb !== v) trMixed = true;
    } else if (a !== 255) {
      trMixed = true;
    }
  }
  let palette = null;
  if (!over) {
    palette = [];
    for (const [word, rec] of tally) {
      const d = rec.first * 4;
      palette.push({
        word, count: rec.count,
        r: rgba[d], g: rgba[d + 1], b: rgba[d + 2], a: rgba[d + 3],
      });
    }
  }
  // Second pass, only when a tRNS key is possible: check no opaque pixel
  // carries the transparent colour.
  let trKey = null;
  if (trRgb !== -1 && !trMixed) {
    const key = grey ? ((trRgb >> 16) & 0xff) : trRgb;
    let clash = false;
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] !== 255) continue;
      const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (v === key) { clash = true; break; }
    }
    if (!clash) trKey = key;
  }
  return { opaque, grey, palette, trKey };
}

// ---------- Candidate planes ----------

// Build the planes worth trying: a palette plane when the image holds at
// most 256 distinct colours, plus the direct plane (grey / grey+alpha /
// RGB / RGBA, with a tRNS key when one applies).
function makePlanes(rgba, w, h, info) {
  const planes = [];
  const px = w * h;
  if (info.palette) {
    const entries = [...info.palette].sort((x, y) => y.count - x.count || x.word - y.word);
    const lut = new Map();
    entries.forEach((e, i) => lut.set(e.word, i));
    const plte = new Uint8Array(entries.length * 3);
    let lastTr = 0;
    entries.forEach((e, i) => {
      plte[i * 3] = e.r; plte[i * 3 + 1] = e.g; plte[i * 3 + 2] = e.b;
      if (e.a !== 255) lastTr = i + 1;
    });
    const trns = lastTr === 0 ? null : Uint8Array.from(entries.slice(0, lastTr), (e) => e.a);
    const words = new Uint32Array(rgba.buffer, rgba.byteOffset, px);
    const idx = new Uint8Array(px);
    for (let i = 0; i < px; i++) idx[i] = lut.get(words[i]);
    planes.push({ ctype: 3, bpp: 1, samples: idx, plte, trns });
  }
  let ctype, trns = null;
  if (info.grey) {
    if (info.opaque || info.trKey !== null) {
      ctype = 0;
      if (info.trKey !== null) trns = Uint8Array.of(0, info.trKey);
    } else ctype = 4;
  } else {
    if (info.opaque || info.trKey !== null) {
      ctype = 2;
      if (info.trKey !== null) {
        trns = Uint8Array.of(0, (info.trKey >> 16) & 0xff, 0, (info.trKey >> 8) & 0xff, 0, info.trKey & 0xff);
      }
    } else ctype = 6;
  }
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[ctype];
  const samples = new Uint8Array(px * ch);
  if (ctype === 6) samples.set(rgba);
  else {
    for (let i = 0, d = 0, s = 0; i < px; i++, d += 4, s += ch) {
      if (ctype === 0) samples[s] = rgba[d];
      else if (ctype === 4) { samples[s] = rgba[d]; samples[s + 1] = rgba[d + 3]; }
      else { samples[s] = rgba[d]; samples[s + 1] = rgba[d + 1]; samples[s + 2] = rgba[d + 2]; }
    }
  }
  planes.push({ ctype, bpp: ch, samples, plte: null, trns });
  return planes;
}

// ---------- Row filtering ----------

// How many distinct neighbouring byte pairs a filtered row holds. Rows
// whose filtered bytes repeat a small set of pairs compress well; this is
// the PNG specification's other per-row filter heuristic.
function distinctPairs(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Filter a whole plane by one choice: a fixed filter (0-4) on every row,
// or a per-row adaptive pick by the smallest signed-byte sum ('minsum'),
// by the fewest distinct byte pairs ('pairs'), or by the smallest deflate
// of the row itself after the bytes already written ('brute'). Ties keep
// the lower filter.
function filterWith(plane, w, h, choice) {
  const stride = w * plane.bpp;
  const out = new Uint8Array(h * (stride + 1));
  const scratch = [];
  for (let t = 0; t < 5; t++) scratch.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const trialRow = new Uint8Array(stride + 1);
  const samples = plane.samples;
  for (let y = 0; y < h; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const above = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      out[at] = choice;
      filterInto(choice, row, above, plane.bpp, out.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let pick = 0, pickCost = Infinity;
    const before = choice === 'brute' ? out.subarray(Math.max(0, at - 32768), at) : null;
    for (let t = 0; t < 5; t++) {
      filterInto(t, row, above, plane.bpp, scratch[t]);
      let c;
      if (choice === 'brute') {
        trialRow[0] = t;
        trialRow.set(scratch[t], 1);
        c = zlib.deflateSync(trialRow, before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
      } else if (choice === 'pairs') {
        c = distinctPairs(scratch[t], seen, ++stamp);
      } else {
        c = rowCost(scratch[t]);
      }
      if (c < pickCost) { pickCost = c; pick = t; }
    }
    out[at] = pick;
    out.set(scratch[pick], at + 1);
  }
  return out;
}

// ---------- DEFLATE ----------
// A single-pass shortest-path (optimal-parse) compressor with fixed-Huffman
// costs, one dynamic-Huffman rebuild per block, and Node zlib level 9 as
// the fallback. Hash chains are capped and a long-enough match stops the
// search, so the work per input byte is bounded.

// DEFLATE length codes: base length and extra bits for symbols 257..285.
const LEN_BASES = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRAS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// DEFLATE distance codes: base distance and extra bits for symbols 0..29.
const DIST_BASES = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRAS = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSymOf(len) {
  let s = 0;
  while (s < 28 && LEN_BASES[s + 1] <= len) s++;
  return s;
}
function distSymOf(d) {
  let s = 0;
  while (s < 29 && DIST_BASES[s + 1] <= d) s++;
  return s;
}

// Fixed Huffman lengths.
const FIX_LIT = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIX_LIT[i] = 8;
for (let i = 144; i < 256; i++) FIX_LIT[i] = 9;
for (let i = 256; i < 280; i++) FIX_LIT[i] = 7;
for (let i = 280; i < 288; i++) FIX_LIT[i] = 8;
const FIX_DST = new Uint8Array(32).fill(5);

// Bit costs under the fixed code, used by the shortest-path pass.
const LIT_BITS = new Float64Array(256);
for (let i = 0; i < 256; i++) LIT_BITS[i] = FIX_LIT[i];
const LEN_BITS = new Float64Array(259);
for (let len = 3; len <= 258; len++) {
  const s = lenSymOf(len);
  LEN_BITS[len] = FIX_LIT[257 + s] + LEN_EXTRAS[s];
}
const DST_BITS = new Float64Array(32769);
for (let d = 1; d <= 32768; d++) {
  const s = distSymOf(d);
  DST_BITS[d] = 5 + DIST_EXTRAS[s];
}

const HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS, HASH_MASK = HASH_SIZE - 1;
const CHAIN_CAP = 128;  // most chain candidates examined at one position
const GOOD_LEN = 48;    // a match this long stops the chain walk
const BLOCK_LEN = 131072;
const WIN_LEN = 32768;

// A hash-chain match finder over data[lo..hi). Positions before lo (up to
// one window back) seed the chains so matches may reach into the previous
// block. choicesAt writes at most two options (the longest match, plus the
// largest length-code boundary below it when the longest is long) and
// returns how many it wrote. Options are memoised per position, so a second
// shortest-path pass over the same block reuses them without re-walking
// the chains.
function makeFinder(data, lo, hi) {
  const seed = Math.max(0, lo - WIN_LEN);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(hi - seed).fill(-1);
  const seenAt = new Uint8Array(hi - lo);
  const cacheLen = new Int32Array((hi - lo) * 2);
  const cacheDst = new Int32Array((hi - lo) * 2);
  const cacheCnt = new Uint8Array(hi - lo);
  let fed = seed;
  function hashAt(p) {
    const v = (data[p] << 16) ^ (data[p + 1] << 8) ^ data[p + 2];
    return (Math.imul(v, 0x9e3779b1) >>> 17) & HASH_MASK;
  }
  function feedTo(p) {
    while (fed < p) {
      const q = fed++;
      if (q + 2 >= hi) continue;
      const hh = hashAt(q);
      prev[q - seed] = head[hh];
      head[hh] = q;
    }
  }
  function choicesAt(pos, outLen, outDst) {
    const ci = pos - lo;
    if (seenAt[ci]) {
      const c = cacheCnt[ci];
      for (let k = 0; k < c; k++) {
        outLen[k] = cacheLen[ci * 2 + k];
        outDst[k] = cacheDst[ci * 2 + k];
      }
      return c;
    }
    seenAt[ci] = 1;
    if (pos + 2 >= hi) { cacheCnt[ci] = 0; return 0; }
    feedTo(pos);
    const hh = hashAt(pos);
    let cand = head[hh];
    if (cand < 0) { cacheCnt[ci] = 0; return 0; }
    const top = Math.min(258, hi - pos);
    const floor = Math.max(seed, pos - WIN_LEN);
    let best = 2, bestDist = 0, steps = 0;
    while (cand >= floor && steps < CHAIN_CAP) {
      steps++;
      if (best < top && data[cand + best] === data[pos + best]) {
        let l = 0;
        while (l < top && data[pos + l] === data[cand + l]) l++;
        if (l > best) {
          best = l; bestDist = pos - cand;
          if (l >= GOOD_LEN || l >= top) break;
        }
      }
      cand = prev[cand - seed];
    }
    if (best < 3) { cacheCnt[ci] = 0; return 0; }
    let n = 0;
    outLen[n] = best; outDst[n] = bestDist; n++;
    if (best >= 16) {
      let b = 0;
      for (let s = 0; s < 29; s++) if (LEN_BASES[s] < best) b = LEN_BASES[s];
      if (b >= 3 && b !== best) { outLen[n] = b; outDst[n] = bestDist; n++; }
    }
    for (let k = 0; k < n; k++) {
      cacheLen[ci * 2 + k] = outLen[k];
      cacheDst[ci * 2 + k] = outDst[k];
    }
    cacheCnt[ci] = n;
    return n;
  }
  return { choicesAt };
}

// The fixed-code bit costs, as one object for the shortest-path pass.
const FIXED_COSTS = { lit: LIT_BITS, len: LEN_BITS, dist: DST_BITS };

// Shortest-path parse of one block under the given bit costs. work holds
// reusable scratch arrays; slot 0 writes the first backtrack, slot 1 the
// second, any other slot the third. backLen[i] is 0 for a literal at i,
// else the match length ending at i; backDst[i] is that match's distance.
function shortestPath(data, lo, hi, finder, work, costs, slot) {
  const n = hi - lo;
  const cost = work.cost;
  const backLen = slot === 0 ? work.backLen : slot === 1 ? work.backLen2 : work.backLen3;
  const backDst = slot === 0 ? work.backDst : slot === 1 ? work.backDst2 : work.backDst3;
  cost.fill(Infinity, 0, n + 1);
  cost[0] = 0;
  backLen[0] = -1;
  const optLen = work.optLen, optDst = work.optDst;
  for (let i = 0; i < n; i++) {
    const base = cost[i];
    if (base === Infinity) continue;
    const pos = lo + i;
    const lit = base + costs.lit[data[pos]];
    if (lit < cost[i + 1]) { cost[i + 1] = lit; backLen[i + 1] = 0; backDst[i + 1] = 0; }
    const cnt = finder.choicesAt(pos, optLen, optDst);
    for (let k = 0; k < cnt; k++) {
      const len = optLen[k];
      const mc = base + costs.len[len] + costs.dist[optDst[k]];
      const j = i + len;
      if (mc < cost[j]) { cost[j] = mc; backLen[j] = len; backDst[j] = optDst[k]; }
    }
  }
  return cost[n];
}

// Walk the parse backwards, counting literal/length and distance symbol
// frequencies (including the end-of-block symbol).
function countParse(data, lo, hi, backLen, backDst) {
  const litFreq = new Int32Array(288);
  const dstFreq = new Int32Array(32);
  let i = hi - lo;
  while (i > 0) {
    const len = backLen[i];
    if (len === 0) { litFreq[data[lo + i - 1]]++; i--; }
    else {
      litFreq[257 + lenSymOf(len)]++;
      dstFreq[distSymOf(backDst[i])]++;
      i -= len;
    }
  }
  litFreq[256]++;
  return { litFreq, dstFreq };
}

// ---------- Huffman code lengths ----------

// Length-limited Huffman lengths by package-merge (Moffat-Turpin), with
// flat node arrays. Only used when the plain Huffman tree grows deeper
// than maxBits; the common path below is the plain tree.
function limitedLengths(freq, maxBits) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  const m = syms.length;
  if (m === 0) return lens;
  if (m === 1) { lens[syms[0]] = 1; return lens; }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const pw = [], pl = [], pr = [], ps = [];
  const addNode = (w, l, r, s) => {
    pw.push(w); pl.push(l); pr.push(r); ps.push(s);
    return pw.length - 1;
  };
  const singles = syms.map((s) => addNode(freq[s], -1, -1, s));
  let list = singles.slice();
  const lessNode = (a, b) => pw[a] !== pw[b] ? pw[a] < pw[b] : a < b;
  for (let round = 1; round < maxBits; round++) {
    const packed = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packed.push(addNode(pw[list[i]] + pw[list[i + 1]], list[i], list[i + 1], -1));
    }
    const merged = [];
    let i = 0, j = 0;
    while (i < packed.length && j < singles.length) {
      if (lessNode(packed[i], singles[j])) merged.push(packed[i++]);
      else merged.push(singles[j++]);
    }
    while (i < packed.length) merged.push(packed[i++]);
    while (j < singles.length) merged.push(singles[j++]);
    list = merged;
  }
  const take = Math.min(2 * m - 2, list.length);
  const stack = [];
  for (let k = 0; k < take; k++) {
    stack.push(list[k]);
    while (stack.length > 0) {
      const id = stack.pop();
      if (ps[id] >= 0) lens[ps[id]]++;
      else { stack.push(pl[id]); stack.push(pr[id]); }
    }
  }
  return lens;
}

// Huffman code lengths from frequencies, capped at maxBits. A binary heap
// builds the tree; ties break by symbol, then by creation order, so the
// result is deterministic. When the tree is deeper than maxBits, the
// package-merge construction above takes over.
function codeLengths(freq, maxBits) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) { lens[syms[0]] = 1; return lens; }
  const nf = [], nkey = [], nleft = [], nright = [], nsym = [];
  for (const s of syms) {
    nf.push(freq[s]); nkey.push(s); nleft.push(-1); nright.push(-1); nsym.push(s);
  }
  const heap = [];
  const swap = (a, b) => { const t = heap[a]; heap[a] = heap[b]; heap[b] = t; };
  const isSmaller = (a, b) => nf[a] !== nf[b] ? nf[a] < nf[b] : nkey[a] < nkey[b];
  const siftUp = (i) => {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!isSmaller(heap[i], heap[p])) break;
      swap(i, p); i = p;
    }
  };
  const siftDown = (i) => {
    for (;;) {
      const l = i * 2 + 1, r = l + 1;
      let m = i;
      if (l < heap.length && isSmaller(heap[l], heap[m])) m = l;
      if (r < heap.length && isSmaller(heap[r], heap[m])) m = r;
      if (m === i) break;
      swap(i, m); i = m;
    }
  };
  const heapPop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) { heap[0] = last; siftDown(0); }
    return top;
  };
  const heapPush = (id) => { heap.push(id); siftUp(heap.length - 1); };
  for (let i = 0; i < nf.length; i++) heapPush(i);
  let nextKey = 1000000;
  while (heap.length > 1) {
    const a = heapPop(), b = heapPop();
    const id = nf.length;
    nf.push(nf[a] + nf[b]); nkey.push(nextKey++);
    nleft.push(a); nright.push(b); nsym.push(-1);
    heapPush(id);
  }
  const root = heap[0];
  const depths = new Int32Array(nf.length);
  const stack = [root];
  depths[root] = 0;
  let deepest = 0;
  while (stack.length > 0) {
    const id = stack.pop();
    const d = depths[id];
    if (nsym[id] >= 0) {
      if (d > deepest) deepest = d;
    } else {
      depths[nleft[id]] = d + 1;
      depths[nright[id]] = d + 1;
      stack.push(nleft[id]);
      stack.push(nright[id]);
    }
  }
  if (deepest <= maxBits) {
    for (let i = 0; i < syms.length; i++) lens[syms[i]] = depths[i];
    return lens;
  }
  return limitedLengths(freq, maxBits);
}

// Canonical Huffman codes from lengths.
function canonical(lens) {
  const n = lens.length;
  const count = new Int32Array(16);
  for (let i = 0; i < n; i++) count[lens[i]]++;
  count[0] = 0;
  const next = new Int32Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + count[b - 1]) << 1; next[b] = code; }
  const codes = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    const l = lens[i];
    if (l !== 0) codes[i] = next[l]++;
  }
  return codes;
}

// ---------- Dynamic header ----------

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Run-length encode the literal/length and distance code lengths into the
// code-length symbol sequence (0..18), trimming trailing zero lengths.
function rleCodeLens(litLens, dstLens) {
  let hlit = 286;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 32;
  while (hdist > 1 && dstLens[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLens.subarray(0, hlit), 0);
  all.set(dstLens.subarray(0, hdist), hlit);
  const seq = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = r > 138 ? 138 : r; seq.push(18, take - 11); r -= take; }
      if (r >= 3) { seq.push(17, r - 3); r = 0; }
      while (r > 0) { seq.push(0); r--; }
    } else {
      seq.push(v);
      let r = run - 1;
      while (r >= 3) { const take = r > 6 ? 6 : r; seq.push(16, take - 3); r -= take; }
      while (r > 0) { seq.push(v); r--; }
    }
    i += run;
  }
  return { seq, hlit, hdist };
}

function headerInfo(litLens, dstLens) {
  const { seq, hlit, hdist } = rleCodeLens(litLens, dstLens);
  const clFreq = new Int32Array(19);
  for (let k = 0; k < seq.length;) {
    const s = seq[k];
    clFreq[s]++;
    k += (s === 16 || s === 17 || s === 18) ? 2 : 1;
  }
  const clLens = codeLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  return { seq, hlit, hdist, clLens, hclen };
}

function headerBits(info) {
  let bits = 5 + 5 + 4 + 3 * info.hclen;
  for (let k = 0; k < info.seq.length;) {
    const s = info.seq[k];
    bits += info.clLens[s];
    if (s === 16) bits += 2;
    else if (s === 17) bits += 3;
    else if (s === 18) bits += 7;
    k += (s === 16 || s === 17 || s === 18) ? 2 : 1;
  }
  return bits;
}

// ---------- Bit writer ----------

function makeSink() {
  const bytes = [];
  let acc = 0, used = 0;
  const putBits = (value, count) => {
    acc |= (value & ((1 << count) - 1)) << used;
    used += count;
    while (used >= 8) { bytes.push(acc & 0xff); acc >>>= 8; used -= 8; }
  };
  const putCode = (code, len) => {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    putBits(rev, len);
  };
  return {
    bits: putBits,
    code: putCode,
    flush() { if (used > 0) { bytes.push(acc & 0xff); acc = 0; used = 0; } },
    bytes() { return Uint8Array.from(bytes); },
  };
}

// ---------- Block emission ----------

function emitBlock(sink, data, lo, hi, backLen, backDst, litLens, dstLens, info, useFixed, last) {
  const litCodes = canonical(useFixed ? FIX_LIT : litLens);
  const dstCodes = canonical(useFixed ? FIX_DST : dstLens);
  const litL = useFixed ? FIX_LIT : litLens;
  const dstL = useFixed ? FIX_DST : dstLens;
  sink.bits(last ? 1 : 0, 1);
  if (useFixed) {
    sink.bits(1, 2); // BTYPE 01
  } else {
    sink.bits(2, 2); // BTYPE 10
    sink.bits(info.hlit - 257, 5);
    sink.bits(info.hdist - 1, 5);
    sink.bits(info.hclen - 4, 4);
    for (let k = 0; k < info.hclen; k++) sink.bits(info.clLens[CL_ORDER[k]], 3);
    const clCodes = canonical(info.clLens);
    for (let k = 0; k < info.seq.length;) {
      const s = info.seq[k];
      sink.code(clCodes[s], info.clLens[s]);
      if (s === 16) { sink.bits(info.seq[k + 1], 2); k += 2; }
      else if (s === 17) { sink.bits(info.seq[k + 1], 3); k += 2; }
      else if (s === 18) { sink.bits(info.seq[k + 1], 7); k += 2; }
      else k += 1;
    }
  }
  const n = hi - lo;
  const opMatch = new Uint8Array(n + 1);
  const opLen = new Int32Array(n + 1);
  const opDist = new Int32Array(n + 1);
  let i = n, m = 0;
  while (i > 0) {
    const len = backLen[i];
    if (len === 0) { opMatch[m] = 0; opLen[m] = data[lo + i - 1]; opDist[m] = 0; i--; }
    else { opMatch[m] = 1; opLen[m] = len; opDist[m] = backDst[i]; i -= len; }
    m++;
  }
  for (let k = m - 1; k >= 0; k--) {
    if (opMatch[k] === 0) {
      const sym = opLen[k];
      sink.code(litCodes[sym], litL[sym]);
    } else {
      const len = opLen[k];
      const ls = lenSymOf(len);
      sink.code(litCodes[257 + ls], litL[257 + ls]);
      if (LEN_EXTRAS[ls]) sink.bits(len - LEN_BASES[ls], LEN_EXTRAS[ls]);
      const ds = distSymOf(opDist[k]);
      sink.code(dstCodes[ds], dstL[ds]);
      if (DIST_EXTRAS[ds]) sink.bits(opDist[k] - DIST_BASES[ds], DIST_EXTRAS[ds]);
    }
  }
  sink.code(litCodes[256], litL[256]);
}

function adlerOf(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function wrapZlib(data, raw) {
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(raw, 2);
  const ad = adlerOf(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// Bit-cost tables priced at a pair of Huffman length tables, for a second
// shortest-path pass. Symbols the first pass never used keep their fixed
// cost, so no symbol ever prices at zero and the pass cannot invent free
// literals out of thin air.
function dynamicCosts(litLens, dstLens, into) {
  const lit = into.lit, len = into.len, dist = into.dist;
  for (let i = 0; i < 256; i++) lit[i] = litLens[i] > 0 ? litLens[i] : FIX_LIT[i];
  for (let l = 3; l <= 258; l++) {
    const s = lenSymOf(l);
    len[l] = litLens[257 + s] > 0 ? litLens[257 + s] + LEN_EXTRAS[s] : FIX_LIT[257 + s] + LEN_EXTRAS[s];
  }
  for (let d = 1; d <= 32768; d++) {
    const s = distSymOf(d);
    dist[d] = dstLens[s] > 0 ? dstLens[s] + DIST_EXTRAS[s] : 5 + DIST_EXTRAS[s];
  }
  return into;
}

// Finish one parse: build its Huffman lengths (patching the degenerate
// cases a dynamic block cannot express), and price the parse under both a
// fixed and a dynamic header.
function finishParse(litFreq, dstFreq) {
  const litLens = codeLengths(litFreq, 15);
  const dstLens = codeLengths(dstFreq, 15);
  let hasDist = false;
  for (let i = 0; i < 32; i++) if (dstFreq[i] > 0) { hasDist = true; break; }
  if (!hasDist) dstLens[0] = 1;
  let litUsed = 0;
  for (let i = 0; i < 288; i++) if (litLens[i] > 0) litUsed++;
  if (litUsed < 2) { litLens[0] = 1; litLens[1] = 1; }
  let fixedBits = 3;
  for (let i = 0; i < 288; i++) {
    if (litFreq[i]) fixedBits += litFreq[i] * (FIX_LIT[i] + (i >= 257 && i <= 285 ? LEN_EXTRAS[i - 257] : 0));
  }
  for (let i = 0; i < 30; i++) if (dstFreq[i]) fixedBits += dstFreq[i] * (5 + DIST_EXTRAS[i]);
  const info = headerInfo(litLens, dstLens);
  let dynBits = 3 + headerBits(info);
  for (let i = 0; i < 288; i++) {
    if (litFreq[i]) dynBits += litFreq[i] * (litLens[i] + (i >= 257 && i <= 285 ? LEN_EXTRAS[i - 257] : 0));
  }
  for (let i = 0; i < 30; i++) if (dstFreq[i]) dynBits += dstFreq[i] * (dstLens[i] + DIST_EXTRAS[i]);
  return { litLens, dstLens, fixedBits, dynBits, info };
}

// Optimal-parse DEFLATE of one filtered stream: three shortest-path passes
// per 128 KB block (each priced at the previous pass's dynamic lengths, the
// match options memoised between them), a dynamic Huffman rebuild per pass,
// fixed Huffman when the dynamic header would not pay for itself.
function deflateOptimal(data) {
  const sink = makeSink();
  const work = {
    cost: new Float64Array(BLOCK_LEN + 1),
    backLen: new Int32Array(BLOCK_LEN + 1),
    backDst: new Int32Array(BLOCK_LEN + 1),
    backLen2: new Int32Array(BLOCK_LEN + 1),
    backDst2: new Int32Array(BLOCK_LEN + 1),
    backLen3: new Int32Array(BLOCK_LEN + 1),
    backDst3: new Int32Array(BLOCK_LEN + 1),
    optLen: new Int32Array(2),
    optDst: new Int32Array(2),
    dyn: {
      lit: new Float64Array(256),
      len: new Float64Array(259),
      dist: new Float64Array(32769),
    },
  };
  const nblocks = Math.max(1, Math.ceil(data.length / BLOCK_LEN));
  for (let b = 0; b < nblocks; b++) {
    const lo = b * BLOCK_LEN;
    const hi = Math.min(data.length, lo + BLOCK_LEN);
    const last = b === nblocks - 1;
    const finder = makeFinder(data, lo, hi);
    shortestPath(data, lo, hi, finder, work, FIXED_COSTS, 0);
    const f1 = countParse(data, lo, hi, work.backLen, work.backDst);
    const p1 = finishParse(f1.litFreq, f1.dstFreq);
    dynamicCosts(p1.litLens, p1.dstLens, work.dyn);
    shortestPath(data, lo, hi, finder, work, work.dyn, 1);
    const f2 = countParse(data, lo, hi, work.backLen2, work.backDst2);
    const p2 = finishParse(f2.litFreq, f2.dstFreq);
    dynamicCosts(p2.litLens, p2.dstLens, work.dyn);
    shortestPath(data, lo, hi, finder, work, work.dyn, 2);
    const f3 = countParse(data, lo, hi, work.backLen3, work.backDst3);
    const p3 = finishParse(f3.litFreq, f3.dstFreq);
    let best = { bits: p1.fixedBits, backLen: work.backLen, backDst: work.backDst, parsed: p1, fixed: true };
    const consider = (bits, backLen, backDst, parsed, fixed) => {
      if (bits < best.bits) best = { bits, backLen, backDst, parsed, fixed };
    };
    consider(p1.dynBits, work.backLen, work.backDst, p1, false);
    consider(p2.fixedBits, work.backLen2, work.backDst2, p2, true);
    consider(p2.dynBits, work.backLen2, work.backDst2, p2, false);
    consider(p3.fixedBits, work.backLen3, work.backDst3, p3, true);
    consider(p3.dynBits, work.backLen3, work.backDst3, p3, false);
    emitBlock(sink, data, lo, hi, best.backLen, best.backDst, best.parsed.litLens, best.parsed.dstLens, best.parsed.info, best.fixed, last);
  }
  sink.flush();
  return wrapZlib(data, sink.bytes());
}

// The smaller of Node zlib level 9 and the optimal-parse stream.
function compressStream(data) {
  const plain = zlib.deflateSync(data, { level: 9, memLevel: 9 });
  const opt = deflateOptimal(data);
  return opt.length < plain.length ? opt : plain;
}

// ---------- Encode one image ----------

function encodeImage(rgba, w, h) {
  const info = survey(rgba);
  const planes = makePlanes(rgba, w, h, info);
  let winner = null;
  for (const plane of planes) {
    const overhead = (plane.plte ? 12 + plane.plte.length : 0) + (plane.trns ? 12 + plane.trns.length : 0);
    // One-byte planes get the brute-force per-row filter too: their rows
    // are short, so the 3,600 small deflate trials cost little, and the
    // per-row deflate choice is worth the most exactly there (grey text
    // and flat palette rows). Wider planes skip it: the trials cost more
    // and the fixed/adaptive choices already cover them.
    const choices = plane.bpp === 1
      ? [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute']
      : [0, 1, 2, 3, 4, 'minsum', 'pairs'];
    for (const choice of choices) {
      const filtered = filterWith(plane, w, h, choice);
      const z = zlib.deflateSync(filtered, { level: 6, memLevel: 8 });
      const total = z.length + overhead;
      if (winner === null || total < winner.total) winner = { plane, filtered, total };
    }
  }
  const payload = compressStream(winner.filtered);
  return assemblePng(w, h, winner.plane.ctype, winner.plane.plte, winner.plane.trns, payload);
}

// ---------- Driver ----------

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of fs.readdirSync(IN_DIR).sort()) {
  const { rgba, width, height } = unpackPng(fs.readFileSync(path.join(IN_DIR, id, 'image.png')));
  fs.mkdirSync(path.join(OUT_DIR, id), { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, id, 'image.png'), encodeImage(rgba, width, height));
}
