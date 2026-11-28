// deflate.ts — from-scratch DEFLATE compressor (zlib stream), AssemblyScript.
//
// Design (written from the DEFLATE spec, RFC 1951, and standard technique
// knowledge — no copied code):
//   * LZ77 matcher: 3-byte hash, 64K head table + prev chains, chain walk
//     with a quick-reject byte, u64 block compares, and a direct extension
//     of the previous position's match (the classic run-continuation trick).
//   * Optimal-parse dynamic programming over the token stream with exact bit
//     costs, iterated Huffman refinement (fixed lengths first, then rebuilt
//     from the token frequencies, 3-4 passes).
//   * Length-limited Huffman codes: binary-heap tree build + frequency
//     halving when a length overflows the limit (zlib-style overflow fix).
//   * Per-block choice of dynamic / fixed / stored, whichever is smallest.
//   * Deterministic: no clock, no randomness, no environment reads.
//
// Exports (driven from main.ts):
//   memory, inputPtr(n), outputPtr(n), compress(inLen, outCap, effort),
//   litLensPtr() — data pointer of the 288 literal/length bit lengths from
//   the last compress call (used by main.ts as a filter-cost model).

// ---- constants ----
const MAX_MATCH: i32 = 258;
const MIN_MATCH: i32 = 3;
const WINDOW_SIZE: i32 = 32768;
const HASH_BITS: i32 = 16;
const HASH_SIZE: i32 = 1 << HASH_BITS;
const HASH_MASK: i32 = HASH_SIZE - 1;
const INF_COST: i32 = 0x3fffffff;

// ---- RFC 1951 tables (length / distance symbols) ----
const LEN_BASE: StaticArray<i32> = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA: StaticArray<i32> = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Largest length covered by each length symbol (range ends). Evaluating a
// match only at these points (plus the match's own length) is exact: cost
// is constant inside a symbol's range, so the longest length in the range
// dominates the shorter ones.
const LEN_END: StaticArray<i32> = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];
const DIST_BASE: StaticArray<i32> = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA: StaticArray<i32> = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER: StaticArray<i32> = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// ---- derived tables (built once) ----
let LEN_SYM: Int32Array = new Int32Array(259);
let LEN_EXTRA_BITS: Int32Array = new Int32Array(259);
let DIST_SYM: Int32Array = new Int32Array(32769);
let DIST_EXTRA_BITS: Int32Array = new Int32Array(32769);
let FIXED_LIT_LEN: Int32Array = new Int32Array(288);
let FIXED_LIT_CODE: Int32Array = new Int32Array(288);
let FIXED_DIST_LEN: Int32Array = new Int32Array(32);
let FIXED_DIST_CODE: Int32Array = new Int32Array(32);
let tablesReady: bool = false;

function initTables(): void {
  if (tablesReady) return;
  tablesReady = true;
  for (let s = 0; s < 29; s++) {
    for (let l = LEN_BASE[s]; l <= LEN_END[s]; l++) {
      LEN_SYM[l] = s;
      LEN_EXTRA_BITS[l] = LEN_EXTRA[s];
    }
  }
  for (let s = 0; s < 30; s++) {
    const hi: i32 = s < 29 ? DIST_BASE[s + 1] - 1 : 32768;
    for (let d = DIST_BASE[s]; d <= hi; d++) {
      DIST_SYM[d] = s;
      DIST_EXTRA_BITS[d] = DIST_EXTRA[s];
    }
  }
  for (let s = 0; s < 288; s++) {
    if (s < 144) FIXED_LIT_LEN[s] = 8;
    else if (s < 256) FIXED_LIT_LEN[s] = 9;
    else if (s < 280) FIXED_LIT_LEN[s] = 7;
    else FIXED_LIT_LEN[s] = 8;
  }
  for (let s = 0; s < 32; s++) FIXED_DIST_LEN[s] = 5;
  buildCodes(FIXED_LIT_LEN, 288, FIXED_LIT_CODE);
  buildCodes(FIXED_DIST_LEN, 32, FIXED_DIST_CODE);
}

// ---- buffers (allocated once, reused across calls) ----
let inBuf: Uint8Array = new Uint8Array(0);
let outBuf: Uint8Array = new Uint8Array(0);
let inBase: usize = 0;
let outBase: usize = 0;

export function inputPtr(n: i32): usize {
  if (inBuf.length < n) inBuf = new Uint8Array(n);
  return inBuf.dataStart;
}

export function outputPtr(n: i32): usize {
  if (outBuf.length < n) outBuf = new Uint8Array(n);
  return outBuf.dataStart;
}

// ---- compressor state ----
let inLen: i32 = 0;
let outPos: i32 = 0;
let outCap: i32 = 0;
let overflowed: bool = false;
let bitBuf: u64 = 0;
let bitCnt: i32 = 0;

