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
three things per image:

1. **Colour-type reduction** — palette (≤256 colours, most-common-first,
   with tRNS when any alpha is present), grey, grey+alpha, RGB, RGBA (with
   a tRNS colour key when one transparent colour covers all transparent
   pixels). Every candidate form is screened and the smallest wins.
2. **Per-row filter choice** — all five fixed filters (0–4) on every row,
   plus two adaptive per-row picks: smallest sum of |signed filtered
   byte|, and fewest distinct adjacent byte pairs. Each candidate is
   screened with zlib level 6 and the smallest wins.
3. **A custom optimal-parse DEFLATE** — a hash-chain LZ77 matcher (20-bit
   multiplicative hash, chain depth 512, a long-enough match stops the
   search, a stall limit cuts fruitless walks), three shortest-path passes
   over 128 KB blocks (each priced at the previous pass's dynamic Huffman
   lengths), and a package-merge length-limited Huffman coder (max 15
   bits, max 7 for the code-length alphabet). Each block is emitted
   dynamic or fixed, whichever is cheaper. Node zlib level 9 (and level 9
   filtered) is kept as a safety net: whichever stream is smaller wins.

Every search is bounded by the amount of work, never by the clock, so the
two executions the grader runs always write the same bytes.

## Results (kit practice set, 8 images)

| | bytes | score |
|---|---|---|
| This entry (round 3) | 542,460 | **716,705** |
| Round 2 | 543,356 | 713,943 |
| Round 1 (timed out on the grade run) | 529,928 | 730,386 |
| make.fun scale compressor | 582,079 | 666,667 |
| House baseline (fixed-paeth 1.0.0) | 708,151 | 420,401 |

All 8 outputs decode pixel-exact (including fully transparent pixels'
colour), verified with the kit's scorer/checker. Two runs write
byte-identical outputs. Wall time for the full set of 8 on one CPU:
27.8 s median of 7 runs (limit 60 s; round 1 needed ~42 s and timed out
on the grader). Round 3 also fixes a latent token-decoding edge case at
match distance exactly 32768. Repo size: ~41 KB (limit 1 MiB).

## Run

```sh
node main.ts            # reads /input/<id>/image.png, writes /output/<id>/image.png
```

`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the input/output roots.
