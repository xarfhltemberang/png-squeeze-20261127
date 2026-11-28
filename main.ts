// png-squeeze: lossless PNG re-encoder for 1280x720 RGBA screenshots.
// Strategy: reduce colour type where possible (palette / grey / grey+alpha /
// RGB / RGBA, with strictly dominated forms pruned before screening), pick
// per-row filters by a small search (fixed filters + min-sum / pair-count
// heuristics, ranked by a level-6 zlib run), then compress the filtered data
// with the best of (a) zlib level-9 default, (b) zlib level-9 filtered
// strategy, (c) an optimal-parsing LZ77 + Huffman deflate written from
// scratch (zopfli-style dynamic programming with a bounded hash chain) —
// but only when the zlib result is large enough (> 80 KB) for the optimal
// parser to plausibly win; on smaller outputs it loses to zlib and costs
// seconds. Deterministic: no randomness, no time-based decisions, fixed
// work budgets. Revision note (round 2): round 1 ran the optimal parser on
// every image and a per-row zlib brute-force filter search, taking ~42 s on
// 1 CPU and timing out on the grader's 60 s wall; this revision cuts both
// (practice: ~14 s, score ~713k vs 715k).
//
// Usage: node main.ts   (reads /input/i001..i008/image.png, writes
// /output/<id>/image.png). All paths are relative to the working directory
// the grader runs us from; we also honour INPUT_DIR / OUTPUT_DIR env vars.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { inflateSync, deflateSync } from 'node:zlib';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
// Cap the V8 heap so the process stays well inside the grader's 512 MiB
// container: without this, V8 lets the heap grow past 400 MiB on allocation
// churn even though the live set fits in ~256 MiB.
setFlagsFromString('--max-old-space-size=256');

// ---------------------------------------------------------------- CRC32
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Uint8Array, off = 0, len = buf.length - off): number {
  let c = 0xffffffff;
  for (let i = off; i < off + len; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 4 + data.length));
  return out;
}

