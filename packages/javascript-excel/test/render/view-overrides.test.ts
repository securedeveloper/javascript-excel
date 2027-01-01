import { beforeEach, describe, expect, it } from "vitest";
import type { CellInput, Workbook } from "../../src/index";
import { __viewWork } from "../../src/internal/render/view-work";
import {
  clearViewOverrides,
  colLeft,
  colWidth,
  createRenderSheet,
  fileRow,
  hasStoredRowHeight,
  hasViewOverrides,
  isColHidden,
  isRowHidden,
  lastUsedCell,
  mergeAt,
  rangeAsTsv,
  rangeStats,
  renderCell,
  rowAt,
  rowHeight,
  rowTop,
  setColWidths,
  setHiddenCols,
  setHiddenRows,
  setRowHeightOverrides,
  setRowHeights,
  setRowOrder,
  sheetExtent,
  sortedRows,
  step,
  viewRow,
  type RenderSheet,
} from "../../src/render";
import { deepFreeze } from "./view-helpers";

type SheetIn = Workbook<CellInput>["sheets"][number];
const rs = (sheet: SheetIn, opts = {}): RenderSheet => createRenderSheet({ sheets: [sheet] }, 0, opts);
const MAX_ROW_PX = (409 * 96) / 72;
const tops = (s: RenderSheet): number[] => Array.from({ length: sheetExtent(s).rows + 1 }, (_, r) => rowTop(s, r));
const lefts = (s: RenderSheet): number[] => Array.from({ length: sheetExtent(s).cols + 1 }, (_, c) => colLeft(s, c));

const geometrySheet = (): SheetIn => ({
  name: "S",
  rows: [[{ value: "a" }, { value: 1 }, { value: 2 }], [{ value: "b" }], [{ value: "c" }], [{ value: "d" }]],
  rowProps: [undefined, { hidden: true }, { height: 30 }],
  colProps: [{ width: 20 }, { hidden: true }],
});

describe("JSE-98 setColWidths", () => {
  it("sets px, clamps to 0..1,790, null restores, returns whether anything changed", () => {
    const s = rs(geometrySheet(), { margin: { rows: 2, cols: 1 } });
    expect(colWidth(s, 0)).toBe(145);
    expect(setColWidths(s, [[0, 100]])).toBe(true);
    expect(colWidth(s, 0)).toBe(100);
    expect(colLeft(s, 2)).toBe(100); // column 1 is hidden
    expect(colLeft(s, 3)).toBe(164);
    expect(setColWidths(s, [[0, 100]])).toBe(false);
    expect(hasViewOverrides(s)).toBe(true);
    setColWidths(s, [[0, -5]]);
    expect(colWidth(s, 0)).toBe(0);
    expect(isColHidden(s, 0)).toBe(true);
    setColWidths(s, [[0, 5000]]);
    expect(colWidth(s, 0)).toBe(1790);
    expect(setColWidths(s, [[0, null]])).toBe(true);
    expect(colWidth(s, 0)).toBe(145);
    expect(hasViewOverrides(s)).toBe(false);
    expect(setColWidths(s, [[0, null]])).toBe(false);
  });

  it("ignores entries outside the extent, non-integer indices and sizes that aren't finite numbers", () => {
    const s = rs(geometrySheet(), { margin: { rows: 2, cols: 1 } });
    const before = lefts(s);
    const bad = [[-1, 10], [4, 10], [0.5, 10], [0, Number.NaN], [0, Number.POSITIVE_INFINITY], [0, "10"], [0, undefined]] as unknown as Array<[number, number]>;
    expect(setColWidths(s, bad)).toBe(false);
    expect(lefts(s)).toEqual(before);
    expect(hasViewOverrides(s)).toBe(false);
  });

  it("a later entry for the same column wins", () => {
    const s = rs(geometrySheet());
    expect(setColWidths(s, [[0, 10], [0, 30]])).toBe(true);
    expect(colWidth(s, 0)).toBe(30);
  });

  it("a hidden column stays hidden until setHiddenCols shows it", () => {
    const s = rs(geometrySheet(), { margin: { rows: 2, cols: 1 } });
    setColWidths(s, [[1, 50]]);
    expect(colWidth(s, 1)).toBe(0);
    expect(setHiddenCols(s, [[1, false]])).toBe(true);
    expect(colWidth(s, 1)).toBe(50);
    setColWidths(s, [[1, null]]);
    expect(colWidth(s, 1)).toBe(64); // the file has no width for it: the default
    setHiddenCols(s, [[1, null]]);
    expect(colWidth(s, 1)).toBe(0);
    setHiddenCols(s, [[0, true]]);
    expect(colWidth(s, 0)).toBe(0);
    expect(hasViewOverrides(s)).toBe(true);
    setHiddenCols(s, [[0, null]]);
    expect(hasViewOverrides(s)).toBe(false);
  });
});

