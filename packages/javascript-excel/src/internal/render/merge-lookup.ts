/**
 * Merged ranges indexed for "which merge covers this cell" in the render
 * model (JSE-96). Rows are grouped in buckets of 64. A merge spanning at
 * most 16 buckets is listed in each bucket it touches, as before. A taller
 * merge is listed only in the buckets it covers in part (at most its first
 * and last), and the run of buckets it covers fully is split into aligned
 * blocks of 2^k buckets (at most two per level), so it is stored a bounded
 * number of times whatever its height: a full-column merge is one entry.
 * Each level keeps disjoint column segments per block, each owned by the
 * first merge (in input order) covering it, in one flat array searched by
 * binary search. Answers are the same as before: the first merge in input
 * order that contains the cell. Up to eight merges are simply scanned.
 */

/** A merge in rows r0..r1 and columns c0..c1: non-negative integers, as `decodeRange` gives. */
export interface MergeBox {
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}

/**
 * @internal Work counters for tests: `placed` counts each merge listed in a
 * bucket or stored in a block and each column segment built; `visited`
 * counts each bucket entry, level and binary-search step a lookup touches
 * (and each merge for a lookup that scans; see `at`).
 */
export const __mergeLookupCounters = { placed: 0, visited: 0 };

/** Rows per bucket. */
const BUCKET = 64;
/** A merge touching at most this many buckets is listed in each of them. */
const LIST_SPAN = 16;
/** Up to this many merges, a lookup scans them all. */
const SCAN_MAX = 8;

/** One level of blocks: segments of four numbers (block, first column, last column, owner), ascending by block then column. */
interface Level {
  k: number;
  segs: Int32Array;
}

export class MergeLookup {
  private readonly merges: readonly MergeBox[];
  /** Merges per bucket, ascending: those touching at most LIST_SPAN buckets, and the partly covered end buckets of taller ones. */
  private readonly buckets = new Map<number, number[]>();
  /** Block levels in use, ascending. */
  private readonly levels: Level[] = [];
  /** First and last row any merge covers (none: Infinity, -1). */
  private readonly minRow: number = Number.POSITIVE_INFINITY;
  private readonly maxRow: number = -1;

  constructor(merges: readonly MergeBox[]) {
    this.merges = merges;
    // A few merges (the usual case) are scanned: cheaper than any index.
    if (merges.length <= SCAN_MAX) return;
    for (const m of merges) {
      if (m.r0 > m.r1 || m.c0 > m.c1) continue;
      if (m.r0 < this.minRow) this.minRow = m.r0;
      if (m.r1 > this.maxRow) this.maxRow = m.r1;
    }
    let height = 0;
    while (2 ** height <= Math.floor(this.maxRow / BUCKET)) height++;

    const counters = __mergeLookupCounters;
    // Per level: pairs of (block, merge index), in merge order.
    const entries: number[][] = [];
    for (let i = 0; i < merges.length; i++) {
      const m = merges[i]!;
      if (m.r0 > m.r1 || m.c0 > m.c1) continue; // covers nothing
      const b0 = Math.floor(m.r0 / BUCKET);
      const b1 = Math.floor(m.r1 / BUCKET);
      if (b1 - b0 < LIST_SPAN) {
        for (let b = b0; b <= b1; b++) this.list(b, i);
        continue;
      }
      // Partly covered end buckets are listed; the fully covered run between them goes to blocks.
      let lo = b0;
      let hi = b1 + 1;
      if (m.r0 % BUCKET !== 0) this.list(lo++, i);
      if ((m.r1 + 1) % BUCKET !== 0) this.list(--hi, i);
      while (lo < hi) {
        // The largest aligned block that starts at lo and fits in lo..hi-1.
        let k = lo === 0 ? height : Math.min(height, 31 - Math.clz32(lo & -lo));
        while (2 ** k > hi - lo) k--;
        (entries[k] ??= []).push(lo / 2 ** k, i);
        counters.placed++;
        lo += 2 ** k;
      }
    }
    for (let k = 0; k < entries.length; k++) {
      const e = entries[k];
      if (e) this.levels.push({ k, segs: this.paintLevel(e) });
    }
  }

  private list(b: number, i: number): void {
    __mergeLookupCounters.placed++;
    const l = this.buckets.get(b);
    if (l) l.push(i);
    else this.buckets.set(b, [i]);
  }

  /** The index of the first merge containing (r, c), or -1. */
  at(r: number, c: number): number {
    // Integer cell coordinates use the index; anything else takes the scan, which answers as before.
    if (this.merges.length <= SCAN_MAX || !Number.isInteger(r) || !Number.isInteger(c)) return this.scan(r, c);
    if (r < this.minRow || r > this.maxRow || c < 0) return -1;
    const b = Math.floor(r / BUCKET);
    let best = -1;
    let visited = 0;
    const list = this.buckets.get(b);
    if (list) {
      const ms = this.merges;
      for (let j = 0; j < list.length; j++) {
        const m = ms[list[j]!]!;
        if (r >= m.r0 && r <= m.r1 && c >= m.c0 && c <= m.c1) {
          best = list[j]!;
          visited += j;
          break;
        }
      }
      visited += best < 0 ? list.length : 1;
    }
    const levels = this.levels;
    for (let v = 0; v < levels.length; v++) {
      const { k, segs } = levels[v]!;
      visited++;
      const id = Math.floor(b / 2 ** k);
      // Last segment at or before (id, c).
      let lo = 0;
      let hi = segs.length >> 2;
      while (lo < hi) {
        visited++;
        const mid = (lo + hi) >> 1;
        const s = segs[mid * 4]!;
        if (s < id || (s === id && segs[mid * 4 + 1]! <= c)) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0 && segs[lo * 4 - 4] === id && segs[lo * 4 - 2]! >= c) {
        const o = segs[lo * 4 - 1]!;
        if (best < 0 || o < best) best = o;
      }
    }
    __mergeLookupCounters.visited += visited;
    return best;
  }