// ---------------------------------------------------------------- PNG decode
// Decodes an 8-bit non-interlaced PNG to RGBA (4 bytes/px). Handles colour
// types 0, 2, 3, 4, 6 and PLTE / tRNS.
interface Decoded { width: number; height: number; rgba: Uint8Array; }
function decodePng(buf: Uint8Array): Decoded {
  let off = 8;
  let width = 0, height = 0, bitDepth = 8, colourType = 6;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (off + 8 <= buf.length) {
    const len = new DataView(buf.buffer, buf.byteOffset + off, 4).getUint32(0);
    const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.length);
      width = dv.getUint32(0); height = dv.getUint32(4);
      bitDepth = data[8]; colourType = data[9];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('only bit depth 8 supported, got ' + bitDepth);
  // concatenate IDAT and inflate
  let total = 0;
  for (const p of idat) total += p.length;
  const comp = new Uint8Array(total);
  let o = 0;
  for (const p of idat) { comp.set(p, o); o += p.length; }
  const raw = inflateSync(comp);
  const channels = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  let rp = 0;
  let prevRaw: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    const row = raw.subarray(rp, rp + stride);
    rp += stride;
    // unfilter into `cur` (native channels); prevRaw is the previous row.
    const cur = new Uint8Array(stride);
    cur.set(row);
    if (f === 1) {
      for (let x = channels; x < stride; x++) cur[x] = (cur[x] + cur[x - channels]) & 0xff;
    } else if (f === 2) {
      if (prevRaw) for (let x = 0; x < stride; x++) cur[x] = (cur[x] + prevRaw[x]) & 0xff;
    } else if (f === 3) {
      for (let x = 0; x < stride; x++) {
        const a = x >= channels ? cur[x - channels] : 0;
        const b = prevRaw ? prevRaw[x] : 0;
        cur[x] = (cur[x] + ((a + b) >> 1)) & 0xff;
      }
    } else if (f === 4) {
      for (let x = 0; x < stride; x++) {
        const a = x >= channels ? cur[x - channels] : 0;
        const b = prevRaw ? prevRaw[x] : 0;
        const c = x >= channels && prevRaw ? prevRaw[x - channels] : 0;
        cur[x] = (cur[x] + paeth(a, b, c)) & 0xff;
      }
    }
    prevRaw = cur;
    // convert this native row to RGBA
    const dst = y * width * 4;
    if (colourType === 6) {
      rgba.set(cur, dst);
    } else if (colourType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[dst + x * 4] = cur[x * 3];
        rgba[dst + x * 4 + 1] = cur[x * 3 + 1];
        rgba[dst + x * 4 + 2] = cur[x * 3 + 2];
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = cur[x];
        rgba[dst + x * 4] = g; rgba[dst + x * 4 + 1] = g; rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0; x < width; x++) {
        const g = cur[x * 2];
        rgba[dst + x * 4] = g; rgba[dst + x * 4 + 1] = g; rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = cur[x * 2 + 1];
      }
    } else if (colourType === 3) {
      for (let x = 0; x < width; x++) {
        const idx = cur[x] * 3;
        rgba[dst + x * 4] = plte![idx];
        rgba[dst + x * 4 + 1] = plte![idx + 1];
        rgba[dst + x * 4 + 2] = plte![idx + 2];
        rgba[dst + x * 4 + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
      }
    }
  }
  return { width, height, rgba };
}
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// ---------------------------------------------------------------- colour forms
// A form is one lossless colour-type reduction of the RGBA image.
interface Form {
  colourType: number; bpp: number;
  samples: Uint8Array; // native channels, row-major, no filter bytes
  plte: Uint8Array | null; trns: Uint8Array | null;
}
function analyse(rgba: Uint8Array): { allOpaque: boolean; allGrey: boolean; uniq: Map<number, number> } {
  let allOpaque = true, allGrey = true;
  const uniq = new Map<number, number>();
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (uniq.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!uniq.has(key)) uniq.set(key, uniq.size);
    }
  }
  return { allOpaque, allGrey, uniq };
}
function buildForms(rgba: Uint8Array, width: number, height: number): Form[] {
  const { allOpaque, allGrey, uniq } = analyse(rgba);
  const n = width * height;
  const forms: Form[] = [];
  // Only build forms that can win. A dominated form costs a full screen
  // trial (filter + level-6 deflate) and never wins:
  // - grey + opaque: 1-byte grey data dominates palette (arbitrary index
  //   order filters worse), RGB and RGBA (3-4x the bytes, same pixels).
  // - grey + alpha: grey+alpha dominates RGBA; palette stays only when the
  //   image has few enough colours to be palette-able at all.
  // - opaque, not grey: RGB dominates RGBA (the alpha channel would be all
  //   255s); palette stays when available.
  // - alpha, not grey: RGBA is the only full-colour form; palette stays
  //   when available.
  if (allGrey && allOpaque) {
    const s = new Uint8Array(n);
    for (let i = 0, p = 0; i < rgba.length; i += 4, p++) s[p] = rgba[i];
    forms.push({ colourType: 0, bpp: 1, samples: s, plte: null, trns: null });
    return forms;
  }
  if (allGrey) {
    const s = new Uint8Array(n * 2);
    for (let i = 0, p = 0; i < rgba.length; i += 4, p += 2) { s[p] = rgba[i]; s[p + 1] = rgba[i + 3]; }
    forms.push({ colourType: 4, bpp: 2, samples: s, plte: null, trns: null });
  } else if (allOpaque) {
    const s = new Uint8Array(n * 3);
    for (let i = 0, p = 0; i < rgba.length; i += 4, p += 3) {
      s[p] = rgba[i]; s[p + 1] = rgba[i + 1]; s[p + 2] = rgba[i + 2];
    }
    forms.push({ colourType: 2, bpp: 3, samples: s, plte: null, trns: null });
  } else {
    forms.push({ colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null });
  }
  if (uniq.size <= 256) {
    // palette: PLTE holds RGB, tRNS holds alpha when any entry is translucent
    const plte = new Uint8Array(uniq.size * 3);
    const trns = new Uint8Array(uniq.size);
    let needTrns = false;
    for (const [key, idx] of uniq) {
      plte[idx * 3] = (key >>> 24) & 0xff;
      plte[idx * 3 + 1] = (key >>> 16) & 0xff;
      plte[idx * 3 + 2] = (key >>> 8) & 0xff;
      trns[idx] = key & 0xff;
      if ((key & 0xff) !== 255) needTrns = true;
    }
    const s = new Uint8Array(n);
    for (let i = 0, p = 0; i < rgba.length; i += 4, p++) {
      const key = (rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3];
      s[p] = uniq.get(key)!;
    }
    forms.push({ colourType: 3, bpp: 1, samples: s, plte, trns: needTrns ? trns : null });
  }
  return forms;
}