describe("JSE-98 setRowHeightOverrides and setHiddenRows", () => {
  it("replaces a stored height, clamps to 0..409 pt, null restores", () => {
    const s = rs(geometrySheet(), { margin: { rows: 2, cols: 1 } });
    expect(rowHeight(s, 2)).toBe(40);
    expect(setRowHeightOverrides(s, [[2, 25]])).toBe(true);
    expect(rowHeight(s, 2)).toBe(25);
    expect(rowTop(s, 3)).toBe(45);
    expect(hasStoredRowHeight(s, 2)).toBe(true); // still the file's flag
    setRowHeightOverrides(s, [[2, 1000]]);
    expect(rowHeight(s, 2)).toBe(MAX_ROW_PX);
    setRowHeightOverrides(s, [[2, -3]]);
    expect(rowHeight(s, 2)).toBe(0);
    expect(isRowHidden(s, 2)).toBe(true);
    expect(setRowHeightOverrides(s, [[2, null]])).toBe(true);
    expect(rowHeight(s, 2)).toBe(40);
    expect(hasViewOverrides(s)).toBe(false);
  });

  it("ignores invalid entries", () => {
    const s = rs(geometrySheet(), { margin: { rows: 2, cols: 1 } });
    const before = tops(s);
    const bad = [[-1, 10], [6, 10], [1.5, 10], [0, Number.NaN], [0, Number.NEGATIVE_INFINITY], [0, "9"]] as unknown as Array<[number, number]>;
    expect(setRowHeightOverrides(s, bad)).toBe(false);
    const badHidden = [[0, "yes"], [0, 1], [0, undefined], [-1, true], [9, true], [0.5, true]] as unknown as Array<[number, boolean]>;
    expect(setHiddenRows(s, badHidden)).toBe(false);
    expect(setHiddenCols(s, badHidden)).toBe(false);
    expect(tops(s)).toEqual(before);
    expect(hasViewOverrides(s)).toBe(false);
  });

  it("precedence: hidden, then height override, then auto-fit, then the file", () => {
    const s = rs(geometrySheet(), { margin: { rows: 2, cols: 1 } });
    expect(setRowHeights(s, [[0, 50]])).toBe(true);
    expect(rowHeight(s, 0)).toBe(50);
    setRowHeightOverrides(s, [[0, 30]]);
    expect(rowHeight(s, 0)).toBe(30);
    expect(setRowHeights(s, [[0, 70]])).toBe(false); // overridden rows are not auto-fitted
    expect(rowHeight(s, 0)).toBe(30);
    expect(setHiddenRows(s, [[0, true]])).toBe(true);
    expect(rowHeight(s, 0)).toBe(0);
    expect(setHiddenRows(s, [[0, true]])).toBe(false);
    setHiddenRows(s, [[0, null]]);
    expect(rowHeight(s, 0)).toBe(30);
    setRowHeightOverrides(s, [[0, null]]);
    expect(rowHeight(s, 0)).toBe(50); // the auto-fitted height comes back
    expect(hasViewOverrides(s)).toBe(false); // auto-fit is not an override
  });

  it("false shows a row the file hides; it can then be auto-fitted", () => {
    const s = rs(geometrySheet(), { margin: { rows: 2, cols: 1 } });
    expect(setRowHeights(s, [[1, 33]])).toBe(false); // hidden
    expect(setHiddenRows(s, [[1, false]])).toBe(true);
    expect(rowHeight(s, 1)).toBe(20);
    expect(isRowHidden(s, 1)).toBe(false);
    expect(setRowHeights(s, [[1, 33]])).toBe(true);
    expect(rowHeight(s, 1)).toBe(33);
    expect(rowAt(s, 25)).toBe(1);
    setHiddenRows(s, [[1, null]]);
    expect(rowHeight(s, 1)).toBe(0);
  });

  it("border edges follow visibility changes (the cell cache is refreshed)", () => {
    const thick = { border: { bottom: { style: "thick" as const } } };
    const s = rs({ name: "S", rows: [[{ value: 1, style: thick }], [{ value: 2 }], [{ value: 3 }]] });
    expect(renderCell(s, 1, 0)!.edges.top?.style).toBe("thick");
    expect(renderCell(s, 2, 0)!.edges.top).toBeUndefined();
    setHiddenRows(s, [[1, true]]);
    expect(renderCell(s, 2, 0)!.edges.top?.style).toBe("thick");
    setHiddenRows(s, [[1, null]]);
    expect(renderCell(s, 2, 0)!.edges.top).toBeUndefined();
  });
});