  /**
   * The first merge, in order, that a 64-row bucket list would have answered with: the
   * bucket is `Math.floor(r / 64)` (which throws for a BigInt, as before), then containment.
   */
  private scan(r: number, c: number): number {
    if (Number.isInteger(r) && Number.isInteger(c)) {
      // For integers the bucket test is implied by containment.
      for (let i = 0; i < this.merges.length; i++) {
        const m = this.merges[i]!;
        if (r >= m.r0 && r <= m.r1 && c >= m.c0 && c <= m.c1) {
          __mergeLookupCounters.visited += i + 1;
          return i;
        }
      }
      __mergeLookupCounters.visited += this.merges.length;
      return -1;
    }
    const b = Math.floor(r / BUCKET);
    for (let i = 0; i < this.merges.length; i++) {
      __mergeLookupCounters.visited++;
      const m = this.merges[i]!;
      if (Math.floor(m.r0 / BUCKET) <= b && b <= Math.floor(m.r1 / BUCKET) && r >= m.r0 && r <= m.r1 && c >= m.c0 && c <= m.c1) return i;
    }
    return -1;
  }

  /** The segments of one level from its (block, merge) pairs. */
  private paintLevel(e: number[]): Int32Array {
    const ms = this.merges;
    const n = e.length >> 1;
    const order = new Uint32Array(n);
    for (let j = 0; j < n; j++) order[j] = j;
    order.sort((x, y) => e[x * 2]! - e[y * 2]! || ms[e[x * 2 + 1]!]!.c0 - ms[e[y * 2 + 1]!]!.c0 || e[x * 2 + 1]! - e[y * 2 + 1]!);
    const out: number[] = [];
    for (let j = 0; j < n; ) {
      const id = e[order[j]! * 2]!;
      let end = j;
      while (end < n && e[order[end]! * 2] === id) end++;
      // Merges of this block, by first column.
      let disjoint = true;
      for (let q = j + 1; q < end && disjoint; q++) if (ms[e[order[q]! * 2 + 1]!]!.c0 <= ms[e[order[q - 1]! * 2 + 1]!]!.c1) disjoint = false;
      if (disjoint) {
        for (let q = j; q < end; q++) {
          const i = e[order[q]! * 2 + 1]!;
          out.push(id, ms[i]!.c0, ms[i]!.c1, i);
        }
        __mergeLookupCounters.placed += end - j;
      } else {
        const byStart: number[] = [];
        for (let q = j; q < end; q++) byStart.push(e[order[q]! * 2 + 1]!);
        this.sweep(id, byStart, out);
      }
      j = end;
    }
    return Int32Array.from(out);
  }

  /** Overlapping merges (not valid in a file, but readable): the first merge per column run, by a sweep with a min-heap of merge indexes. */
  private sweep(id: number, byStart: number[], out: number[]): void {
    const ms = this.merges;
    const points = [...new Set(byStart.flatMap((i) => [ms[i]!.c0, ms[i]!.c1 + 1]))].sort((a, b) => a - b);
    const heap: number[] = [];
    const push = (v: number): void => {
      heap.push(v);
      let k = heap.length - 1;
      while (k > 0) {
        const p = (k - 1) >> 1;
        if (heap[p]! <= heap[k]!) break;
        [heap[p], heap[k]] = [heap[k]!, heap[p]!];
        k = p;
      }
    };
    const pop = (): void => {
      const last = heap.pop()!;
      if (heap.length === 0) return;
      heap[0] = last;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1;
        const rr = l + 1;
        let m = k;
        if (l < heap.length && heap[l]! < heap[m]!) m = l;
        if (rr < heap.length && heap[rr]! < heap[m]!) m = rr;
        if (m === k) break;
        [heap[m], heap[k]] = [heap[k]!, heap[m]!];
        k = m;
      }
    };
    const first = out.length;
    let next = 0;
    for (let p = 0; p < points.length - 1; p++) {
      const start = points[p]!;
      const end = points[p + 1]! - 1;
      while (next < byStart.length && ms[byStart[next]!]!.c0 === start) push(byStart[next++]!);
      while (heap.length && ms[heap[0]!]!.c1 < start) pop();
      if (heap.length === 0) continue;
      const o = heap[0]!;
      const n = out.length;
      if (n > first && out[n - 1] === o && out[n - 2] === start - 1) {
        out[n - 2] = end;
      } else {
        out.push(id, start, end, o);
        __mergeLookupCounters.placed++;
      }
    }
  }
}