let head: Int32Array = new Int32Array(HASH_SIZE);
let prev: Int32Array = new Int32Array(0);
let blockCap: i32 = 0;
let matchLen: Int32Array = new Int32Array(0);
let matchDist: Int32Array = new Int32Array(0);
// Second candidate per position: the longest match at a cheap distance
// (<= NEAR_DIST). The DP evaluates both candidates: a shorter match at a
// small distance is often cheaper than the longest match at a far one.
const NEAR_DIST: i32 = 256;
let matchLen2: Int32Array = new Int32Array(0);
let matchDist2: Int32Array = new Int32Array(0);
let cost: Int32Array = new Int32Array(0);
let bkSrc: Int32Array = new Int32Array(0);
let bkLen: Int32Array = new Int32Array(0);
let bkDist: Int32Array = new Int32Array(0);
let tokLen: Int32Array = new Int32Array(0);
let tokDist: Int32Array = new Int32Array(0);
let tmpLen: Int32Array = new Int32Array(0);
let tmpDist: Int32Array = new Int32Array(0);

let litLen: Int32Array = new Int32Array(288);
let distLen: Int32Array = new Int32Array(32);
let litCode: Int32Array = new Int32Array(288);
let distCode: Int32Array = new Int32Array(32);
let litFreq: Int32Array = new Int32Array(288);
let distFreq: Int32Array = new Int32Array(32);
let lenCost: Int32Array = new Int32Array(259);
let distCost: Int32Array = new Int32Array(32769);
let litCostArr: Int32Array = new Int32Array(256);
let lastLitLen: Int32Array = new Int32Array(288);

// Huffman scratch
let workFreq: Int32Array = new Int32Array(288);
let nodeFreq: Int32Array = new Int32Array(600);
let nodeParent: Int32Array = new Int32Array(600);
let heapArr: Int32Array = new Int32Array(600);
let cnt16: Int32Array = new Int32Array(16);
let nextCode16: Int32Array = new Int32Array(16);

// Dynamic-header scratch
let clSym: Int32Array = new Int32Array(700);
let clExtra: Int32Array = new Int32Array(700);
let clExtraBits: Int32Array = new Int32Array(700);
let clFreq: Int32Array = new Int32Array(19);
let clLen: Int32Array = new Int32Array(19);
let clCode: Int32Array = new Int32Array(19);
let hdrHlit: i32 = 257;
let hdrHdist: i32 = 1;
let hdrHclen: i32 = 4;
let hdrRc: i32 = 0;

// Previous-position match, persisted across blocks (run continuation).
let prevMatchLen: i32 = 0;
let prevMatchDist: i32 = 0;

// When true, the DP tries every match length 3..ml (like zopfli) instead of
// only the length-symbol range ends. More exact, slower.
let allLengths: bool = false;

// When true, the chain walk's budget is reduced once a decent match is
// found (zlib-style "good length" heuristic). When false, the walk uses
// the full chain cap.
let chainReduce: bool = true;

// Chain cap for the current compress call (module-level so the budget
// helper can read it).
let curChainCap: i32 = 256;

// Budget cap for the chain walk, given the current best match. A match at
// a cheap distance needs little further search; a match at an expensive
// (far) distance is worth searching longer for a closer one, because the
// distance extra bits dominate the cost.
function budgetCap(best: i32, bestDist: i32): i32 {
  if (best < 32) return curChainCap;
  if (bestDist <= 32) return best >= 128 ? 2 : 8;
  return best >= 128 ? 32 : 128;
}

export function litLensPtr(): usize {
  return lastLitLen.dataStart;
}

function ensureBlockArrays(n: i32): void {
  if (blockCap >= n) return;
  blockCap = n;
  matchLen = new Int32Array(n);
  matchDist = new Int32Array(n);
  matchLen2 = new Int32Array(n);
  matchDist2 = new Int32Array(n);
  cost = new Int32Array(n + 1);
  bkSrc = new Int32Array(n + 1);
  bkLen = new Int32Array(n + 1);
  bkDist = new Int32Array(n + 1);
  tokLen = new Int32Array(n);
  tokDist = new Int32Array(n);
  tmpLen = new Int32Array(n);
  tmpDist = new Int32Array(n);
}

// ---- bit writer ----
function putBits(v: u32, n: i32): void {
  bitBuf |= (v as u64) << bitCnt;
  bitCnt += n;
  while (bitCnt >= 8) {
    if (outPos < outCap) {
      store<u8>(outBase + (outPos as usize), (bitBuf & 0xff) as u8);
    } else {
      overflowed = true;
    }
    outPos++;
    bitBuf >>= 8;
    bitCnt -= 8;
  }
}

function alignByte(): void {
  if (bitCnt > 0) {
    if (outPos < outCap) {
      store<u8>(outBase + (outPos as usize), (bitBuf & 0xff) as u8);
    } else {
      overflowed = true;
    }
    outPos++;
    bitBuf = 0;
    bitCnt = 0;
  }
}

