import { describe, expect, it } from "vitest";
import type { CellInput, ColumnWidth, Workbook } from "../../src/index";
import { colAt, colLeft, colWidth, createRenderSheet, rowAt, rowHeight, rowTop, sheetExtent, sheetSettings, type RenderSheet } from "../../src/render";

type SheetIn = Workbook<CellInput>["sheets"][number];
const rs = (sheet: Omit<SheetIn, "name">, opts = {}): RenderSheet => createRenderSheet({ sheets: [{ name: "S", ...sheet }] }, 0, opts);

const MAX_ROW_PX = (409 * 96) / 72; // 545.33
const ROW_PX = 20; // 15 pt
const MAX_COL_PX = 1790; // 255 characters at maxDigitWidth 7
const COL_PX = 64; // 8.43 characters at maxDigitWidth 7
// rowHeight and colWidth are differences of the offset table, so they may carry rounding of a few ulps.
const EPS = 1e-6;

/** Every number the geometry reports for the sheet, checked against the limits (sampled on very large extents). */
function checkGeometry(s: RenderSheet, maxColPx: number): void {
  const { rows, cols } = sheetExtent(s);
  expect(Number.isInteger(rows) && rows > 0).toBe(true);
  expect(Number.isInteger(cols) && cols > 0).toBe(true);
  const rowStep = Math.max(1, Math.floor(rows / 5000));
  for (let r = 0; r <= rows; r = r < rows && r + rowStep > rows ? rows : r + rowStep) {
    const top = rowTop(s, r);
    expect(Number.isFinite(top)).toBe(true);
    if (r < rows) {
      const h = rowHeight(s, r);
      expect(Number.isFinite(h)).toBe(true);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThanOrEqual(MAX_ROW_PX + EPS);
    }
  }
  const colStep = Math.max(1, Math.floor(cols / 5000));
  for (let c = 0; c <= cols; c = c < cols && c + colStep > cols ? cols : c + colStep) {
    const left = colLeft(s, c);
    expect(Number.isFinite(left)).toBe(true);
    if (c < cols) {
      const w = colWidth(s, c);
      expect(Number.isFinite(w)).toBe(true);
      expect(w).toBeGreaterThanOrEqual(0);
      expect(w).toBeLessThanOrEqual(maxColPx + EPS);
    }
  }
  for (const y of [-1, 0, 100, rowTop(s, rows) / 2, rowTop(s, rows) + 1]) {
    const r = rowAt(s, y);
    expect(r >= 0 && r < rows).toBe(true);
  }
  for (const x of [-1, 0, 100, colLeft(s, cols) / 2, colLeft(s, cols) + 1]) {
    const c = colAt(s, x);
    expect(c >= 0 && c < cols).toBe(true);
  }
}

