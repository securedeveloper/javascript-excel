/**
 * Auto-fit without overrides must stay bit for bit what 2.7.4 gives (JSE-98): offsets, return values and a
 * row named twice in one call. The expected values come from 2.7.4's algorithm, copied below.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { CellInput, RowProps, Workbook } from "../../src/index";
import { __viewWork } from "../../src/internal/render/view-work";
import {
  clearViewOverrides,
  createRenderSheet,
  hasViewOverrides,
  rowAt,
  rowHeight,
  rowTop,
  setColWidths,
  setRowHeightOverrides,
  setRowHeights,
  sheetExtent,
  type RenderSheet,
} from "../../src/render";
import { prng } from "./view-helpers";

type SheetIn = Workbook<CellInput>["sheets"][number];
const plain = (sheet: SheetIn): RenderSheet => createRenderSheet({ sheets: [sheet] }, 0, { margin: { rows: 0, cols: 0 } });
const MAX_ROW_PX = (409 * 96) / 72;

describe("JSE-98 auto-fit without overrides equals 2.7.4", () => {
  it("offsets from the incremental rebuild, to the last bit", () => {
    const s = plain({ name: "S", rows: [[1], [2], [3]], rowProps: [undefined, { height: 13.2 }, { height: 13.2 }] });
    expect(setRowHeights(s, [[0, 23.3]])).toBe(true);
    expect([0, 1, 2, 3].map((r) => rowTop(s, r))).toEqual([0, 23.3, 40.89999999999999, 58.499999999999986]);
    expect(rowAt(s, 40.89999999999999)).toBe(2);
  });

  it("a row named twice in one call: each entry is compared with the height before the call", () => {
    const s = plain({ name: "S", rows: [[1], [2]] });
    expect(setRowHeights(s, [[0, 600], [0, 5]])).toBe(true);
    expect(rowHeight(s, 0)).toBe(545.3333333333334);
    expect(rowTop(s, 2)).toBe(565.3333333333334);
  });

  it("the return value compares with the height read back from the offsets", () => {
    const sheet: SheetIn = { name: "S", rows: Array.from({ length: 20 }, (_, i) => [i]), defaultRowHeight: 12.1 };
    const s = plain(sheet);
    expect(setRowHeights(s, [[4, 16.133333333333333]])).toBe(true);
    expect([rowTop(s, 4), rowTop(s, 5), rowTop(s, 20)]).toEqual([64.53333333333333, 80.66666666666666, 322.6666666666666]);
  });

  /** 2.7.4's createRenderSheet row offsets and setRowHeights, copied. */
  function reference(sheet: SheetIn, rows: number): { tops: Float64Array; set: (h: ReadonlyArray<readonly [number, number]>) => boolean } {
    const defaultRowPx = ((sheet.defaultRowHeight ?? 15) * 96) / 72;
    const tops = new Float64Array(rows + 1);
    for (let r = 0; r < rows; r++) {
      const p = sheet.rowProps?.[r];
      const h = p?.hidden ? 0 : p?.height !== undefined ? (p.height * 96) / 72 : defaultRowPx;
      tops[r + 1] = tops[r]! + Math.max(0, h);
    }
    const set = (heights: ReadonlyArray<readonly [number, number]>): boolean => {
      const updates = new Map<number, number>();
      let first = Number.POSITIVE_INFINITY;
      for (const [row, px] of heights) {
        if (!(Number.isInteger(row) && row >= 0 && row < rows) || !Number.isFinite(px)) continue;
        const props = sheet.rowProps?.[row];
        if (props?.hidden || props?.height !== undefined) continue;
        const current = tops[row + 1]! - tops[row]!;
        if (current === 0) continue;
        const next = Math.min(MAX_ROW_PX, Math.max(defaultRowPx, px));
        if (next !== current) {
          updates.set(row, next);
          if (row < first) first = row;
        }
      }
      if (updates.size === 0) return false;
      let oldTop = tops[first]!;
      for (let r = first; r < rows; r++) {
        const oldNext = tops[r + 1]!;
        tops[r + 1] = tops[r]! + (updates.get(r) ?? oldNext - oldTop);
        oldTop = oldNext;
      }
      return true;
    };
    return { tops, set };
  }

  it("seeded auto-fit sequences: every offset and every return value", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rnd = prng(seed);
      const n = rnd.int(1, 40);
      const rowProps: Array<RowProps | undefined> = [];
      for (let r = 0; r < n; r++) {
        if (!rnd.chance(0.3)) continue;
        const p: RowProps = {};
        if (rnd.chance(0.6)) p.height = Math.round(rnd.next() * 40 * 100) / 100; // not multiples of 0.75 pt
        if (rnd.chance(0.3)) p.hidden = true;
        rowProps[r] = p;
      }
      const sheet: SheetIn = { name: "S", rows: Array.from({ length: n }, (_, i) => [i]), rowProps };
      const def = rnd.pick([12.1, 14.4, 15, undefined]);
      if (def !== undefined) sheet.defaultRowHeight = def;
      const s = plain(sheet);
      const rows = sheetExtent(s).rows;
      const ref = reference(sheet, rows);
      const defaultPx = ((def ?? 15) * 96) / 72;
      for (let call = rnd.int(1, 12); call > 0; call--) {
        const list: Array<[number, number]> = [];
        for (let i = rnd.int(1, 5); i > 0; i--) {
          const row = rnd.chance(0.1) ? rnd.pick([-1, rows, 0.5]) : rnd.int(0, rows - 1);
          const px = rnd.pick([defaultPx, MAX_ROW_PX, 0, 1000, rnd.next() * 80, Math.round(rnd.next() * 600) / 3, Number.NaN]);
          list.push([row, px]);
          if (rnd.chance(0.25)) list.push([row, rnd.next() * 700]); // the same row again
        }
        const got = setRowHeights(s, list);
        const want = ref.set(list);
        expect(Object.is(got, want), `seed ${seed}: return value`).toBe(true);
        for (let r = 0; r <= rows; r++) {
          if (!Object.is(rowTop(s, r), ref.tops[r])) expect({ seed, r, top: rowTop(s, r) }).toEqual({ seed, r, top: ref.tops[r] });
        }
      }
    }
  });
});