// ---- Huffman: lengths (heap tree + overflow fix) ----
function heapLess(a: i32, b: i32): bool {
  if (nodeFreq[a] != nodeFreq[b]) return nodeFreq[a] < nodeFreq[b];
  return a < b;
}

function heapPush(hs: i32, id: i32): i32 {
  let i = hs;
  heapArr[i] = id;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (heapLess(heapArr[i], heapArr[p])) {
      const t = heapArr[i]; heapArr[i] = heapArr[p]; heapArr[p] = t;
      i = p;
    } else break;
  }
  return hs + 1;
}

function heapPop(hs: i32): i32 {
  const top = heapArr[0];
  hs--;
  if (hs > 0) {
    heapArr[0] = heapArr[hs];
    let i = 0;
    for (;;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let m = i;
      if (l < hs && heapLess(heapArr[l], heapArr[m])) m = l;
      if (r < hs && heapLess(heapArr[r], heapArr[m])) m = r;
      if (m == i) break;
      const t = heapArr[i]; heapArr[i] = heapArr[m]; heapArr[m] = t;
      i = m;
    }
  }
  return top;
}

// Build length-limited Huffman code lengths from frequencies.
// out[] receives a length per symbol (0 = unused). Guarantees at least two
// symbols get length 1 when the alphabet is non-empty, so the code is
// always complete and decodable.
function buildLengths(freq: Int32Array, n: i32, maxLen: i32, out: Int32Array): void {
  let nz = 0;
  let only = -1;
  for (let s = 0; s < n; s++) {
    if (freq[s] > 0) { nz++; only = s; }
  }
  for (let s = 0; s < n; s++) out[s] = 0;
  if (nz == 0) return;
  if (nz == 1) {
    out[only] = 1;
    out[only == 0 ? 1 : 0] = 1;
    return;
  }
  for (let s = 0; s < n; s++) workFreq[s] = freq[s];
  for (let attempt = 0; attempt < 24; attempt++) {
    for (let s = 0; s < n; s++) { nodeFreq[s] = workFreq[s]; nodeParent[s] = -1; }
    let hs = 0;
    for (let s = 0; s < n; s++) {
      if (workFreq[s] > 0) hs = heapPush(hs, s);
    }
    let nextId = n;
    while (hs > 1) {
      const a = heapPop(hs); hs--;
      const b = heapPop(hs); hs--;
      nodeFreq[nextId] = nodeFreq[a] + nodeFreq[b];
      nodeParent[a] = nextId;
      nodeParent[b] = nextId;
      nodeParent[nextId] = -1;
      hs = heapPush(hs, nextId);
      nextId++;
    }
    let maxDepth = 0;
    for (let s = 0; s < n; s++) {
      if (workFreq[s] > 0) {
        let d = 0;
        let p = nodeParent[s];
        while (p >= 0) { d++; p = nodeParent[p]; }
        out[s] = d;
        if (d > maxDepth) maxDepth = d;
      } else {
        out[s] = 0;
      }
    }
    if (maxDepth <= maxLen) return;
    // Overflow: halve all frequencies (min 1) and rebuild. Converges: with
    // all frequencies 1 the tree is balanced, depth <= ceil(log2(n)).
    for (let s = 0; s < n; s++) {
      if (workFreq[s] > 0) {
        const h = workFreq[s] >> 1;
        workFreq[s] = h < 1 ? 1 : h;
      }
    }
  }
}

function reverseBits(v: i32, n: i32): i32 {
  let r = 0;
  for (let i = 0; i < n; i++) {
    r = (r << 1) | (v & 1);
    v >>= 1;
  }
  return r;
}

// Canonical codes from lengths. Codes are stored bit-reversed so putBits
// (LSB-first) emits them MSB-first, as DEFLATE requires.
function buildCodes(len: Int32Array, n: i32, code: Int32Array): void {
  for (let i = 0; i < 16; i++) cnt16[i] = 0;
  for (let s = 0; s < n; s++) {
    if (len[s] > 0) cnt16[len[s]]++;
  }
  let c = 0;
  for (let b = 1; b <= 15; b++) {
    c = (c + cnt16[b - 1]) << 1;
    nextCode16[b] = c;
  }
  for (let s = 0; s < n; s++) {
    const l = len[s];
    if (l > 0) code[s] = reverseBits(nextCode16[l], l);
    else code[s] = 0;
    if (l > 0) nextCode16[l]++;
  }
}

// ---- LZ77 matcher ----
function hashAt(i: i32): i32 {
  const b0 = unchecked(inBuf[i]);
  const b1 = unchecked(inBuf[i + 1]);
  const b2 = unchecked(inBuf[i + 2]);
  return (((b0 << 10) ^ (b1 << 5) ^ b2) & HASH_MASK);
}