describe("render: sizes outside Excel's limits are clamped (JSE-97)", () => {
  // Each input gives the clamped size: [row 0, row 1] in px.
  const rowCases: Array<[string, Omit<SheetIn, "name">, number, number]> = [
    ["row height 1e308 pt (twice)", { rows: [[1], [2]], rowProps: [{ height: 1e308 }, { height: 1e308 }] }, MAX_ROW_PX, MAX_ROW_PX],
    ["row height Infinity", { rows: [[1]], rowProps: [{ height: Infinity }] }, ROW_PX, ROW_PX],
    ["row height NaN", { rows: [[1], [2]], rowProps: [{ height: NaN }] }, ROW_PX, ROW_PX],
    ["row height -5", { rows: [[1], [2]], rowProps: [{ height: -5 }] }, 0, ROW_PX],
    ["row height 410 pt", { rows: [[1]], rowProps: [{ height: 410 }] }, MAX_ROW_PX, ROW_PX],
    ["row height 409 pt", { rows: [[1]], rowProps: [{ height: 409 }] }, MAX_ROW_PX, ROW_PX],
    ["defaultRowHeight 0", { rows: [[1], [2]], defaultRowHeight: 0 }, ROW_PX, ROW_PX],
    ["defaultRowHeight -1", { rows: [[1], [2]], defaultRowHeight: -1 }, ROW_PX, ROW_PX],
    ["defaultRowHeight NaN", { rows: [[1], [2]], defaultRowHeight: NaN }, ROW_PX, ROW_PX],
    ["defaultRowHeight Infinity", { rows: [[1], [2]], defaultRowHeight: Infinity }, ROW_PX, ROW_PX],
    ["defaultRowHeight 1e308", { rows: [[1], [2]], defaultRowHeight: 1e308 }, MAX_ROW_PX, MAX_ROW_PX],
    ["defaultRowHeight 1e308, row height NaN", { rows: [[1], [2]], defaultRowHeight: 1e308, rowProps: [{ height: NaN }] }, MAX_ROW_PX, MAX_ROW_PX],
    ["defaultRowHeight 30, row height Infinity", { rows: [[1], [2]], defaultRowHeight: 30, rowProps: [{ height: Infinity }] }, 40, 40],
  ];
  it.each(rowCases)("%s", (_name, sheet, row0, row1) => {
    const s = rs(sheet);
    expect(rowHeight(s, 0)).toBeCloseTo(row0, 9);
    expect(rowHeight(s, 1)).toBeCloseTo(row1, 9);
    const { rows } = sheetExtent(s);
    const rest = rows - 2;
    expect(rowTop(s, rows)).toBeCloseTo(row0 + row1 + rest * rowHeight(s, 2), 6);
    checkGeometry(s, MAX_COL_PX);
  });

  // Each input gives the clamped size: [column 0, column 1] in px.
  const w = (width: ColumnWidth | number) => ({ rows: [[1, 2]], colProps: [{ width: width as ColumnWidth }] });
  const colCases: Array<[string, Omit<SheetIn, "name">, number, number]> = [
    ["col width 1e6 characters", w(1e6), MAX_COL_PX, COL_PX],
    ["col width 256 characters", w(256), MAX_COL_PX, COL_PX],
    ["col width 255 characters", w(255), MAX_COL_PX, COL_PX],
    ["col width Infinity", w(Infinity), COL_PX, COL_PX],
    ["col width NaN", w(NaN), COL_PX, COL_PX],
    ["col width -3", w(-3), 0, COL_PX],
    ["col { wpx: 1e9 }", w({ wpx: 1e9 }), MAX_COL_PX, COL_PX],
    ["col { wpx: NaN }", w({ wpx: NaN }), COL_PX, COL_PX],
    ["col { wpx: -Infinity }", w({ wpx: -Infinity }), COL_PX, COL_PX],
    ["col { wpx: -10 }", w({ wpx: -10 }), 0, COL_PX],
    ["col { wch: 1e6 }", w({ wch: 1e6 }), MAX_COL_PX, COL_PX],
    ["col { wch: NaN }", w({ wch: NaN }), COL_PX, COL_PX],
    ["col width 'auto'", w("auto"), COL_PX, COL_PX],
    ["defaultColWidth 0", { rows: [[1, 2]], defaultColWidth: 0 }, COL_PX, COL_PX],
    ["defaultColWidth -2", { rows: [[1, 2]], defaultColWidth: -2 }, COL_PX, COL_PX],
    ["defaultColWidth 1e6", { rows: [[1, 2]], defaultColWidth: 1e6 }, MAX_COL_PX, MAX_COL_PX],
    ["defaultColWidth NaN", { rows: [[1, 2]], defaultColWidth: NaN }, COL_PX, COL_PX],
    ["defaultColWidth Infinity", { rows: [[1, 2]], defaultColWidth: Infinity }, COL_PX, COL_PX],
    ["defaultColWidth 20, col width NaN", { rows: [[1, 2]], defaultColWidth: 20, colProps: [{ width: NaN }] }, 145, 145],
  ];
  it.each(colCases)("%s", (_name, sheet, col0, col1) => {
    const s = rs(sheet);
    expect(colWidth(s, 0)).toBe(col0);
    expect(colWidth(s, 1)).toBe(col1);
    checkGeometry(s, MAX_COL_PX);
  });

  it("the column limit scales with maxDigitWidth", () => {
    for (const mdw of [6, 8, 11]) {
      const max = colWidth(rs({ rows: [[1]], colProps: [{ width: 255 }] }, { maxDigitWidth: mdw }), 0);
      expect(max).toBeGreaterThan(255 * mdw);
      const s = rs({ rows: [[1, 2, 3]], colProps: [{ width: 1e6 }, { width: { wpx: 1e9 } }, { width: { wch: 300 } }] }, { maxDigitWidth: mdw });
      expect([colWidth(s, 0), colWidth(s, 1), colWidth(s, 2)]).toEqual([max, max, max]);
      checkGeometry(s, max);
    }
  });

  it("hidden rows and columns stay 0 whatever their size", () => {
    const s = rs({ rows: [[1, 2]], rowProps: [{ hidden: true, height: NaN }], colProps: [{ hidden: true, width: 1e6 }] });
    expect(rowHeight(s, 0)).toBe(0);
    expect(colWidth(s, 0)).toBe(0);
  });

  // maxDigitWidth: not a finite number above 0 gives 7; a finite one is kept within [1, 1000] px.
  const base = { rows: [[1, 2], [3, 4]], colProps: [{ width: 20 }, { width: 1e6 }] };
  const mdwCases: Array<[unknown, number]> = [[0, 7], [-7, 7], [NaN, 7], [Infinity, 7], [-Infinity, 7], ["7", 7], [null, 7], [1e308, 1000], [1e-320, 1], [7.5, 7.5]];
  it.each(mdwCases)("maxDigitWidth %s is used as %s", (mdw, used) => {
    const s = rs(base, { maxDigitWidth: mdw });
    const ref = rs(base, { maxDigitWidth: used });
    checkGeometry(s, colWidth(ref, 1));
    const { cols } = sheetExtent(s);
    for (let c = 0; c <= cols; c++) expect(colLeft(s, c)).toBe(colLeft(ref, c));
  });

  // margin: missing gives the default (50 rows, 10 columns); not a finite number of 0 or more gives 0;
  // a fraction is truncated.
  const marginCases: Array<[unknown, number]> = [[NaN, 0], [Infinity, 1e308], [-Infinity, 0], [-1, 0], [1.5, 1], ["2", 0], [null, -1], [undefined, -1], [0, 0], [3, 3], [1e308, 1e308]];
  it.each(marginCases)("margin %s on each side", (m, extra) => {
    const s = rs(base, { margin: { rows: m, cols: m } });
    const { rows, cols } = sheetExtent(s);
    if (extra === 1e308) expect([rowTop(s, rows), colLeft(s, cols)].every(Number.isFinite)).toBe(true);
    else checkGeometry(s, MAX_COL_PX);
    if (extra === -1) expect([rows, cols]).toEqual([2 + 50, 2 + 10]);
    else if (extra === 1e308) expect([rows, cols]).toEqual([1_048_576, 16_384]);
    else expect([rows, cols]).toEqual([2 + extra, 2 + extra]);
  });

  // Frozen panes from the sheet view: not a finite number of 0 or more gives 0; a fraction is truncated;
  // beyond the sheet is capped at 1,048,576 rows or 16,384 columns.
  const freezeCases: Array<[unknown, number]> = [[NaN, 0], [Infinity, 0], [-1, 0], [1.5, 1], ["2", 0], [null, 0], [2e9, -1], [0, 0], [70, 70]];
  it.each(freezeCases)("view.freeze %s for rows and for columns", (n, used) => {
    for (const side of ["rows", "cols"] as const) {
      const s = rs({ ...base, view: { freeze: { [side]: n } as { rows?: number; cols?: number } } }, { margin: { rows: 3, cols: 3 } });
      const { rows, cols } = sheetExtent(s);
      checkGeometry(s, MAX_COL_PX);
      const max = side === "rows" ? 1_048_576 : 16_384;
      const extent = side === "rows" ? rows : cols;
      const other = side === "rows" ? cols : rows;
      expect(other).toBe(5);
      if (used === -1) expect(extent).toBe(max);
      else expect(extent).toBe(Math.max(2, used) + 3);
      expect(sheetSettings(s).freeze[side]).toBe(used === -1 ? max : used);
    }
  });

  it("2,000 seeded sheets: every reported number is finite and inside the limits", { timeout: 120_000 }, () => {
    let seed = 97;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const special = [0, -0, -1, -1e308, 1e308, Number.MAX_VALUE, Infinity, -Infinity, NaN, 1e-300];
    const rowPt = () => pick([rnd() * 409, 409, 409.0001, 408.99, 410, 0.01, ...special]);
    const colChars = () => pick([rnd() * 255, 255, 255.0001, 254.99, 256, 0.01, 8.43, ...special]);
    const colPx = (max: number) => pick([rnd() * max, max, max + 0.5, max - 1, 1, ...special]);
    const mdws: unknown[] = [7, 6, 7.5, 8, 11, 0, -7, NaN, Infinity, -Infinity, 1e308, "7", null, undefined];
    const margins: unknown[] = [0, 1, 2, 1.5, NaN, Infinity, -1, "2", null];
    const usedFreeze = (n: unknown, max: number) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.min(max, Math.trunc(n)) : 0);
    const usedMargin = (m: unknown, fallback: number) =>
      m === undefined || m === null ? fallback : typeof m === "number" && m >= 0 ? Math.trunc(m) : 0; // Infinity reaches the end of the sheet
    for (let i = 0; i < 2000; i++) {
      const mdw = pick(mdws);
      const max = colWidth(rs({ rows: [[1]], colProps: [{ width: 255 }] }, { maxDigitWidth: mdw }), 0);
      const nRows = 1 + Math.floor(rnd() * 6);
      const nCols = 1 + Math.floor(rnd() * 6);
      const sheet: Omit<SheetIn, "name"> = {
        rows: Array.from({ length: nRows }, () => Array.from({ length: nCols }, () => 1)),
        rowProps: Array.from({ length: nRows }, () => (rnd() < 0.2 ? undefined : { height: rowPt(), hidden: rnd() < 0.05 })),
        colProps: Array.from({ length: nCols }, () => {
          const form = rnd();
          if (form < 0.15) return undefined;
          const width: ColumnWidth = form < 0.45 ? colChars() : form < 0.7 ? { wch: colChars() } : form < 0.95 ? { wpx: colPx(max) } : "auto";
          return { width, hidden: rnd() < 0.05 };
        }),
      };
      if (rnd() < 0.5) sheet.defaultRowHeight = rowPt();
      if (rnd() < 0.5) sheet.defaultColWidth = colChars();
      const margin = { rows: pick(margins), cols: pick(margins) };
      const freezes: unknown[] = [undefined, 0, 1, 3, 1.5, NaN, Infinity, -1, "2", null, 2e9];
      const freeze = { rows: pick(freezes), cols: pick(freezes) };
      if (rnd() < 0.3) sheet.view = { freeze: freeze as { rows?: number; cols?: number } };
      const s = rs(sheet, { maxDigitWidth: mdw, margin });
      checkGeometry(s, max);
      // Rows and columns without a size of their own use a default that is never 0 (a positive default far
      // below a pixel, such as 1e-300 pt, is kept as given and may vanish in the offset sums).
      const { rows, cols } = sheetExtent(s);
      const fr = sheet.view ? usedFreeze(freeze.rows, 1_048_576) : 0;
      const fc = sheet.view ? usedFreeze(freeze.cols, 16_384) : 0;
      expect(rows).toBe(Math.min(1_048_576, Math.max(nRows, fr) + usedMargin(margin.rows, 50)));
      expect(cols).toBe(Math.min(16_384, Math.max(nCols, fc) + usedMargin(margin.cols, 10)));
      const tinyDefault = sheet.defaultRowHeight! > 0 && sheet.defaultRowHeight! < 1e-6;
      if (rows > Math.max(nRows, fr) && !tinyDefault) expect(rowHeight(s, rows - 1)).toBeGreaterThan(0);
      if (cols > Math.max(nCols, fc)) expect(colWidth(s, cols - 1)).toBeGreaterThan(0);
    }
  });
});
