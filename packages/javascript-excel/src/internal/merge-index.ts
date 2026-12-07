/**
 * Merged ranges indexed by row, so a lookup by cell does not scan every
 * merge. Each row holds disjoint column segments, built once on first use
 * from the merges crossing that row, with a binary search by column. Merges
 * are the order they were given: a cell covered by several merges answers
 * with the first of them, as `merges.find` did.
 */

import { decodeRange, type RangeAddress } from "../address";

type Range = RangeAddress;

interface Segment {
  from: number;
  to: number;
  /** First (in input order) merge covering the segment. */
  first: Range;
  /**
   * First merge covering the segment that does not start at (row, from);
   * what covers `from` besides a merge anchored there.
   */
  firstUnanchored: Range | undefined;
}

/**
 * Work counter for tests: one unit per merge placed in a row, segment built,
 * search step or cell visited. Sorting and heap steps are not counted (they
 * add a log factor on the merges of a row).
 */
export interface MergeIndexCounter {
  n: number;
}

/** Steps between two calls of `checkAbort`, as the reader's ABORT_EVERY + 1. */
const CHECK_EVERY = 4096;

/**
 * Decodes a sheet's merge references and keeps those crossing rows top..bottom, consulting
 * `checkAbort` every 4,096 references (a sheet can list millions of merges).
 */
export function mergesCrossing(refs: readonly string[] | undefined, top: number, bottom: number, checkAbort?: () => void): RangeAddress[] {
  const out: RangeAddress[] = [];
  if (!refs) return out;
  for (let i = 0; i < refs.length; i++) {
    if (checkAbort && (i & (CHECK_EVERY - 1)) === CHECK_EVERY - 1) checkAbort();
    const m = decodeRange(refs[i]!);
    if (m.start.row <= bottom && m.end.row >= top) out.push(m);
  }
  return out;
}

export class MergeIndex {
  private steps = 0;
  private nextCheck = CHECK_EVERY;
  private readonly byRow = new Map<number, number[]>();
  private readonly built = new Map<number, Segment[]>();
  private readonly starts = new Map<number, Range[]>();

  /**
   * @param merges the merged ranges, in order
   * @param top first row that will be asked about
   * @param bottom last row that will be asked about; only merges crossing top..bottom are indexed
   */
  constructor(
    private readonly merges: readonly Range[],
    top: number,
    bottom: number,
    private readonly counter?: MergeIndexCounter,
    /** Consulted every 4,096 steps (merges placed in rows, segments built, cells visited). */
    private readonly checkAbort?: () => void,
  ) {
    for (let i = 0; i < merges.length; i++) {
      const m = merges[i]!;
      if (m.start.row >= top && m.start.row <= bottom) {
        let s = this.starts.get(m.start.row);
        if (!s) this.starts.set(m.start.row, (s = []));
        s.push(m);
      }
      const lo = Math.max(m.start.row, top);
      const hi = Math.min(m.end.row, bottom);
      for (let r = lo; r <= hi; r++) {
        this.tick();
        let list = this.byRow.get(r);
        if (!list) this.byRow.set(r, (list = []));
        list.push(i);
      }
    }
  }

  private tick(by = 1): void {
    if (this.counter) this.counter.n += by;
    if (this.checkAbort) {
      this.steps += by;
      if (this.steps >= this.nextCheck) {
        this.nextCheck = this.steps + CHECK_EVERY;
        this.checkAbort();
      }
    }
  }

  /** The first merge covering the cell, or undefined. */
  covering(r: number, c: number): Range | undefined {
    const segs = this.segments(r);
    const i = this.find(segs, c);
    return i < 0 ? undefined : segs[i]!.first;
  }

  /** Merges whose first row is `r`, in input order. */
  startingAt(r: number): readonly Range[] {
    return this.starts.get(r) ?? [];
  }

  /**
   * Calls `visit(c)`, ascending, for each column in from..to covered by a
   * merge other than one anchored at that cell (the merge's own top-left
   * cell does not count as covered by it). Work is the segments plus the
   * columns visited.
   */
  forEachCovered(r: number, from: number, to: number, visit: (c: number) => void): void {
    const segs = this.segments(r);
    let i = this.lowerBound(segs, from);
    for (; i < segs.length && segs[i]!.from <= to; i++) {
      const s = segs[i]!;
      this.tick();
      for (let c = Math.max(s.from, from); c <= Math.min(s.to, to); c++) {
        this.tick();
        if (c !== s.from || s.firstUnanchored) visit(c);
      }
    }
  }

  /** Index of the segment containing c, or -1. */
  private find(segs: Segment[], c: number): number {
    const i = this.lowerBound(segs, c);
    return i < segs.length && segs[i]!.from <= c ? i : -1;
  }

  /** First segment whose end is >= c. */
  private lowerBound(segs: Segment[], c: number): number {
    let lo = 0;
    let hi = segs.length;
    while (lo < hi) {
      this.tick();
      const mid = (lo + hi) >> 1;
      if (segs[mid]!.to < c) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private segments(r: number): Segment[] {
    let segs = this.built.get(r);
    if (segs) return segs;
    segs = this.build(r, this.byRow.get(r) ?? []);
    this.built.set(r, segs);
    return segs;
  }

  private build(r: number, idx: number[]): Segment[] {
    const out: Segment[] = [];
    if (idx.length === 0) return out;
    const ms = this.merges;
    this.tick(idx.length);
    const byStart = idx.slice().sort((a, b) => ms[a]!.start.col - ms[b]!.start.col || a - b);
    // Boundaries: every merge start and every end + 1, ascending.
    const bounds = new Set<number>();
    for (const i of byStart) {
      bounds.add(ms[i]!.start.col);
      bounds.add(ms[i]!.end.col + 1);
    }
    const points = [...bounds].sort((a, b) => a - b);
    // Min-heap of merge indexes with lazy removal of merges that ended.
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
    let next = 0;
    for (let p = 0; p < points.length - 1; p++) {
      const from = points[p]!;
      const to = points[p + 1]! - 1;
      this.tick();
      while (heap.length && ms[heap[0]!]!.end.col < from) pop();
      // Merges that were already covering before this boundary.
      const carried = heap.length ? heap[0]! : -1;
      let added = -1; // lowest newly started
      let addedUnanchored = -1;
      while (next < byStart.length && ms[byStart[next]!]!.start.col === from) {
        const i = byStart[next++]!;
        this.tick();
        push(i);
        if (added < 0 || i < added) added = i;
        if (ms[i]!.start.row !== r && (addedUnanchored < 0 || i < addedUnanchored)) addedUnanchored = i;
      }
      if (heap.length === 0) continue;
      const first = heap[0]!;
      let un = -1;
      for (const v of [carried, addedUnanchored]) if (v >= 0 && (un < 0 || v < un)) un = v;
      out.push({ from, to, first: ms[first]!, firstUnanchored: un >= 0 ? ms[un] : undefined });
    }
    return out;
  }
}