// Exact match length of data[c..] vs data[i..], capped at maxLen.
// Compares 8 bytes at a time, then byte by byte.
function compareLen(c: i32, i: i32, maxLen: i32): i32 {
  let l = 0;
  while (l + 8 <= maxLen) {
    if (load<u64>(inBase + ((c + l) as usize)) != load<u64>(inBase + ((i + l) as usize))) break;
    l += 8;
  }
  while (l < maxLen && unchecked(inBuf[c + l]) == unchecked(inBuf[i + l])) l++;
  return l;
}

// Extend a known match (length knownLen at distance d, starting at i)
// as far as it goes, starting the compare at knownLen.
function extendLen(c: i32, i: i32, knownLen: i32, maxLen: i32): i32 {
  let l = knownLen;
  while (l + 8 <= maxLen) {
    if (load<u64>(inBase + ((c + l) as usize)) != load<u64>(inBase + ((i + l) as usize))) break;
    l += 8;
  }
  while (l < maxLen && unchecked(inBuf[c + l]) == unchecked(inBuf[i + l])) l++;
  return l;
}

// Find the longest match at every position of the block [bs, be), storing
// into matchLen/matchDist (indexed by i - bs). Inserts positions into the
// hash chains as it goes, so chains hold exactly the positions < i.
function findMatches(bs: i32, be: i32, chainCap: i32): void {
  for (let i = bs; i < be; i++) {
    const maxLen = MAX_MATCH < inLen - i ? MAX_MATCH : inLen - i;
    let best = 0;
    let bestDist = 0;
    let bestNear = 0;
    let bestNearDist = 0;
    if (maxLen >= MIN_MATCH) {
      // Direct extension of the previous position's match: if position i-1
      // matched length L at distance d, position i matches at least L-1
      // at the same distance. Try to extend it past L-1 for free.
      if (prevMatchLen > 1) {
        let l = prevMatchLen - 1;
        if (l > maxLen) l = maxLen;
        const c = i - prevMatchDist;
        best = extendLen(c, i, l, maxLen);
        bestDist = prevMatchDist;
        if (prevMatchDist <= NEAR_DIST) {
          bestNear = best;
          bestNearDist = bestDist;
        }
      }
      // Chain walk. Note the walk runs even when the extension already
      // reached maxLen: a shorter distance at the same length is much
      // cheaper (fewer distance extra bits), so prefer the smallest
      // distance among the longest matches. Chains are most-recent-first,
      // i.e. increasing distance, so the first max-length candidate found
      // is the cheapest one and the walk can stop there. When the
      // extension already found a cheap distance (<= 8, no extra bits to
      // save) the walk is skipped: it cannot improve the cost.
      if (best < maxLen || bestDist > 8) {
        const h = hashAt(i);
        let c = unchecked(head[h]);
        let checked = 0;
        let limit = chainReduce ? budgetCap(best, bestDist) : chainCap;
        while (c >= 0 && checked < limit) {
          const d = i - c;
          if (d > WINDOW_SIZE) break;
          // Quick reject: the byte just past the current best length must
          // match (or, at maxLen, the last byte of the match, to confirm a
          // full-length tie), else this candidate cannot beat best. The
          // near candidate gets its own quick check against bestNear, so
          // a short cheap match is not missed when a long far one exists.
          const q = best < maxLen ? best : maxLen - 1;
          const qn = bestNear < maxLen ? bestNear : maxLen - 1;
          const passOverall = unchecked(inBuf[c + q]) == unchecked(inBuf[i + q]);
          const passNear = d <= NEAR_DIST && unchecked(inBuf[c + qn]) == unchecked(inBuf[i + qn]);
          if (passOverall || passNear) {
            const l = compareLen(c, i, maxLen);
            if (l > best || (l == best && d < bestDist)) {
              best = l;
              bestDist = d;
              if (best == maxLen && (bestDist <= NEAR_DIST || bestNear >= maxLen)) break;
              if (chainReduce) limit = budgetCap(best, bestDist);
            }
            if (d <= NEAR_DIST && (l > bestNear || (l == bestNear && d < bestNearDist))) {
              bestNear = l;
              bestNearDist = d;
            }
          }
          c = unchecked(prev[c]);
          checked++;
        }
      }
    }
    unchecked(matchLen[i - bs] = best);
    unchecked(matchDist[i - bs] = bestDist);
    unchecked(matchLen2[i - bs] = bestNear);
    unchecked(matchDist2[i - bs] = bestNearDist);
    prevMatchLen = best;
    prevMatchDist = bestDist;
    if (i + 2 < inLen) {
      const h = hashAt(i);
      unchecked(prev[i] = head[h]);
      unchecked(head[h] = i);
    }
  }
}

// DP cost tables, rebuilt each iteration from the current Huffman lengths.
// A symbol unused by the previous pass has length 0 in the table, but the
// DP must never treat it as free (that makes iterations oscillate between
// all-literal and all-match parses): fall back to its fixed-table cost,
// which is a fair prior for what the symbol would cost if used.
function computeLitCost(): void {
  for (let b = 0; b < 256; b++) {
    const l = litLen[b];
    litCostArr[b] = l > 0 ? l : FIXED_LIT_LEN[b];
  }
}