const orderSheet = (): SheetIn => ({
  name: "S",
  rows: [
    [{ value: "head" }],
    [{ value: 3 }, { value: "merged" }],
    [{ value: 1, hyperlink: "https://example.com/" }],
    [{ value: 2 }],
    [{ value: "x" }],
    [{ value: "y" }],
    [{ value: "z" }],
  ],
  rowProps: [undefined, undefined, { height: 30 }, { hidden: true }],
  merges: ["A2:B2", "A6:A7"],
});

describe("JSE-98 setRowOrder, fileRow and viewRow", () => {
  it("fileRow and viewRow are the identity without an order", () => {
    const s = rs(orderSheet());
    for (const r of [0, 3, 6, 40, -1, 1e9, 2.5]) {
      expect(fileRow(s, r)).toBe(r);
      expect(viewRow(s, r)).toBe(r);
    }
  });

  it("a row's height, hidden flag, cells, single-row merges and hyperlinks travel with it", () => {
    const s = rs(orderSheet());
    expect(setRowOrder(s, { start: 1, rows: [3, 1, 2] })).toBe(true);
    expect(hasViewOverrides(s)).toBe(true);
    expect([fileRow(s, 1), fileRow(s, 2), fileRow(s, 3), fileRow(s, 4)]).toEqual([3, 1, 2, 4]);
    expect([viewRow(s, 1), viewRow(s, 2), viewRow(s, 3), viewRow(s, 4)]).toEqual([2, 3, 1, 4]);
    expect([rowHeight(s, 1), rowHeight(s, 2), rowHeight(s, 3)]).toEqual([0, 20, 40]);
    expect(rowTop(s, 4)).toBe(80);
    expect(rowAt(s, 20)).toBe(2);
    expect(renderCell(s, 2, 0)!.value).toBe(3);
    expect(renderCell(s, 2, 0)!.merge).toEqual({ rows: 1, cols: 2 });
    expect(renderCell(s, 2, 1)).toBeNull();
    expect(mergeAt(s, 2, 1)).toEqual({ anchor: { row: 2, col: 0 }, range: { start: { row: 2, col: 0 }, end: { row: 2, col: 1 } } });
    expect(mergeAt(s, 1, 0)).toBeNull();
    expect(mergeAt(s, 6, 0)!.anchor).toEqual({ row: 5, col: 0 }); // outside the range: unchanged
    expect(renderCell(s, 3, 0)!.hyperlink).toMatchObject({ kind: "external", allowed: true });
    expect(hasStoredRowHeight(s, 3)).toBe(true);
    expect(hasStoredRowHeight(s, 2)).toBe(false);
    expect(isRowHidden(s, 1)).toBe(true);
    expect(step(s, { row: 0, col: 0 }, "down")).toEqual({ row: 2, col: 0 });
    expect(rangeAsTsv(s, { start: { row: 1, col: 0 }, end: { row: 3, col: 0 } })).toBe("2\r\n3\r\n1");
    expect(rangeStats(s, { start: { row: 2, col: 0 }, end: { row: 3, col: 1 } })).toMatchObject({ count: 2, numericCount: 2, sum: 4 });
  });

  it("overrides set through view rows stay with their file row", () => {
    const s = rs(orderSheet());
    setRowOrder(s, { start: 1, rows: [3, 1, 2] });
    setHiddenRows(s, [[2, true]]); // file row 1
    setRowHeightOverrides(s, [[3, 10]]); // file row 2
    expect(rowHeight(s, 2)).toBe(0);
    expect(rowHeight(s, 3)).toBe(10);
    setRowOrder(s, null);
    expect([rowHeight(s, 1), rowHeight(s, 2), rowHeight(s, 3)]).toEqual([0, 10, 0]);
  });

  it("a second order replaces the first; an identity order is no order", () => {
    const s = rs(orderSheet());
    setRowOrder(s, { start: 1, rows: [3, 1, 2] });
    expect(setRowOrder(s, { start: 1, rows: [3, 1, 2] })).toBe(false);
    expect(setRowOrder(s, { start: 2, rows: [3, 2] })).toBe(true);
    expect([fileRow(s, 1), fileRow(s, 2), fileRow(s, 3)]).toEqual([1, 3, 2]);
    expect(setRowOrder(s, { start: 0, rows: [0, 1, 2] })).toBe(true);
    expect(hasViewOverrides(s)).toBe(false);
    expect(fileRow(s, 2)).toBe(2);
    expect(setRowOrder(s, { start: 0, rows: [] })).toBe(false);
    expect(setRowOrder(s, null)).toBe(false);
  });

  it("refuses a non-permutation, a range outside the extent or a multi-row merge with RangeError, changing nothing", () => {
    const s = rs(orderSheet(), { margin: { rows: 2 } });
    setRowOrder(s, { start: 1, rows: [2, 1] });
    setHiddenRows(s, [[4, true]]);
    const snapshot = (): unknown => [tops(s), lefts(s), Array.from({ length: 9 }, (_, r) => [fileRow(s, r), renderCell(s, r, 0)?.value, mergeAt(s, r, 0)])];
    const before = snapshot();
    const bad: Array<{ start: number; rows: ArrayLike<number> }> = [
      { start: 1, rows: [1, 1, 2] },
      { start: 1, rows: [1, 2, 9] },
      { start: 1, rows: [1, 2.5, 3] },
      { start: 1, rows: [0, 1, 2] },
      { start: -1, rows: [0] },
      { start: 0.5, rows: [0] },
      { start: 8, rows: [8, 9] }, // the extent is 9 rows
      { start: 4, rows: [5, 4] }, // A6:A7 spans rows 5 and 6
      { start: 6, rows: [7, 6] }, // crosses the merge's last row
      { start: 3, rows: [3, 4, 5, 6, 7] }, // contains it
    ];
    for (const order of bad) expect(() => setRowOrder(s, order)).toThrow(RangeError);
    expect(snapshot()).toEqual(before);
  });

  it("lastUsedCell is the last view row showing a row of the used range", () => {
    const s = rs({ name: "S", rows: [[1], [2], [3]] }, { margin: { rows: 5 } });
    expect(lastUsedCell(s)).toEqual({ row: 2, col: 0 });
    setRowOrder(s, { start: 0, rows: [3, 4, 5, 0, 1, 2] });
    expect(lastUsedCell(s)).toEqual({ row: 5, col: 0 });
    setRowOrder(s, { start: 1, rows: [5, 1, 2, 3, 4] });
    expect(lastUsedCell(s)).toEqual({ row: 3, col: 0 });
    setRowOrder(s, { start: 4, rows: [5, 4] });
    expect(lastUsedCell(s)).toEqual({ row: 2, col: 0 });
    setRowOrder(s, null);
    expect(lastUsedCell(s)).toEqual({ row: 2, col: 0 });
  });
});

