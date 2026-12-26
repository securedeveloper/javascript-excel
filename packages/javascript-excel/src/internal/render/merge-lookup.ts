/**
 * Merged ranges indexed for "which merge covers this cell" in the render
 * model (JSE-96). The row range of each merge is split into aligned blocks
 * of 2^k rows (at most two per level), so a merge is stored a bounded number
 * of times whatever its height: a full-column merge is one entry. Each block
 * keeps disjoint column segments, each owned by the first merge (in input
 * order) covering it, found by binary search. A lookup visits one block per
 * level in use. Answers are the same as scanning the merges in order and
 * taking the first that contains the cell. Up to eight merges are simply
 * scanned.
 */

/** A merge in rows r0..r1 and columns c0..c1: non-negative integers, as `decodeRange` gives. */
export interface MergeBox {
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}

/**
 * @internal Work counters for tests: `placed` counts each merge stored in a
 * block and each column segment built; `visited` counts each block and each
 * binary-search step a lookup touches (and each merge for the rare lookup
 * that scans; see `at`).
 */
export const __mergeLookupCounters = { placed: 0, visited: 0 };

/** Column segments, three numbers each: first column, last column, first merge covering them; ascending, disjoint. */
type Block = number[];

/** Up to this many merges, a lookup scans them all. */
const SCAN_MAX = 8;

export class MergeLookup {
  /** levels[k]: blocks of 2^k rows by block number (first row / 2^k); only levels in use exist. */
  private readonly levels: Array<Map<number, Block> | undefined> = [];
  /** Levels that hold at least one block, ascending. */
  private readonly used: number[] = [];
  /** First and last row any merge covers (none: Infinity, -1). */
  private readonly minRow: number = Number.POSITIVE_INFINITY;
  private readonly maxRow: number = -1;

  constructor(private readonly merges: readonly MergeBox[]) {
    // A few merges (the usual case) are scanned: cheaper than any index.
    if (merges.length <= SCAN_MAX) return;
    for (const m of merges) {
      if (m.r0 > m.r1 || m.c0 > m.c1) continue;
      if (m.r0 < this.minRow) this.minRow = m.r0;
      if (m.r1 > this.maxRow) this.maxRow = m.r1;
    }
    let height = 0;
    while (2 ** height <= this.maxRow) height++;

    const lists = this.levels as Array<Map<number, number[]> | undefined>;
    for (let i = 0; i < merges.length; i++) {
      const m = merges[i]!;
      if (m.r0 > m.r1 || m.c0 > m.c1) continue; // covers nothing
      let lo = m.r0;
      const hi = m.r1 + 1;
      while (lo < hi) {
        // The largest aligned block that starts at lo and fits in lo..hi-1.
        let k = lo === 0 ? height : Math.min(height, 31 - Math.clz32(lo & -lo));
        while (2 ** k > hi - lo) k--;
        const level = lists[k] ?? (lists[k] = new Map());
        const b = lo / 2 ** k;
        const list = level.get(b);
        if (list) list.push(i);
        else level.set(b, [i]);
        __mergeLookupCounters.placed++;
        lo += 2 ** k;
      }
    }
    for (let k = 0; k < lists.length; k++) {
      // The lists become the blocks in place.
      const blocks = lists[k];
      if (!blocks) continue;
      for (const [b, list] of blocks) blocks.set(b, this.paint(list));
      this.used.push(k);
    }
  }

  /** The index of the first merge containing (r, c), or -1. */
  at(r: number, c: number): number {
    // Cell coordinates are integers; anything else is answered by the plain scan, as before.
    if (this.merges.length <= SCAN_MAX || !Number.isInteger(r) || !Number.isInteger(c)) return this.scan(r, c);
    if (r < this.minRow || r > this.maxRow || c < 0) return -1;
    const counters = __mergeLookupCounters;
    let best = -1;
    for (const k of this.used) {
      const block = this.levels[k]!.get(Math.floor(r / 2 ** k));
      if (!block) continue;
      counters.visited++;
      // Last segment starting at or before c.
      let lo = 0;
      let hi = block.length / 3;
      while (lo < hi) {
        counters.visited++;
        const mid = (lo + hi) >> 1;
        if (block[mid * 3]! <= c) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0 && block[lo * 3 - 2]! >= c) {
        const o = block[lo * 3 - 1]!;
        if (best < 0 || o < best) best = o;
      }
    }
    return best;
  }

  private scan(r: number, c: number): number {
    for (let i = 0; i < this.merges.length; i++) {
      __mergeLookupCounters.visited++;
      const m = this.merges[i]!;
      if (r >= m.r0 && r <= m.r1 && c >= m.c0 && c <= m.c1) return i;
    }
    return -1;
  }

  /** Disjoint column segments of the merges in `list` (ascending indexes), each owned by the first merge covering it. */
  private paint(list: number[]): Block {
    const ms = this.merges;
    if (list.length === 1) {
      const m = ms[list[0]!]!;
      __mergeLookupCounters.placed++;
      return [m.c0, m.c1, list[0]!];
    }
    const byStart = list.slice().sort((a, b) => ms[a]!.c0 - ms[b]!.c0 || a - b);
    let disjoint = true;
    for (let j = 1; j < byStart.length && disjoint; j++) if (ms[byStart[j]!]!.c0 <= ms[byStart[j - 1]!]!.c1) disjoint = false;
    if (disjoint) {
      const block: Block = [];
      for (const i of byStart) block.push(ms[i]!.c0, ms[i]!.c1, i);
      __mergeLookupCounters.placed += byStart.length;
      return block;
    }
    // Overlapping merges (not valid in a file, but readable): sweep the boundaries with a min-heap of merge indexes.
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
    const block: Block = [];
    let next = 0;
    for (let p = 0; p < points.length - 1; p++) {
      const start = points[p]!;
      const end = points[p + 1]! - 1;
      while (next < byStart.length && ms[byStart[next]!]!.c0 === start) push(byStart[next++]!);
      while (heap.length && ms[heap[0]!]!.c1 < start) pop();
      if (heap.length === 0) continue;
      const o = heap[0]!;
      const n = block.length;
      if (n && block[n - 1] === o && block[n - 2] === start - 1) {
        block[n - 2] = end;
      } else {
        block.push(start, end, o);
        __mergeLookupCounters.placed++;
      }
    }
    return block;
  }
}
