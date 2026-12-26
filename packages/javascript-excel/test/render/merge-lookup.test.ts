import { describe, expect, it } from "vitest";
import { encodeCell, type CellInput, type Workbook } from "../../src/index";
import { createRenderSheet, mergeAt, renderCell } from "../../src/render";
import { __mergeLookupCounters, MergeLookup } from "../../src/internal/render/merge-lookup";

const LAST_ROW = 1_048_575;
const ref = (r0: number, c0: number, r1: number, c1: number): string => `${encodeCell({ row: r0, col: c0 })}:${encodeCell({ row: r1, col: c1 })}`;
const fullColumns = (n: number): string[] => Array.from({ length: n }, (_, c) => ref(0, c, LAST_ROW, c));
const sheetWith = (merges: string[]): Workbook<CellInput> => ({ sheets: [{ name: "S", rows: [["x"]], merges }] });
const reset = (): void => {
  __mergeLookupCounters.placed = 0;
  __mergeLookupCounters.visited = 0;
};

describe("merge lookup work (JSE-96)", () => {
  it("places each merge a bounded number of times, whatever its height", () => {
    reset();
    createRenderSheet(sheetWith(fullColumns(4000)), 0);
    // Each full-height merge is one entry; the old 64-row buckets held each of them 16,384 times.
    expect(__mergeLookupCounters.placed).toBeLessThanOrEqual(2 * 4000);

    reset();
    // Unaligned tall merges: rows 1..1,048,574 split into at most two blocks per level.
    createRenderSheet(sheetWith(Array.from({ length: 1000 }, (_, c) => ref(1, c, LAST_ROW - 1, c))), 0);
    expect(__mergeLookupCounters.placed).toBeLessThanOrEqual(1000 * 2 * 21 * 2);
  });

  it("grows linearly with the merge count up to the column maximum", () => {
    reset();
    createRenderSheet(sheetWith(fullColumns(1000)), 0);
    const thousand = __mergeLookupCounters.placed;
    reset();
    createRenderSheet(sheetWith(fullColumns(16_384)), 0);
    const all = __mergeLookupCounters.placed;
    expect(all).toBeLessThanOrEqual(thousand * 16.384 * 1.01);
  });

  it("a cell lookup visits a logarithmic number of entries, not every merge on the row", () => {
    const s = createRenderSheet(sheetWith(fullColumns(16_384)), 0);
    reset();
    for (let r = 0; r < 50; r++) for (let c = 0; c < 20; c++) mergeAt(s, 1000 + r, 8000 + c);
    // 1,000 lookups; each is a binary search over 16,384 segments (15 steps) plus the levels in use.
    expect(__mergeLookupCounters.visited).toBeLessThanOrEqual(1000 * 20);
  });

  it("many small merges stay cheap to look up", () => {
    const merges = Array.from({ length: 20_000 }, (_, i) => {
      const r = Math.floor(i / 5) * 2;
      const c = (i % 5) * 2;
      return ref(r, c, r + 1, c + 1);
    });
    reset();
    const s = createRenderSheet(sheetWith(merges), 0);
    expect(__mergeLookupCounters.placed).toBeLessThanOrEqual(20_000 * 4);
    reset();
    for (let r = 0; r < 50; r++) for (let c = 0; c < 20; c++) renderCell(s, 4000 + r, c);
    expect(__mergeLookupCounters.visited).toBeLessThanOrEqual(1000 * 30);
  });
});

describe("MergeLookup answers as a scan of the merges in order", () => {
  const scan = (ms: Array<{ r0: number; c0: number; r1: number; c1: number }>, r: number, c: number): number =>
    ms.findIndex((m) => r >= m.r0 && r <= m.r1 && c >= m.c0 && c <= m.c1);
  const m = (r0: number, c0: number, r1: number, c1: number) => ({ r0, c0, r1, c1 });
  // More than eight merges, so the index answers rather than the plain scan.
  const pad = Array.from({ length: 10 }, (_, i) => m(300 + i * 3, i, 301 + i * 3, i + 1));

  it("returns the first merge in input order when merges overlap", () => {
    const ms = [m(5, 5, 10, 10), m(0, 0, 20, 20), m(5, 0, 5, 30), m(0, 7, LAST_ROW, 7), m(2, 3, 300, 4), m(301, 0, 301, 40), ...pad];
    const look = new MergeLookup(ms);
    for (const r of [...Array(40).keys(), 63, 64, 127, 128, 255, 256, 299, 300, 301, 302, 330, 331]) for (let c = 0; c < 45; c++) expect(look.at(r, c)).toBe(scan(ms, r, c));
    expect(look.at(LAST_ROW, 7)).toBe(3);
    expect(look.at(LAST_ROW + 1, 7)).toBe(-1);
  });

  it("handles edges, empty input and odd arguments like the scan", () => {
    expect(new MergeLookup([]).at(0, 0)).toBe(-1);
    for (const ms of [
      [m(0, 0, 1, 1), m(63, 2, 64, 3), m(127, 0, 128, 0), m(1, 1, 0, 0)],
      [m(0, 0, 1, 1), m(63, 2, 64, 3), m(127, 0, 128, 0), m(1, 1, 0, 0), ...pad],
    ]) {
      const look = new MergeLookup(ms);
      for (const [r, c] of [
        [0.5, 0.5],
        [1.5, 1],
        [63.5, 2.5],
        [-1, 0],
        [0, -1],
        [Number.NaN, 0],
        [0, Number.POSITIVE_INFINITY],
        [2 ** 40, 0],
        [64, 3],
        [65, 3],
        [128, 0],
        [126, 0],
      ] as const) {
        expect(look.at(r, c)).toBe(scan(ms, r, c));
      }
    }
  });
});