function computeLenCost(): void {
  for (let l = MIN_MATCH; l <= MAX_MATCH; l++) {
    const sym = LEN_SYM[l];
    const ll = litLen[257 + sym];
    lenCost[l] = (ll > 0 ? ll : FIXED_LIT_LEN[257 + sym]) + LEN_EXTRA_BITS[l];
  }
}

function computeDistCost(): void {
  for (let d = 1; d <= WINDOW_SIZE; d++) {
    const sym = DIST_SYM[d];
    const ll = distLen[sym];
    distCost[d] = (ll > 0 ? ll : 5) + DIST_EXTRA_BITS[d];
  }
}

// Evaluate one (length, distance) match candidate in the DP, starting at
// position i with current cost ci. Tries the length-symbol range ends
// (plus the match's own length), or every length when allLengths is set.
function dpEvalMatch(ci: i32, i: i32, n: i32, mlIn: i32, d: i32): void {
  const ml = mlIn < n - i ? mlIn : n - i;
  if (ml < MIN_MATCH) return;
  const dc = unchecked(distCost[d]);
  if (allLengths) {
    for (let L = MIN_MATCH; L <= ml; L++) {
      const nc = ci + unchecked(lenCost[L]) + dc;
      if (nc < unchecked(cost[i + L])) {
        unchecked(cost[i + L] = nc);
        unchecked(bkSrc[i + L] = i);
        unchecked(bkLen[i + L] = L);
        unchecked(bkDist[i + L] = d);
      }
    }
  } else {
    for (let k = 0; k < 29; k++) {
      const L = unchecked(LEN_END[k]);
      if (L > ml) break;
      const nc = ci + unchecked(lenCost[L]) + dc;
      if (nc < unchecked(cost[i + L])) {
        unchecked(cost[i + L] = nc);
        unchecked(bkSrc[i + L] = i);
        unchecked(bkLen[i + L] = L);
        unchecked(bkDist[i + L] = d);
      }
    }
    const nc = ci + unchecked(lenCost[ml]) + dc;
    if (nc < unchecked(cost[i + ml])) {
      unchecked(cost[i + ml] = nc);
      unchecked(bkSrc[i + ml] = i);
      unchecked(bkLen[i + ml] = ml);
      unchecked(bkDist[i + ml] = d);
    }
  }
}

// One DP pass over block [bs, be) with the current litLen/distLen.
// Returns the token count; tokens go into tokLen/tokDist (tokLen 0 =
// literal, byte in tokDist; tokLen >= 3 = match, distance in tokDist).
function dpParse(bs: i32, be: i32): i32 {
  const n = be - bs;
  for (let i = 0; i <= n; i++) cost[i] = INF_COST;
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = unchecked(cost[i]);
    if (ci == INF_COST) continue;
    const pos = bs + i;
    // Literal.
    const b = unchecked(inBuf[pos]);
    const nc0 = ci + unchecked(litCostArr[b]);
    if (nc0 < unchecked(cost[i + 1])) {
      unchecked(cost[i + 1] = nc0);
      unchecked(bkSrc[i + 1] = i);
      unchecked(bkLen[i + 1] = 0);
      unchecked(bkDist[i + 1] = b);
    }
    // Matches: the longest overall, and the longest at a cheap distance.
    // (The near candidate is skipped when it duplicates the overall one.)
    const ml = unchecked(matchLen[i]);
    if (ml >= MIN_MATCH) {
      dpEvalMatch(ci, i, n, ml, unchecked(matchDist[i]));
    }
    const ml2 = unchecked(matchLen2[i]);
    if (ml2 >= MIN_MATCH) {
      const d2 = unchecked(matchDist2[i]);
      if (ml2 != ml || d2 != unchecked(matchDist[i])) {
        dpEvalMatch(ci, i, n, ml2, d2);
      }
    }
  }
  // Backtrack from n.
  let tc = 0;
  let k = n;
  while (k > 0) {
    unchecked(tmpLen[tc] = bkLen[k]);
    unchecked(tmpDist[tc] = bkDist[k]);
    tc++;
    k = unchecked(bkSrc[k]);
  }
  for (let j = 0; j < tc; j++) {
    unchecked(tokLen[j] = tmpLen[tc - 1 - j]);
    unchecked(tokDist[j] = tmpDist[tc - 1 - j]);
  }
  return tc;
}

function countFreq(tc: i32): void {
  for (let s = 0; s < 288; s++) litFreq[s] = 0;
  for (let s = 0; s < 32; s++) distFreq[s] = 0;
  for (let t = 0; t < tc; t++) {
    const L = unchecked(tokLen[t]);
    if (L == 0) {
      unchecked(litFreq[tokDist[t]]++);
    } else {
      unchecked(litFreq[257 + LEN_SYM[L]]++);
      unchecked(distFreq[DIST_SYM[tokDist[t]]]++);
    }
  }
  litFreq[256]++; // end of block
}

