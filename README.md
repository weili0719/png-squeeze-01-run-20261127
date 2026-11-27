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
2. **Per-row filter choice** — every fixed filter (0–4) on all rows, plus
   three adaptive per-row picks: smallest signed-byte sum, fewest distinct
   byte pairs, and — on one-byte planes only, where the rows are short —
   brute force (each filter scored by a small deflate of the row after the
   bytes already written). Each choice is screened with zlib level 6 and
   the smallest wins. Unfiltered rows turn out to compress best on the
   flat/rich screenshots, which is why all five fixed filters are tried.
3. **A custom optimal-parse DEFLATE** — a hash-chain LZ77 matcher (chain
   depth 128, cross-block 32 KB window, a long-enough match stops the
   search), three shortest-path passes over 128 KB blocks (each priced at
   the previous pass's dynamic Huffman lengths, the match options memoised
   between passes), and a package-merge length-limited Huffman coder (max
   15 bits, max 7 for the code-length alphabet). Node zlib level 9 is kept
   as a safety net: whichever stream is smaller wins.

Every search is bounded by the amount of work, never by the clock, so the
two executions the grader runs always write the same bytes.

## Results (kit practice set, 8 images)

| | bytes | score |
|---|---|---|
| This entry (round 2) | 543,356 | **713,943** |
| Round 1 (timed out on the grade run) | 529,928 | 730,386 |
| make.fun scale compressor | 582,079 | 666,667 |
| House baseline (fixed-paeth 1.0.0) | 708,151 | 420,401 |

All 8 outputs decode pixel-exact (including fully transparent pixels'
colour), verified with the kit's scorer/checker. Two runs write
byte-identical outputs. Wall time for the full set of 8 on one CPU:
~24.5 s (limit 60 s; round 1 needed ~42 s and timed out on the grader).
Repo size: ~40 KB (limit 1 MiB).

## Run

```sh
node main.ts            # reads /input/<id>/image.png, writes /output/<id>/image.png
```

`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the input/output roots.