describe("JSE-98 clearViewOverrides", () => {
  it("restores the file's view and keeps auto-fitted heights", () => {
    const sheet = orderSheet();
    const s = rs(sheet);
    const fresh = rs(sheet);
    setRowHeights(s, [[0, 44]]);
    setRowHeights(fresh, [[0, 44]]);
    expect(clearViewOverrides(s)).toBe(false);
    setRowOrder(s, { start: 1, rows: [2, 1] });
    setColWidths(s, [[0, 5]]);
    setHiddenCols(s, [[1, true]]);
    setHiddenRows(s, [[4, true]]);
    setRowHeightOverrides(s, [[0, 3]]);
    expect(clearViewOverrides(s)).toBe(true);
    expect(hasViewOverrides(s)).toBe(false);
    expect(tops(s)).toEqual(tops(fresh));
    expect(lefts(s)).toEqual(lefts(fresh));
    for (let r = 0; r < 8; r++) for (let c = 0; c < 3; c++) expect(renderCell(s, r, c)).toEqual(renderCell(fresh, r, c));
    expect(clearViewOverrides(s)).toBe(false);
  });
});

describe("JSE-98 a deep-frozen workbook", () => {
  it("every setter works without writing to the workbook", () => {
    const workbook = deepFreeze<Workbook<CellInput>>({ sheets: [orderSheet()] });
    const sheet = workbook.sheets[0]!;
    const json = JSON.stringify(workbook);
    const s = createRenderSheet(workbook, 0);
    expect(setColWidths(s, [[0, 30]])).toBe(true);
    expect(setHiddenCols(s, [[1, true]])).toBe(true);
    expect(setRowHeightOverrides(s, [[0, 30]])).toBe(true);
    expect(setHiddenRows(s, [[3, false]])).toBe(true);
    expect(setRowHeights(s, [[4, 60]])).toBe(true);
    expect(setRowOrder(s, { start: 1, rows: sortedRows(s, { first: 1, last: 3 }, [{ col: 0 }]) })).toBe(true);
    expect(renderCell(s, 1, 0)!.value).toBe(1);
    expect(clearViewOverrides(s)).toBe(true);
    expect(JSON.stringify(workbook)).toBe(json);
    expect(Object.isFrozen(sheet.rows[1]![0])).toBe(true);
  });
});