// ---- block emission ----
function tokenBits(tc: i32, useFixed: bool): i32 {
  let bits = 0;
  if (useFixed) {
    for (let t = 0; t < tc; t++) {
      const L = unchecked(tokLen[t]);
      if (L == 0) {
        bits += unchecked(FIXED_LIT_LEN[tokDist[t]]);
      } else {
        bits += unchecked(FIXED_LIT_LEN[257 + LEN_SYM[L]]) + unchecked(LEN_EXTRA_BITS[L])
          + 5 + unchecked(DIST_EXTRA_BITS[tokDist[t]]);
      }
    }
    bits += FIXED_LIT_LEN[256];
  } else {
    for (let t = 0; t < tc; t++) {
      const L = unchecked(tokLen[t]);
      if (L == 0) {
        bits += unchecked(litLen[tokDist[t]]);
      } else {
        bits += unchecked(litLen[257 + LEN_SYM[L]]) + unchecked(LEN_EXTRA_BITS[L])
          + unchecked(distLen[DIST_SYM[tokDist[t]]]) + unchecked(DIST_EXTRA_BITS[tokDist[t]]);
      }
    }
    bits += unchecked(litLen[256]);
  }
  return bits;
}

// Build the dynamic header's RLE of code lengths; returns the header bit
// count (excluding the 3-bit block header) and stashes the encoding in the
// hdr* / cl* scratch for emitDynamic.
function buildDynamicHeader(): i32 {
  let hlit = 257;
  for (let s = 285; s >= 257; s--) {
    if (litLen[s] > 0) { hlit = s + 1; break; }
  }
  let hdist = 1;
  for (let s = 29; s >= 1; s--) {
    if (distLen[s] > 0) { hdist = s + 1; break; }
  }
  for (let s = 0; s < 19; s++) clFreq[s] = 0;
  let rc = 0;
  const total = hlit + hdist;
  let i = 0;
  while (i < total) {
    const len = i < hlit ? unchecked(litLen[i]) : unchecked(distLen[i - hlit]);
    let run = 1;
    while (i + run < total) {
      const l2 = i + run < hlit ? unchecked(litLen[i + run]) : unchecked(distLen[i + run - hlit]);
      if (l2 != len) break;
      run++;
    }
    if (len == 0) {
      let r = run;
      while (r >= 11) {
        const take = r < 138 ? r : 138;
        unchecked(clSym[rc] = 18); unchecked(clExtra[rc] = take - 11); unchecked(clExtraBits[rc] = 7);
        clFreq[18]++; rc++; r -= take;
      }
      while (r >= 3) {
        const take = r < 10 ? r : 10;
        unchecked(clSym[rc] = 17); unchecked(clExtra[rc] = take - 3); unchecked(clExtraBits[rc] = 3);
        clFreq[17]++; rc++; r -= take;
      }
      while (r > 0) {
        unchecked(clSym[rc] = 0); unchecked(clExtra[rc] = 0); unchecked(clExtraBits[rc] = 0);
        clFreq[0]++; rc++; r--;
      }
    } else {
      unchecked(clSym[rc] = len); unchecked(clExtra[rc] = 0); unchecked(clExtraBits[rc] = 0);
      clFreq[len]++; rc++;
      let r = run - 1;
      while (r >= 3) {
        const take = r < 6 ? r : 6;
        unchecked(clSym[rc] = 16); unchecked(clExtra[rc] = take - 3); unchecked(clExtraBits[rc] = 2);
        clFreq[16]++; rc++; r -= take;
      }
      while (r > 0) {
        unchecked(clSym[rc] = len); unchecked(clExtra[rc] = 0); unchecked(clExtraBits[rc] = 0);
        clFreq[len]++; rc++; r--;
      }
    }
    i += run;
  }
  buildLengths(clFreq, 19, 7, clLen);
  buildCodes(clLen, 19, clCode);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) {
    if (clLen[CL_ORDER[k]] > 0) { hclen = k + 1; break; }
  }
  let bits = 5 + 5 + 4 + 3 * hclen;
  for (let e = 0; e < rc; e++) {
    bits += unchecked(clLen[clSym[e]]) + unchecked(clExtraBits[e]);
  }
  hdrHlit = hlit;
  hdrHdist = hdist;
  hdrHclen = hclen;
  hdrRc = rc;
  return bits;
}

