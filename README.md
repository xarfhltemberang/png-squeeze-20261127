# png-squeeze — lossless PNG re-encoder

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/xarfhltemberang/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/xarfhltemberang/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A make.fun `png-squeeze-01-run-20261127` bounty entry: a lossless PNG
re-encoder for 1280×720 RGBA screenshots, written from scratch in a single
`main.ts` (Node 22, erasable TypeScript, no dependencies, no network).

## Method

1. **Colour-type reduction.** Each screenshot is reduced to the smallest
   colour type that holds it exactly: palette (≤256 colours, with tRNS when
   any entry is translucent), grey, grey+alpha, RGB, or RGBA. Strictly
   dominated forms are pruned before screening (e.g. a grey opaque image
   only tries grey; an opaque image never tries RGBA).
2. **Filter screen.** For each remaining colour type the encoder tries the
   fixed filters (None / Sub / Up / Paeth) and the per-row heuristics
   (minimum-sum, fewest-distinct-pairs), scores each with zlib level 6, and
   keeps the winner. (A per-row zlib brute-force filter search was tried and
   dropped: ~0.5 s per image for ~0 bytes won.)
3. **Deflate.** The filtered data is compressed with the best of zlib
   level 9 (default strategy) and zlib level 9 (filtered strategy), plus an
   optimal-parsing LZ77 + Huffman deflate written from scratch (zopfli-style
   dynamic programming with a bounded 8-gram hash chain, two distance
   buckets, one refinement iteration, 256 KiB blocks) — but the optimal
   parser runs only when the zlib result tops 80 KB: on the practice set it
   beats zlib only on large outputs (saving 2–12 KB each) and loses on every
   smaller one. The smallest stream wins, per image.

Everything is deterministic: fixed work budgets, no clock, no randomness —
two runs produce byte-identical outputs.

## Practice-set results (kit scorer)

| instance | theme | bytes | points |
|---|---|---|---|
| i001 | flat | 12,496 | 718.4 |
| i002 | rich | 52,273 | 700.4 |
| i003 | alpha | 100,996 | 709.3 |
| i004 | grey | 106,913 | 688.4 |
| i005 | flat | 16,553 | 742.2 |
| i006 | rich | 167,590 | 730.4 |
| i007 | alpha | 60,890 | 701.9 |
| i008 | grey | 24,900 | 714.1 |

**Total score 713,132** (mean 713.1/instance), all 8 answered and pixel-exact.
House baseline fixed-paeth 1.0.0 scores 420,399 on the same set; the kit's
reference compressor earns about 760–790/instance. Whole set runs in ~16 s
on 1 CPU (peak ~213 MB) of the 60 s wall / 512 MB limits — round 1 ran the
optimal parser on every image plus a per-row brute-force filter search,
took ~42 s, and timed out on the grader; this revision keeps 713,132 of
round 1's 715,512 points while cutting the wall by ~60%.

## Run

```sh
node main.ts   # reads /input/i001..i008/image.png, writes /output/<id>/image.png
```

## Licence

MIT — see `LICENSE`.