describe("JSE-98 work counters", () => {
  beforeEach(() => {
    for (const k of Object.keys(__viewWork) as Array<keyof typeof __viewWork>) __viewWork[k] = 0;
  });
  const big = (): RenderSheet => rs({ name: "Big", rows: [[1, 2]], dimension: "A1:B1048576", merges: ["A1:B1", "A3:A5", "B10:B11"] }, { margin: { rows: 0, cols: 0 } });

  it("a setter rebuilds at most the entries from the first changed index", () => {
    const s = big();
    const n = sheetExtent(s).rows;
    expect(n).toBe(1_048_576);
    setRowHeightOverrides(s, [[1_048_000, 30], [1_048_500, 31]]);
    expect(__viewWork.rowsRebuilt).toBeLessThanOrEqual(n - 1_048_000);
    __viewWork.rowsRebuilt = 0;
    setHiddenRows(s, [[1_040_000, true]]);
    expect(__viewWork.rowsRebuilt).toBeLessThanOrEqual(n - 1_040_000);
    __viewWork.rowsRebuilt = 0;
    setRowHeights(s, [[1_047_000, 50]]);
    expect(__viewWork.rowsRebuilt).toBeLessThanOrEqual(n - 1_047_000);
    // An override equal to the file's size changes no offset: the rebuild stops right after it.
    __viewWork.rowsRebuilt = 0;
    setRowHeightOverrides(s, [[100, 20]]);
    expect(__viewWork.rowsRebuilt).toBe(1);
    setColWidths(s, [[1, 10]]);
    expect(__viewWork.colsRebuilt).toBeLessThanOrEqual(1);
  });

  it("setRowOrder is one pass over its range plus one check per merge", () => {
    const s = big();
    const len = 10_000;
    const start = 500_000;
    const rows = Array.from({ length: len }, (_, i) => start + len - 1 - i);
    setRowHeightOverrides(s, [[start, 40]]);
    __viewWork.rowsRebuilt = 0;
    expect(setRowOrder(s, { start, rows })).toBe(true);
    expect(__viewWork.orderRows).toBe(len);
    expect(__viewWork.mergeChecks).toBe(3);
    expect(__viewWork.rowsRebuilt).toBeLessThanOrEqual(len);
    expect(rowHeight(s, start + len - 1)).toBe(40);
    __viewWork.rowsRebuilt = 0;
    setRowOrder(s, null);
    expect(__viewWork.rowsRebuilt).toBeLessThanOrEqual(len);
  });

  it("sortedRows makes O(n log n) comparisons", () => {
    const n = 5000;
    const s = rs({ name: "S", rows: Array.from({ length: n }, (_, i) => [(i * 7919) % 1009]) });
    sortedRows(s, { first: 0, last: n - 1 }, [{ col: 0 }]);
    expect(__viewWork.comparisons).toBeGreaterThan(0);
    expect(__viewWork.comparisons).toBeLessThanOrEqual(n * Math.ceil(Math.log2(n)));
  });
});