function emitTokensFixed(tc: i32): void {
  for (let t = 0; t < tc; t++) {
    const L = unchecked(tokLen[t]);
    if (L == 0) {
      const b = unchecked(tokDist[t]);
      putBits(unchecked(FIXED_LIT_CODE[b]) as u32, unchecked(FIXED_LIT_LEN[b]));
    } else {
      const sym = LEN_SYM[L];
      putBits(unchecked(FIXED_LIT_CODE[257 + sym]) as u32, unchecked(FIXED_LIT_LEN[257 + sym]));
      putBits((L - LEN_BASE[sym]) as u32, LEN_EXTRA[sym]);
      const d = unchecked(tokDist[t]);
      const dsym = DIST_SYM[d];
      putBits(unchecked(FIXED_DIST_CODE[dsym]) as u32, 5);
      putBits((d - DIST_BASE[dsym]) as u32, DIST_EXTRA[dsym]);
    }
  }
  putBits(unchecked(FIXED_LIT_CODE[256]) as u32, FIXED_LIT_LEN[256]);
}

function emitTokensDynamic(tc: i32): void {
  for (let t = 0; t < tc; t++) {
    const L = unchecked(tokLen[t]);
    if (L == 0) {
      const b = unchecked(tokDist[t]);
      putBits(unchecked(litCode[b]) as u32, unchecked(litLen[b]));
    } else {
      const sym = LEN_SYM[L];
      putBits(unchecked(litCode[257 + sym]) as u32, unchecked(litLen[257 + sym]));
      putBits((L - LEN_BASE[sym]) as u32, LEN_EXTRA[sym]);
      const d = unchecked(tokDist[t]);
      const dsym = DIST_SYM[d];
      putBits(unchecked(distCode[dsym]) as u32, unchecked(distLen[dsym]));
      putBits((d - DIST_BASE[dsym]) as u32, DIST_EXTRA[dsym]);
    }
  }
  putBits(unchecked(litCode[256]) as u32, unchecked(litLen[256]));
}

function emitBlockHeader(isFinal: bool, btype: i32): void {
  putBits(((isFinal ? 1 : 0) | (btype << 1)) as u32, 3);
}

function emitDynamicBlock(tc: i32, isFinal: bool): void {
  emitBlockHeader(isFinal, 2);
  putBits((hdrHlit - 257) as u32, 5);
  putBits((hdrHdist - 1) as u32, 5);
  putBits((hdrHclen - 4) as u32, 4);
  for (let k = 0; k < hdrHclen; k++) {
    putBits(unchecked(clLen[CL_ORDER[k]]) as u32, 3);
  }
  for (let e = 0; e < hdrRc; e++) {
    const s = unchecked(clSym[e]);
    putBits(unchecked(clCode[s]) as u32, unchecked(clLen[s]));
    putBits(unchecked(clExtra[e]) as u32, unchecked(clExtraBits[e]));
  }
  emitTokensDynamic(tc);
}

function emitStoredBlock(bs: i32, be: i32, isFinal: bool): void {
  alignByte();
  let p = bs;
  // Even an empty block needs one stored chunk header (LEN 0).
  if (p == be) {
    if (outPos < outCap) {
      store<u8>(outBase + (outPos as usize), (isFinal ? 1 : 0) as u8);
    } else overflowed = true;
    outPos++;
    if (outPos + 4 <= outCap) {
      store<u16>(outBase + (outPos as usize), 0);
      store<u16>(outBase + ((outPos + 2) as usize), 0xffff);
    } else overflowed = true;
    outPos += 4;
    return;
  }
  while (p < be) {
    const chunk = be - p < 65535 ? be - p : 65535;
    const last = p + chunk == be ? (isFinal ? 1 : 0) : 0;
    if (outPos < outCap) {
      store<u8>(outBase + (outPos as usize), last as u8);
    } else overflowed = true;
    outPos++;
    if (outPos + 4 <= outCap) {
      store<u16>(outBase + (outPos as usize), chunk as u16);
      store<u16>(outBase + ((outPos + 2) as usize), (~chunk & 0xffff) as u16);
    } else overflowed = true;
    outPos += 4;
    if (outPos + chunk <= outCap) {
      memory.copy(outBase + (outPos as usize), inBase + (p as usize), chunk as usize);
    } else overflowed = true;
    outPos += chunk;
    p += chunk;
  }
}

function emitBlock(bs: i32, be: i32, tc: i32, isFinal: bool): void {
  const fixedBits = tokenBits(tc, true);
  const dynBits = buildDynamicHeader() + tokenBits(tc, false);
  const n = be - bs;
  const chunks = (n + 65534) / 65535;
  const storedBits = n * 8 + chunks * 40 + 8;
  if (storedBits < fixedBits && storedBits < dynBits) {
    emitStoredBlock(bs, be, isFinal);
    return;
  }
  if (dynBits < fixedBits) {
    emitDynamicBlock(tc, isFinal);
  } else {
    emitBlockHeader(isFinal, 1);
    emitTokensFixed(tc);
  }
}