describe("JSE-98 the first override after auto-fit", () => {
  beforeEach(() => {
    for (const k of Object.keys(__viewWork) as Array<keyof typeof __viewWork>) __viewWork[k] = 0;
  });

  it("rebuilds the row offsets from the exact heights once, from the first auto-fitted row, then only from the first changed row", () => {
    const sheet: SheetIn = { name: "S", rows: [[1], [2], [3], [4]], rowProps: [undefined, { height: 13.2 }, { height: 13.2 }] };
    const s = plain(sheet);
    setRowHeights(s, [[0, 23.3]]);
    expect(rowTop(s, 3)).toBe(58.499999999999986); // 2.7.4's arithmetic
    setRowHeightOverrides(s, [[3, 30]]);
    expect(__viewWork.rowsRebuilt).toBe(4); // from row 0, the first auto-fitted row, once
    expect(rowTop(s, 3)).toBe(0 + 23.3 + (13.2 * 96) / 72 + (13.2 * 96) / 72); // exact prefix sum
    __viewWork.rowsRebuilt = 0;
    setRowHeightOverrides(s, [[3, 31]]);
    expect(__viewWork.rowsRebuilt).toBe(1);
  });

  it("the one-time rebuild starts at the first auto-fitted row, or earlier when the override changes an earlier row", () => {
    const sheet: SheetIn = { name: "S", rows: Array.from({ length: 10 }, (_, i) => [i]), rowProps: [] };
    for (let r = 0; r < 10; r++) sheet.rowProps![r] = r === 6 ? undefined : { height: 13.2 };
    const s = plain(sheet);
    setRowHeights(s, [[6, 23.3]]);
    setColWidths(s, [[0, 10]]);
    expect(__viewWork.rowsRebuilt).toBe(4); // rows 6 to 9
    const t = plain(sheet);
    setRowHeights(t, [[6, 23.3]]);
    __viewWork.rowsRebuilt = 0;
    setRowHeightOverrides(t, [[2, 30]]);
    expect(__viewWork.rowsRebuilt).toBe(8); // rows 2 to 9
    let want = 0;
    for (let r = 0; r < 10; r++) want += r === 2 ? 30 : r === 6 ? 23.3 : (13.2 * 96) / 72;
    expect(rowTop(t, 10)).toBe(want);
  });

  it("once an override has been set, offsets stay exact sums, also after the overrides are removed", () => {
    for (const remove of ["clear", "null"] as const) {
      const s = plain({ name: "S", rows: [[1], [2], [3], [4]], rowProps: [undefined, { height: 13.2 }, { height: 13.2 }, { height: 13.2 }] });
      setRowHeights(s, [[0, 23.3]]);
      expect(rowTop(s, 3)).toBe(58.499999999999986); // 2.7.4's arithmetic
      setColWidths(s, [[0, 100]]);
      expect(rowTop(s, 3)).toBe(58.5);
      if (remove === "clear") clearViewOverrides(s);
      else setColWidths(s, [[0, null]]);
      expect(hasViewOverrides(s)).toBe(false);
      setRowHeights(s, [[0, 31.7]]);
      // 2.7.4 gives 49.29999999999999, 66.89999999999998 and 84.49999999999997 for the same two auto-fit calls.
      expect([1, 2, 3, 4].map((r) => rowTop(s, r))).toEqual([31.7, 49.3, 66.9, 84.5]);
    }
  });

  it("a column override after auto-fit makes the row offsets exact too", () => {
    const s = plain({ name: "S", rows: [[1], [2], [3]], rowProps: [undefined, { height: 13.2 }, { height: 13.2 }] });
    setRowHeights(s, [[0, 23.3]]);
    setColWidths(s, [[0, 10]]);
    expect(__viewWork.rowsRebuilt).toBe(3);
    expect(rowTop(s, 3)).toBe(0 + 23.3 + (13.2 * 96) / 72 + (13.2 * 96) / 72);
  });

  it("without earlier auto-fit there is no full rebuild; clearViewOverrides rebuilds from the first overridden index", () => {
    const s = plain({ name: "S", rows: Array.from({ length: 100 }, (_, i) => [i, i]) });
    setRowHeightOverrides(s, [[90, 30]]);
    expect(__viewWork.rowsRebuilt).toBe(10);
    setColWidths(s, [[1, 30]]);
    __viewWork.rowsRebuilt = 0;
    __viewWork.colsRebuilt = 0;
    expect(clearViewOverrides(s)).toBe(true);
    expect(__viewWork.rowsRebuilt).toBe(10);
    expect(__viewWork.colsRebuilt).toBe(1);
  });
});