describe("JSE-98 sortedRows", () => {
  const err = { error: "#N/A" as const };
  const date = new Date(Date.UTC(2020, 0, 1));
  const values: CellInput[] = [5, "b", true, err, undefined as unknown as CellInput, "A", 2, false, date, "a", null as unknown as CellInput, { richText: [{ text: "c" }] }, { error: "#DIV/0!" as const }];
  const sheet = (): SheetIn => ({ name: "S", rows: values.map((v, i) => [v, i % 2]) });

  it("ascending: numbers and dates, text ignoring case, false before true, errors, empty cells last; stable", () => {
    const s = rs(sheet());
    expect(Array.from(sortedRows(s, { first: 0, last: values.length - 1 }, [{ col: 0 }]))).toEqual([6, 0, 8, 5, 9, 1, 11, 7, 2, 3, 12, 4, 10]);
  });

  it("descending reverses everything but empty cells, which stay last; ties keep file order", () => {
    const s = rs(sheet());
    expect(Array.from(sortedRows(s, { first: 0, last: values.length - 1 }, [{ col: 0, descending: true }]))).toEqual([3, 12, 2, 7, 11, 1, 5, 9, 8, 0, 6, 4, 10]);
  });

  it("several keys; a sub-range; key columns outside the extent are ignored", () => {
    const s = rs({ name: "S", rows: [["x", 2], ["y", 1], ["x", 1], ["y", 2], ["x", 3]] });
    expect(Array.from(sortedRows(s, { first: 0, last: 4 }, [{ col: 0 }, { col: 1, descending: true }]))).toEqual([4, 0, 2, 3, 1]);
    expect(Array.from(sortedRows(s, { first: 1, last: 3 }, [{ col: 1 }]))).toEqual([1, 2, 3]);
    expect(Array.from(sortedRows(s, { first: 0, last: 4 }, [{ col: 999 }, { col: -1 }]))).toEqual([0, 1, 2, 3, 4]);
    expect(Array.from(sortedRows(s, { first: 0, last: 4 }, []))).toEqual([0, 1, 2, 3, 4]);
  });

  it("reads file rows whatever row order is set, and feeds setRowOrder", () => {
    const s = rs({ name: "S", rows: [[3], [1], [2]] });
    setRowOrder(s, { start: 0, rows: [2, 0, 1] });
    const order = sortedRows(s, { first: 0, last: 2 }, [{ col: 0 }]);
    expect(Array.from(order)).toEqual([1, 2, 0]);
    setRowOrder(s, { start: 0, rows: order });
    expect([0, 1, 2].map((r) => renderCell(s, r, 0)!.value)).toEqual([1, 2, 3]);
  });

  it("refuses a range outside the extent", () => {
    const s = rs({ name: "S", rows: [[1]] }, { margin: { rows: 1 } });
    for (const range of [{ first: -1, last: 0 }, { first: 0, last: 2 }, { first: 1, last: 0 }, { first: 0.5, last: 1 }]) {
      expect(() => sortedRows(s, range, [{ col: 0 }])).toThrow(RangeError);
    }
  });

  it("honours an AbortSignal: throws its reason", () => {
    const n = 20_000;
    const s = rs({ name: "S", rows: Array.from({ length: n }, (_, i) => [(i * 7919) % 10007]) });
    const ctrl = new AbortController();
    const reason = new Error("stop");
    ctrl.abort(reason);
    expect(() => sortedRows(s, { first: 0, last: n - 1 }, [{ col: 0 }], { signal: ctrl.signal })).toThrow(reason);
    // Aborted during the sort: one read up front and four while reading 20,000 keys, then the sort's first check.
    let reads = 0;
    const late = { get aborted() { return ++reads > 5; }, reason } as unknown as AbortSignal;
    __viewWork.comparisons = 0;
    expect(() => sortedRows(s, { first: 0, last: n - 1 }, [{ col: 0 }], { signal: late })).toThrow(reason);
    expect(__viewWork.comparisons).toBeGreaterThan(0);
    expect(__viewWork.comparisons).toBeLessThanOrEqual(3 * 4096);
    const noReason = { aborted: true, reason: undefined } as unknown as AbortSignal;
    expect(() => sortedRows(s, { first: 0, last: 1 }, [{ col: 0 }], { signal: noReason })).toThrow(expect.objectContaining({ name: "AbortError" }));
  });
});