// ---- Adler-32 ----
function adler32(): u32 {
  let a: u32 = 1;
  let b: u32 = 0;
  let i = 0;
  while (i < inLen) {
    const n = inLen - i < 5552 ? inLen - i : 5552;
    for (let j = 0; j < n; j++) {
      a += unchecked(inBuf[i + j]);
      b += a;
    }
    a %= 65521;
    b %= 65521;
    i += n;
  }
  return (b << 16) | a;
}

// ---- top level ----
// effort 0 = screen (fast), 1 = full, 2 = best. Returns output length,
// or a negative error code.
export function compress(inLen_: i32, outCap_: i32, effort: i32): i32 {
  initTables();
  inLen = inLen_;
  outCap = outCap_;
  inBase = inBuf.dataStart;
  outBase = outBuf.dataStart;
  let chainCap = 256;
  let dpIters = 3;
  let blockSize = 131072;
  allLengths = false;
  chainReduce = true;
  if (effort == 0) {
    chainCap = 48;
    dpIters = 1;
    blockSize = 262144;
  } else if (effort == 2) {
    chainCap = 1024;
    dpIters = 4;
    blockSize = 65536;
  } else if (effort == 3) {
    // All-lengths DP, otherwise like effort 1.
    chainCap = 256;
    dpIters = 3;
    blockSize = 131072;
    allLengths = true;
  } else if (effort == 4) {
    // 8 DP iterations, otherwise like effort 1.
    chainCap = 256;
    dpIters = 8;
    blockSize = 131072;
  } else if (effort == 5) {
    // 15 DP iterations (zopfli-like), otherwise like effort 1.
    chainCap = 256;
    dpIters = 15;
    blockSize = 131072;
  } else if (effort == 6) {
    // 32KB blocks, otherwise like effort 1.
    chainCap = 256;
    dpIters = 3;
    blockSize = 32768;
  } else if (effort == 7) {
    // 16KB blocks, otherwise like effort 1.
    chainCap = 256;
    dpIters = 3;
    blockSize = 16384;
  } else if (effort == 8) {
    // No chain-budget reduction, chain cap 1024 (thorough matcher).
    chainCap = 1024;
    dpIters = 3;
    blockSize = 131072;
    chainReduce = false;
  } else if (effort == 9) {
    // Fast screen: tiny chain cap, 1 DP iteration, 256KB blocks. Used only
    // to RANK candidate streams (e.g. filter choices); its sizes are not
    // the final output. Much faster than effort 0.
    chainCap = 16;
    dpIters = 1;
    blockSize = 262144;
  }
  ensureBlockArrays(blockSize);
  if (prev.length < inLen) prev = new Int32Array(inLen);
  curChainCap = chainCap;
  head.fill(-1);
  if (inLen > 0) prev.fill(-1);
  outPos = 0;
  overflowed = false;
  bitBuf = 0;
  bitCnt = 0;
  prevMatchLen = 0;
  prevMatchDist = 0;
  // zlib header: CMF 0x78, FLG 0x9c (default compression, FCHECK valid).
  if (outPos + 2 <= outCap) {
    store<u8>(outBase, 0x78);
    store<u8>(outBase + 1, 0x9c);
  } else overflowed = true;
  outPos = 2;
  const adler = adler32();
  if (inLen == 0) {
    // Empty input: one final stored empty block.
    emitStoredBlock(0, 0, true);
  } else {
    let bs = 0;
    while (bs < inLen) {
      const be = inLen - bs < blockSize ? inLen : bs + blockSize;
      const isFinal = be == inLen;
      findMatches(bs, be, chainCap);
      // Iterative DP: fixed lengths first, then rebuild from tokens.
      for (let s = 0; s < 288; s++) litLen[s] = FIXED_LIT_LEN[s];
      for (let s = 0; s < 32; s++) distLen[s] = 5;
      let tc = 0;
      for (let it = 0; it < dpIters; it++) {
        computeLitCost();
        computeLenCost();
        computeDistCost();
        tc = dpParse(bs, be);
        countFreq(tc);
        buildLengths(litFreq, 288, 15, litLen);
        buildLengths(distFreq, 30, 15, distLen);
        buildCodes(litLen, 288, litCode);
        buildCodes(distLen, 30, distCode);
      }
      for (let s = 0; s < 288; s++) lastLitLen[s] = litLen[s];
      emitBlock(bs, be, tc, isFinal);
      if (overflowed) return -1;
      bs = be;
    }
  }
  alignByte();
  if (outPos + 4 <= outCap) {
    store<u8>(outBase + (outPos as usize), ((adler >> 24) & 0xff) as u8);
    store<u8>(outBase + ((outPos + 1) as usize), ((adler >> 16) & 0xff) as u8);
    store<u8>(outBase + ((outPos + 2) as usize), ((adler >> 8) & 0xff) as u8);
    store<u8>(outBase + ((outPos + 3) as usize), (adler & 0xff) as u8);
  } else overflowed = true;
  outPos += 4;
  if (overflowed) return -1;
  return outPos;
}