// ---------------------------------------------------------------- row filtering
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let x = 0; x < n; x++) out[x] = (cur[x] - (x >= bpp ? cur[x - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    for (let x = 0; x < n; x++) out[x] = (cur[x] - (prev ? prev[x] : 0)) & 0xff;
  } else if (type === 3) {
    for (let x = 0; x < n; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      out[x] = (cur[x] - ((a + b) >> 1)) & 0xff;
    }
  } else {
    for (let x = 0; x < n; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = x >= bpp && prev ? prev[x - bpp] : 0;
      out[x] = (cur[x] - paeth(a, b, c)) & 0xff;
    }
  }
}
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function pairsOf(row: Uint8Array): number {
  // distinct adjacent-byte pairs (a cheap proxy for compressibility)
  const seen = new Set<number>();
  for (let i = 0; i + 1 < row.length; i++) seen.add((row[i] << 8) | row[i + 1]);
  return seen.size;
}
// Filter the whole image under one choice. `choice` is a fixed filter type
// (0..4) for every row, or 'minsum' / 'pairs' (per-row selection).
// Writes into `out` (exactly height x (stride+1) bytes) when given, so the
// screen can reuse one buffer across trials instead of allocating a fresh
// 3.7 MiB filtered copy per choice (that churn pushed RSS toward 420 MiB).
function filterImage(samples: Uint8Array, width: number, height: number, bpp: number, choice: number | string, out?: Uint8Array): Uint8Array {
  const stride = width * bpp;
  out = out || new Uint8Array(height * (stride + 1));
  const trialRows: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trialRows.push(new Uint8Array(stride));
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      out[at] = choice;
      filterRow(choice, cur, prev, bpp, out.subarray(at + 1, at + 1 + stride));
    } else {
      let bestType = 0, bestCost = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trialRows[t]);
        const cost = choice === 'minsum' ? signedSum(trialRows[t]) : pairsOf(trialRows[t]);
        if (cost < bestCost || (cost === bestCost && t < bestType)) { bestCost = cost; bestType = t; }
      }
      out[at] = bestType;
      out.set(trialRows[bestType], at + 1);
    }
    prev = cur;
  }
  return out;
}
// Extra bytes a form's PLTE / tRNS chunks add to the file (12 bytes overhead
// each plus the payload), so the screen compares total file sizes.
function formOverhead(form: Form): number {
  let o = 0;
  if (form.plte) o += 12 + form.plte.length;
  if (form.trns) o += 12 + form.trns.length;
  return o;
}
// Screen: for each form, try the fixed filters and the per-row heuristics at
// zlib level 6 and return the winning form, filter choice and filtered data.
// One scratch buffer is reused across trials (a loser's buffer is overwritten
// by the next trial; the winner's is kept), so the screen does not allocate a
// fresh multi-MiB filtered copy per choice. (A per-row zlib brute-force filter
// search was tried and dropped: it cost ~0.5 s per image and won ~0 bytes.)
function screenImage(rgba: Uint8Array, width: number, height: number): { form: Form; choice: number | string; data: Uint8Array } {
  const tScreen0 = Date.now();
  const forms = buildForms(rgba, width, height);
  let spare: Uint8Array | null = null; // a buffer safe to overwrite
  let best: { form: Form; choice: number | string; data: Uint8Array; size: number } | null = null;
  const fixedChoices: (number | string)[] = [0, 1, 2, 4, 'minsum', 'pairs'];
  let msFixed = 0;
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    for (const choice of fixedChoices) {
      const t0 = Date.now();
      const buf = spare && spare.length === size ? spare : new Uint8Array(size);
      spare = null; // `buf` is now in use by this trial
      const data = filterImage(form.samples, width, height, form.bpp, choice, buf);
      const sz = deflateSync(data, { level: 6 }).length + formOverhead(form);
      msFixed += Date.now() - t0;
      if (!best || sz < best.size) {
        // This trial wins: the old winner's buffer becomes the spare.
        if (best) spare = best.data;
        best = { form, choice, data, size: sz };
      } else {
        // This trial loses: its buffer becomes the spare for the next trial.
        spare = data;
      }
    }
  }
  if (PROFILE) console.error(`  [screen] forms=${forms.length} fixed=${msFixed}ms total=${Date.now() - tScreen0}ms`);
  return { form: best!.form, choice: best!.choice, data: best!.data };
}