describe("JSE-98 file sizes outside Excel's limits", () => {
  const sheet = (defaultRowHeight: number | undefined, defaultColWidth: number | undefined): SheetIn => ({
    name: "S",
    rows: [["a"], ["b"], ["c"], ["d"], ["e"], ["f"]],
    ...(defaultRowHeight === undefined ? {} : { defaultRowHeight }),
    ...(defaultColWidth === undefined ? {} : { defaultColWidth }),
    rowProps: [{ height: Number.NaN }, { height: 1e9 }, { height: -4 }, { height: Number.POSITIVE_INFINITY }, { height: Number.NEGATIVE_INFINITY }, { height: 12.5 }],
    colProps: [
      { width: Number.NaN },
      { width: 1e6 },
      { width: { wpx: Number.POSITIVE_INFINITY } },
      { width: { wpx: 1e7 } },
      { width: { wch: Number.NEGATIVE_INFINITY } },
      { width: -3 },
      { width: { wpx: -8 } },
    ],
  });
  const cases: Array<[defaultRowHeight: number | undefined, defaultColWidth: number | undefined, maxDigitWidth: number]> = [
    [undefined, undefined, 7],
    [Number.NaN, Number.NaN, 9],
    [0, 0, 7],
    [1e9, 1e9, 3],
  ];
  const overrides: Array<[string, (s: RenderSheet) => void]> = [
    ["setColWidths", (s) => setColWidths(s, [[0, 10], [5, 300]])],
    ["setRowHeightOverrides", (s) => setRowHeightOverrides(s, [[0, 30], [3, 7]])],
    ["setHiddenRows", (s) => setHiddenRows(s, [[1, true], [2, false]])],
    ["setHiddenCols", (s) => setHiddenCols(s, [[2, true], [4, false]])],
    ["setRowOrder", (s) => setRowOrder(s, { start: 0, rows: [5, 4, 3, 2, 1, 0] })],
  ];
  const finite = (xs: number[]): boolean => xs.every((x) => Number.isFinite(x));

  it("stay clamped when offsets are rebuilt after each kind of override and after clearViewOverrides", () => {
    for (const [dr, dc, mdw] of cases) {
      const fresh = rs(sheet(dr, dc), { maxDigitWidth: mdw });
      expect(finite(tops(fresh))).toBe(true);
      expect(finite(lefts(fresh))).toBe(true);
      for (const [, apply] of overrides) {
        const s = rs(sheet(dr, dc), { maxDigitWidth: mdw });
        apply(s);
        expect(finite(tops(s))).toBe(true);
        expect(finite(lefts(s))).toBe(true);
        clearViewOverrides(s);
        expect(tops(s)).toEqual(tops(fresh));
        expect(lefts(s)).toEqual(lefts(fresh));
      }
      const all = rs(sheet(dr, dc), { maxDigitWidth: mdw });
      for (const [, apply] of overrides) apply(all);
      expect(finite(tops(all))).toBe(true);
      expect(finite(lefts(all))).toBe(true);
      clearViewOverrides(all);
      expect(tops(all)).toEqual(tops(fresh));
      expect(lefts(all)).toEqual(lefts(fresh));
    }
  });

  it("an override set after auto-fit rebuilds rows with the clamped file heights", () => {
    // Row 0 has no stored height and is auto-fitted, so the one-time exact rebuild starts there and
    // recomputes every out-of-range row after it.
    const fitFirst = (dr: number | undefined, dc: number | undefined): SheetIn => {
      const base = sheet(dr, dc);
      return { ...base, rows: [["fit"], ...base.rows], rowProps: [{}, ...(base.rowProps ?? [])] };
    };
    const heights = (s: RenderSheet): number[] => Array.from({ length: sheetExtent(s).rows }, (_, r) => rowHeight(s, r));
    for (const [dr, dc, mdw] of cases) {
      const fresh = rs(fitFirst(dr, dc), { maxDigitWidth: mdw });
      const s = rs(fitFirst(dr, dc), { maxDigitWidth: mdw });
      expect(setRowHeights(fresh, [[0, 40]])).toBe(setRowHeights(s, [[0, 40]]));
      expect(setColWidths(s, [[0, 10]])).toBe(true);
      expect(finite(tops(s))).toBe(true);
      const got = heights(s);
      const want = heights(fresh);
      expect(got.length).toBe(want.length);
      for (let r = 0; r < want.length; r++) expect(got[r]).toBeCloseTo(want[r]!, 9);
      expect(rowHeight(s, 2)).toBeCloseTo(MAX_ROW_PX, 9);
      clearViewOverrides(s);
      expect(lefts(s)).toEqual(lefts(fresh));
    }
  });

  it("a row keeps its clamped height when it moves under a row order", () => {
    const s = rs(sheet(undefined, undefined));
    const fresh = rs(sheet(undefined, undefined));
    setRowOrder(s, { start: 0, rows: [1, 0, 2, 3, 4, 5] });
    expect(rowHeight(s, 0)).toBe(rowHeight(fresh, 1));
    expect(rowHeight(s, 0)).toBe(MAX_ROW_PX);
    expect(rowHeight(s, 1)).toBe(rowHeight(fresh, 0));
    expect(rowHeight(s, 1)).toBe(20);
  });
});
