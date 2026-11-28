# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/weili0719/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/weili0719/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Entry for the make.fun bounty
[Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127)
(slug `png-squeeze-01-run-20261127`, $100, entries close 2026-11-29 05:00 UTC).
Each instance is one 1280×720 RGBA screenshot; the program re-encodes it
losslessly as the smallest PNG it can. Score is bytes out: the mean
per-instance points over 8 screenshots, against make.fun's scale compressor.

## How it works

`main.ts` (Node 22, pure built-ins, no network, fully deterministic) does
three things per image, driving a from-scratch DEFLATE core compiled to
WebAssembly (`deflate.ts` → `deflate.wasm`, AssemblyScript, committed alongside
the source):

1. **Colour-type reduction** — palette (≤256 colours, most-common-first,
   with tRNS when any alpha is present), grey, grey+alpha, RGB, RGBA (with
   a tRNS colour key when one transparent colour covers all transparent
   pixels). Each candidate form is ranked by the Shannon entropy of its
   Paeth-filtered stream (cheap, in JS); entropy ranks the winning form
   first on every practice instance, so the top-ranked form is taken.
2. **Filter choice** — the three filters that ever win on the practice set
   (None 0, Up 2, Paeth 4) are compressed with the WASM core at a fast
   screen effort on the full stream and the smallest wins. Sub (1) and
   Average (3) never win here. Unfiltered rows compress best on the flat
   screenshots, which is why all three are tried. (Per-row adaptive
   filtering priced by entropy, and ranking filters on a row subsample,
   were both tried and rejected: entropy ignores the LZ77 match structure
   and subsampling changes it, so both mis-rank the filters.)
3. **A from-scratch WASM DEFLATE core** — a hash-chain LZ77 matcher that
   keeps, per position, both the longest match and the longest match at a
   cheap distance (≤256, which is often far fewer bits for the same
   length), an optimal-parse DP over the token stream with exact bit costs
   and iterative dynamic-Huffman repricing, a package-merge length-limited
   Huffman coder (max 15 bits, max 7 for the code-length alphabet), and a
   per-block dynamic/fixed/stored choice, emitting a zlib stream with
   Adler-32. Final effort is 2 (thorough matcher, 4 DP iterations) on
   small streams and grey forms, 1 elsewhere; filter screening uses a
   faster effort 9 that picks the same winner on all 8 instances.

Every search is bounded by the amount of work, never by the clock, so the
two executions the grader runs always write the same bytes.

## Results (kit practice set, 8 images)

| | bytes | score |
|---|---|---:|
| This entry (round 4) | 538,861 | **724,438** |
| Round 3 | 542,460 | 716,705 |
| Round 2 | 543,356 | 713,943 |
| make.fun scale compressor | 582,079 | 666,667 |
| House baseline (fixed-paeth 1.0.0) | 708,151 | 420,401 |

Per instance (round 4): i001 12,236, i002 50,291, i003 101,321,
i004 102,882, i005 15,982, i006 171,582, i007 60,539, i008 24,028.

All 8 outputs decode pixel-exact (including fully transparent pixels'
colour), verified with the kit's scorer/checker. Two runs write
byte-identical outputs. Wall time for the full set of 8 on one CPU:
median of 7 runs 26.8 s (limit 60 s; self-imposed gate 30 s).
Repo size: ~40 KB (limit 1 MiB).

## Run

```sh
node main.ts            # reads /input/<id>/image.png, writes /output/<id>/image.png
```

`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the input/output roots.