// ---------------------------------------------------------------- optimal deflate
// An optimal-parsing LZ77 + Huffman deflate, written from scratch (zopfli-style):
// dynamic programming over match/literal choices with a hash-chain match finder,
// length-limited Huffman codes, and a fixed work budget (bounded chain, one
// refinement iteration) so runtime stays deterministic and inside the 60 s wall.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSymbol(len: number): number {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distSymbol(dist: number): number {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}
// Length-limited Huffman code lengths: optimal tree via a plain heap, then a
// clamp/overflow fix on the length histogram and reassignment by frequency.
function huffmanLengths(freq: Uint32Array, maxBits = 15): Uint8Array {
  const n = freq.length;
  const active: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) active.push(i);
  if (active.length === 0) return new Uint8Array(n);
  if (active.length === 1) { const out = new Uint8Array(n); out[active[0]] = 1; return out; }
  const heap: any[] = [];
  const cmp = (a: any, b: any) => (a.w - b.w) || (a.depth - b.depth);
  const push = (nd: any) => { heap.push(nd); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (cmp(heap[p], heap[i]) <= 0) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = (): any => {
    const top = heap[0], last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && cmp(heap[l], heap[m]) < 0) m = l;
        if (r < heap.length && cmp(heap[r], heap[m]) < 0) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  for (const s of active) push({ w: freq[s], depth: 0, sym: s, left: null, right: null });
  while (heap.length > 1) {
    const a = pop(), b = pop();
    push({ w: a.w + b.w, depth: Math.max(a.depth, b.depth) + 1, sym: -1, left: a, right: b });
  }
  const root = pop();
  const lengths = new Uint8Array(n);
  const walk = (nd: any, d: number) => {
    if (nd.sym >= 0) { lengths[nd.sym] = d; return; }
    walk(nd.left, d + 1);
    walk(nd.right, d + 1);
  };
  walk(root, 0);
  for (const s of active) if (lengths[s] === 0) lengths[s] = 1;
  let maxLen = 0;
  for (const s of active) if (lengths[s] > maxLen) maxLen = lengths[s];
  if (maxLen <= maxBits) return lengths;
  const blCount = new Uint32Array(maxBits + 1);
  let overflow = 0;
  for (const s of active) {
    if (lengths[s] > maxBits) { blCount[maxBits]++; overflow++; }
    else blCount[lengths[s]]++;
  }
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0) break;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  }
  const byFreq = [...active].sort((a, b) => freq[b] - freq[a] || a - b);
  const out = new Uint8Array(n);
  let k = 0;
  for (let b = 1; b <= maxBits; b++) {
    for (let j = 0; j < blCount[b] && k < byFreq.length; j++) out[byFreq[k++]] = b;
  }
  while (k < byFreq.length) out[byFreq[k++]] = maxBits;
  return out;
}
function canonicalCodes(lengths: Uint8Array): Uint32Array {
  const n = lengths.length;
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Uint32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const codes = new Uint32Array(n);
  let code = 0;
  const next = new Uint32Array(maxLen + 2);
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  for (let i = 0; i < n; i++) if (lengths[i] > 0) codes[i] = next[lengths[i]]++;
  return codes;
}
class BitWriter {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  write(code: number, len: number): void {
    this.acc |= (code & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  writeReversed(code: number, len: number): void {
    let r = 0;
    for (let i = 0; i < len; i++) { r = (r << 1) | ((code >> i) & 1); }
    this.write(r, len);
  }
  align(): void {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
  }
  result(): Uint8Array { return Uint8Array.from(this.bytes); }
}
function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// 8-gram hash (Fibonacci mixing): selective, so recent candidates are usually
// the long matches we want.
function hash4(d: Uint8Array, i: number): number {
  const a = (d[i] << 24) ^ (d[i + 1] << 16) ^ (d[i + 2] << 8) ^ d[i + 3];
  const b = (d[i + 4] << 24) ^ (d[i + 5] << 16) ^ (d[i + 6] << 8) ^ d[i + 7];
  return ((Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b)) >>> 12) & 0xfffff;
}
interface Token { lit?: number; len?: number; dist?: number; }
// Parse one block with the given cost tables; returns tokens + frequencies.
// `scratch` holds reusable typed arrays (sized for the largest block) so the
// parse does not churn the heap with a fresh 4 MiB hash table per block — the
// grader's container has only 512 MiB and repeated allocation was pushing
// peak RSS toward that limit.
interface ParseScratch {
  head: Int32Array; prev: Int32Array;
  costs: Float64Array; choiceLen: Int16Array; choiceDist: Int32Array;
}
function makeScratch(blockSize: number): ParseScratch {
  return {
    head: new Int32Array(1 << 20),
    prev: new Int32Array(blockSize),
    costs: new Float64Array(blockSize + 1),
    choiceLen: new Int16Array(blockSize + 1),
    choiceDist: new Int32Array(blockSize + 1),
  };
}
function parseBlock(d: Uint8Array, start: number, end: number, litCost: Float64Array, lenCostArr: Float64Array, distCostArr: Float64Array, maxChain: number, scratch: ParseScratch): { tokens: Token[]; freqLit: Uint32Array; freqDist: Uint32Array } {
  const n = end - start;
  const costs = scratch.costs;
  costs.fill(Infinity, 0, n + 1);
  costs[0] = 0;
  const choiceLen = scratch.choiceLen;
  const choiceDist = scratch.choiceDist;
  choiceLen.fill(0, 0, n + 1);
  const head = scratch.head;
  head.fill(-1);
  const prev = scratch.prev;
  const MAXLEN = 258;
  for (let i = 0; i < n; i++) {
    const pos = start + i;
    const ci = costs[i];
    if (i + 8 <= n) {
      const h = hash4(d, pos);
      if (ci !== Infinity) {
        // Match finding, inlined (no per-call allocations: the old
        // longestMatch built two objects + an array per position, which
        // was the bulk of the parse cost on 30M positions). The longest
        // match in each distance bucket: a far 258-match can cost ~18
        // bits in distance extra bits while a close 100-match costs ~12,
        // so the DP needs the close option too.
        const limit = pos > 32768 ? pos - 32768 : 0;
        const maxPossible = Math.min(MAXLEN, end - pos);
        let b0len = 0, b0dist = 0, b1len = 0, b1dist = 0;
        let cand = head[h];
        let chain = 0;
        let bestLen = 0;
        while (cand >= limit && chain < maxChain) {
          chain++;
          if (d[cand + bestLen] === d[pos + bestLen]) {
            let l = 0;
            while (l < maxPossible && d[cand + l] === d[pos + l]) l++;
            if (l >= 8) {
              const dist = pos - cand;
              if (dist < 2048) {
                if (l > b0len || (l === b0len && dist < b0dist)) { b0len = l; b0dist = dist; }
              } else {
                if (l > b1len || (l === b1len && dist < b1dist)) { b1len = l; b1dist = dist; }
              }
              if (l > bestLen) {
                bestLen = l;
                if (l >= maxPossible) break;
              }
              if (bestLen >= 128) break;
              if (b0len >= 32 && b1len >= 32) break;
            }
          }
          const nxt = prev[cand - start];
          cand = nxt < 0 ? -1 : nxt + start;
        }
        // DP over the (at most two) bucket-best matches.
        for (let b = 0; b < 2; b++) {
          const L = b === 0 ? b0len : b1len;
          if (L < 8) continue;
          const dist = b === 0 ? b0dist : b1dist;
          const ds = distSymbol(dist);
          const dc = distCostArr[ds] + DIST_EXTRA[ds];
          for (let s = 0; s < 29; s++) {
            if (LEN_BASE[s] > L) break;
            const l = Math.min(L, s === 28 ? 258 : LEN_BASE[s + 1] - 1);
            if (l < LEN_BASE[s]) continue;
            const c = ci + lenCostArr[s] + LEN_EXTRA[s] + dc;
            if (c < costs[i + l]) { costs[i + l] = c; choiceLen[i + l] = l; choiceDist[i + l] = dist; }
          }
        }
      }
      prev[i] = head[h] < 0 ? -1 : head[h] - start;
      head[h] = pos;
    }
    if (ci !== Infinity) {
      const lc = ci + litCost[d[pos]];
      if (lc < costs[i + 1]) { costs[i + 1] = lc; choiceLen[i + 1] = 0; }
    }
  }
  const tokens: Token[] = [];
  let i = n;
  const freqLit = new Uint32Array(288);
  const freqDist = new Uint32Array(30);
  while (i > 0) {
    const l = choiceLen[i];
    if (l === 0) {
      tokens.push({ lit: d[start + i - 1] });
      freqLit[d[start + i - 1]]++;
      i -= 1;
    } else {
      const dist = choiceDist[i];
      tokens.push({ len: l, dist });
      freqLit[257 + lenSymbol(l)]++;
      freqDist[distSymbol(dist)]++;
      i -= l;
    }
  }
  tokens.reverse();
  freqLit[256] = 1;
  return { tokens, freqLit, freqDist };
}
function emitBlock(bw: BitWriter, tokens: Token[], litLen: Uint8Array, litCode: Uint32Array, distLen: Uint8Array, distCode: Uint32Array, isLast: boolean): void {
  const litSyms: number[] = [];
  const distSyms: number[] = [];
  for (let i = 0; i < 288; i++) if (litLen[i] > 0) litSyms.push(i);
  for (let i = 0; i < 30; i++) if (distLen[i] > 0) distSyms.push(i);
  const hlit = (litSyms.length ? litSyms[litSyms.length - 1] : 0) + 1 - 257;
  const hdist = (distSyms.length ? distSyms[distSyms.length - 1] : 0) + 1 - 1;
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  const clLens = new Uint8Array(19);
  const clFreq = new Uint32Array(19);
  const allLens: number[] = [];
  for (let i = 0; i < 257 + hlit; i++) allLens.push(litLen[i]);
  for (let i = 0; i < 1 + hdist; i++) allLens.push(distLen[i]);
  const seq: { sym: number; extra?: number; bits?: number }[] = [];
  let idx = 0;
  while (idx < allLens.length) {
    const v = allLens[idx];
    if (v === 0) {
      let run = 0;
      while (idx + run < allLens.length && allLens[idx + run] === 0) run++;
      while (run >= 11) { const take = Math.min(run, 138); seq.push({ sym: 18, extra: take - 11, bits: 7 }); run -= take; idx += take; }
      if (run >= 3) { seq.push({ sym: 17, extra: run - 3, bits: 3 }); idx += run; run = 0; }
      else { while (run-- > 0) { seq.push({ sym: 0 }); idx++; } }
    } else {
      seq.push({ sym: v });
      idx++;
      let run = 0;
      while (idx + run < allLens.length && allLens[idx + run] === v) run++;
      while (run >= 3) { const take = Math.min(run, 6); seq.push({ sym: 16, extra: take - 3, bits: 2 }); run -= take; idx += take; }
    }
  }
  for (const s of seq) clFreq[s.sym]++;
  const clLenArr = huffmanLengths(clFreq, 7);
  for (let i = 0; i < 19; i++) clLens[i] = clLenArr[i];
  const clCode = canonicalCodes(clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[ORDER[hclen - 1]] === 0) hclen--;
  bw.write(isLast ? 1 : 0, 1);
  bw.write(2, 2);
  bw.write(hlit, 5);
  bw.write(hdist, 5);
  bw.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.write(clLens[ORDER[i]], 3);
  for (const s of seq) {
    bw.writeReversed(clCode[s.sym], clLens[s.sym]);
    if (s.bits) bw.write(s.extra!, s.bits);
  }
  for (const t of tokens) {
    if (t.lit !== undefined) {
      bw.writeReversed(litCode[t.lit], litLen[t.lit]);
    } else {
      const s = lenSymbol(t.len!);
      bw.writeReversed(litCode[257 + s], litLen[257 + s]);
      if (LEN_EXTRA[s]) bw.write(t.len! - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = distSymbol(t.dist!);
      bw.writeReversed(distCode[ds], distLen[ds]);
      if (DIST_EXTRA[ds]) bw.write(t.dist! - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeReversed(litCode[256], litLen[256]);
}
function emitStaticBlock(bw: BitWriter, tokens: Token[], isLast: boolean): void {
  const litCode = canonicalCodes(FIXED_LIT_LEN);
  const distCode = canonicalCodes(FIXED_DIST_LEN);
  bw.write(isLast ? 1 : 0, 1);
  bw.write(1, 2);
  for (const t of tokens) {
    if (t.lit !== undefined) {
      bw.writeReversed(litCode[t.lit], FIXED_LIT_LEN[t.lit]);
    } else {
      const s = lenSymbol(t.len!);
      bw.writeReversed(litCode[257 + s], FIXED_LIT_LEN[257 + s]);
      if (LEN_EXTRA[s]) bw.write(t.len! - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = distSymbol(t.dist!);
      bw.writeReversed(distCode[ds], FIXED_DIST_LEN[ds]);
      if (DIST_EXTRA[ds]) bw.write(t.dist! - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeReversed(litCode[256], FIXED_LIT_LEN[256]);
}
function fixedCosts(): { litCost: Float64Array; lenCost: Float64Array; distCost: Float64Array } {
  const litCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = FIXED_LIT_LEN[i];
  const lenCost = new Float64Array(29);
  for (let s = 0; s < 29; s++) lenCost[s] = FIXED_LIT_LEN[257 + s];
  const distCost = new Float64Array(30).fill(5);
  return { litCost, lenCost, distCost };
}
function costsFromLengths(litLen: Uint8Array, distLen: Uint8Array): { litCost: Float64Array; lenCost: Float64Array; distCost: Float64Array } {
  const litCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i] || 15;
  const lenCost = new Float64Array(29);
  for (let s = 0; s < 29; s++) lenCost[s] = litLen[257 + s] || 15;
  const distCost = new Float64Array(30);
  for (let i = 0; i < 30; i++) distCost[i] = distLen[i] || 15;
  return { litCost, lenCost, distCost };
}
interface BestBlock { bytes: number; tokens: Token[]; litLen?: Uint8Array; distLen?: Uint8Array; kind: string; }
function compressBlock(d: Uint8Array, start: number, end: number, opts: { maxChain: number; iterations: number; skipStatic?: boolean }, scratch: ParseScratch): BestBlock | null {
  const { maxChain, iterations, skipStatic = true } = opts;
  let costs = fixedCosts();
  let best: BestBlock | null = null;
  for (let it = 0; it <= iterations; it++) {
    const { tokens, freqLit, freqDist } = parseBlock(d, start, end, costs.litCost, costs.lenCost, costs.distCost, maxChain, scratch);
    const litLen = huffmanLengths(freqLit, 15);
    const distLen = huffmanLengths(freqDist, 15);
    let ok = true;
    for (let i = 0; i < 288; i++) if (freqLit[i] > 0 && (litLen[i] === 0 || litLen[i] > 15)) ok = false;
    for (let i = 0; i < 30; i++) if (freqDist[i] > 0 && (distLen[i] === 0 || distLen[i] > 15)) ok = false;
    if (!ok) break;
    const bw = new BitWriter();
    emitBlock(bw, tokens, litLen, canonicalCodes(litLen), distLen, canonicalCodes(distLen), true);
    const dynBytes = bw.bytes.length + (bw.nbits > 0 ? 1 : 0);
    if (best === null || dynBytes < best.bytes) best = { bytes: dynBytes, tokens, litLen, distLen, kind: 'dynamic' };
    costs = costsFromLengths(litLen, distLen);
  }
  // Static-Huffman re-parse is only worth it for near-uniform token streams;
  // screenshots are skewed, so dynamic wins — skip it by default.
  if (!skipStatic) {
    const { tokens } = parseBlock(d, start, end, costs.litCost, costs.lenCost, costs.distCost, maxChain, scratch);
    const bw = new BitWriter();
    emitStaticBlock(bw, tokens, true);
    const staticBytes = bw.bytes.length + (bw.nbits > 0 ? 1 : 0);
    if (best === null || staticBytes < best.bytes) best = { bytes: staticBytes, tokens, kind: 'static' };
  }
  return best;
}
// Optimal-parsing deflate of a whole buffer; returns a complete zlib stream.
// All blocks share ONE bit writer: deflate blocks are not byte-aligned (only
// stored blocks are), so aligning between blocks would corrupt the stream.
function deflateOptimal(data: Uint8Array, opts: { maxChain?: number; iterations?: number; blockSize?: number } = {}): Uint8Array {
  const { maxChain = 32, iterations = 1, blockSize = 262144 } = opts;
  const blocks: [number, number][] = [];
  for (let s = 0; s < data.length; s += blockSize) blocks.push([s, Math.min(data.length, s + blockSize)]);
  if (blocks.length === 0) blocks.push([0, 0]);
  const bw = new BitWriter();
  const scratch = makeScratch(blockSize);
  for (let b = 0; b < blocks.length; b++) {
    const [s, e] = blocks[b];
    const best = compressBlock(data, s, e, { maxChain, iterations }, scratch);
    const isLast = b === blocks.length - 1;
    if (best!.kind === 'dynamic') {
      emitBlock(bw, best!.tokens, best!.litLen!, canonicalCodes(best!.litLen!), best!.distLen!, canonicalCodes(best!.distLen!), isLast);
    } else {
      emitStaticBlock(bw, best!.tokens, isLast);
    }
  }
  bw.align();
  const body = bw.result();
  const res = new Uint8Array(2 + body.length + 4);
  res[0] = 0x78; res[1] = 0x9c;
  res.set(body, 2);
  const ad = adler32(data);
  const at = 2 + body.length;
  res[at] = (ad >>> 24) & 0xff; res[at + 1] = (ad >>> 16) & 0xff; res[at + 2] = (ad >>> 8) & 0xff; res[at + 3] = ad & 0xff;
  return res;
}

// ---------------------------------------------------------------- PNG encode
function encodePng(form: Form, width: number, height: number, idat: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = form.colourType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const parts: Uint8Array[] = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
  ];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
// ---------------------------------------------------------------- one image
// Compress one image's filtered data with the best of: zlib level-9 default,
// zlib level-9 filtered strategy, and the optimal-parsing deflate.
function bestDeflate(data: Uint8Array): Uint8Array {
  const t0 = Date.now();
  const zDef = deflateSync(data, { level: 9, memLevel: 9 });
  const t1 = Date.now();
  const zFilt = deflateSync(data, { level: 9, memLevel: 9, strategy: 1 });
  const t2 = Date.now();
  let best = zDef.length <= zFilt.length ? zDef : zFilt;
  // The optimal parser only beats zlib level 9 on large, complex outputs:
  // on the practice set it won on the three images whose zlib output topped
  // ~100 KB (saving 2-12 KB each) and lost on every smaller one (by up to
  // 8 KB). It costs ~1-4.5 s per image, so run it only when the zlib result
  // is big enough for it to plausibly win. The gate is purely a function of
  // the data (never of wall time), so output stays deterministic.
  if (best.length > 80000) {
    const opt = deflateOptimal(data, { maxChain: 8, iterations: 1, blockSize: 262144 });
    const t3 = Date.now();
    if (opt.length < best.length) best = opt;
    if (PROFILE) console.error(`  [deflate] z9=${t1 - t0}ms z9f=${t2 - t1}ms opt=${t3 - t2}ms sizes z9=${zDef.length} z9f=${zFilt.length} opt=${opt.length} win=${best === opt ? 'opt' : best === zDef ? 'z9' : 'z9f'}`);
  } else if (PROFILE) {
    console.error(`  [deflate] z9=${t1 - t0}ms z9f=${t2 - t1}ms opt=SKIPPED(small) sizes z9=${zDef.length} z9f=${zFilt.length} win=${best === zDef ? 'z9' : 'z9f'}`);
  }
  return best;
}
function processImage(id: string, inputDir: string, outputDir: string): number {
  const tStart = Date.now();
  const inPath = join(inputDir, id, 'image.png');
  const buf = readFileSync(inPath);
  const { width, height, rgba } = decodePng(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  const tDecode = Date.now();
  const { form, choice, data } = screenImage(rgba, width, height);
  const tScreen = Date.now();
  const idat = bestDeflate(data);
  const tDeflate = Date.now();
  const png = encodePng(form, width, height, idat);
  const outDir = join(outputDir, id);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'image.png'), png);
  if (PROFILE) {
    console.error(`  [profile] ${id}: decode ${tDecode - tStart}ms screen ${tScreen - tDecode}ms deflate ${tDeflate - tScreen}ms encode ${Date.now() - tDeflate}ms form=${form.colourType} choice=${choice}`);
  }
  return png.length;
}
// ---------------------------------------------------------------- main
const IDS = ['i001', 'i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'];
// PROFILE=1 prints per-phase timings to stderr (off by default; the grader
// never sets it, so grading output is unchanged).
const PROFILE = process.env.PNG_SQUEEZE_PROFILE === '1';
function main(): void {
  // The grader mounts the set at /input and takes answers from /output.
  // grade-local --driver process instead passes the mounts through
  // MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR; INPUT_DIR / OUTPUT_DIR are a
  // manual override for local runs. Defaults are the grader's paths.
  const inputDir = process.env.MAKEFUN_INPUT_DIR || process.env.INPUT_DIR || '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || process.env.OUTPUT_DIR || '/output';
  const t0 = Date.now();
  let total = 0;
  for (const id of IDS) {
    const bytes = processImage(id, inputDir, outputDir);
    total += bytes;
    console.error(`${id}: ${bytes} bytes (${((Date.now() - t0) / 1000).toFixed(1)}s elapsed)`);
  }
  console.error(`done: ${total} bytes total in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}
main();
