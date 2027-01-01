/**
 * View overrides against a reference model (JSE-98): after every override call, the handle must answer
 * exactly as an unchanged createRenderSheet does on a copy of the workbook with the same sizes, hidden
 * flags and row order written into the model itself. Seeded; VIEW_FUZZ_SEQUENCES sets the count
 * (default 300) and VIEW_FUZZ_SEED the first seed.
 *
 * Offsets are compared exactly whenever an override is set. While none is, auto-fit keeps 2.7.4's
 * incremental arithmetic on purpose (pinned bit for bit in view-overrides.autofit.test.ts), which can
 * differ from a from-scratch prefix sum in the last bits: there offsets may differ by at most 1e-9 px,
 * and hit testing is sampled away from row boundaries.
 */
import { describe, expect, it } from "vitest";
import { decodeRange, encodeRange, type Cell, type CellInput, type ColumnProps, type RowProps, type Style, type Workbook } from "../../src/index";
import { formatCell } from "../../src/format";
import {
  clearViewOverrides,
  colAt,
  colLeft,
  createRenderSheet,
  edge,
  fileRow,
  hasViewOverrides,
  lastUsedCell,
  mergeAt,
  rangeAsHtml,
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
  step,
  viewRow,
  type RenderDirection,
  type RenderOptions,
  type RenderSheet,
} from "../../src/render";
import { deepFreeze, prng } from "./view-helpers";

type Sheet = Workbook<CellInput>["sheets"][number];
type Rand = ReturnType<typeof prng>;

const SEQUENCES = Number(process.env.VIEW_FUZZ_SEQUENCES ?? 300);
const FIRST_SEED = Number(process.env.VIEW_FUZZ_SEED ?? 1);
const MAX_CALLS = 50;
const MAX_ROW_PX = (409 * 96) / 72;
const MAX_COL_PX = 1790;
const DIRS: RenderDirection[] = ["up", "down", "left", "right"];

// ---------------------------------------------------------------------------
// Generated sheets

const STYLES: Style[] = [
  { font: { bold: true } },
  { fill: "FFFF00", border: { bottom: { style: "thick" } } },
  { border: { top: { style: "thin" }, left: { style: "dashed", color: "FF0000" } } },
  { alignment: { horizontal: "center", wrapText: true }, border: { right: { style: "medium" } } },
  { font: { italic: true, color: "0000FF" }, numFmt: "0.00" },
];

function genCell(rnd: Rand, sheetName: string): CellInput | undefined {
  const k = rnd.int(0, 13);
  const style = rnd.chance(0.3) ? rnd.pick(STYLES) : undefined;
  const withStyle = (c: Cell): Cell => (style ? { ...c, style } : c);
  switch (k) {
    case 0:
    case 1:
    case 2:
      return undefined;
    case 3:
      return rnd.int(-50, 50);
    case 4:
      return withStyle({ value: rnd.int(-1000, 1000) / 8 });
    case 5:
      return rnd.pick(["a", "B", "b", "Apple", "zeta", "", "x\ty", 'q"t']);
    case 6:
      return withStyle({ value: rnd.chance(0.5) });
    case 7:
      return withStyle({ value: { error: rnd.pick(["#N/A", "#DIV/0!"] as const) } });
    case 8:
      return withStyle({ value: new Date(Date.UTC(2000 + rnd.int(0, 30), rnd.int(0, 11), rnd.int(1, 28))) });
    case 9:
      return withStyle({ value: { richText: [{ text: "r" }, { text: String(rnd.int(0, 9)), font: { bold: true } }] } });
    case 10:
      return withStyle({ formula: "A1+1", ...(rnd.chance(0.5) ? { value: rnd.int(0, 9) } : {}) });
    case 11:
      return withStyle({ value: `link${rnd.int(0, 9)}`, hyperlink: rnd.chance(0.5) ? "https://example.com/x" : { location: `'${sheetName}'!B2` } });
    case 12:
      return style ? { style } : undefined;
    default:
      return { value: rnd.int(0, 5), style: rnd.pick(STYLES) };
  }
}

function genSheet(rnd: Rand): { sheet: Sheet; options: RenderOptions } {
  const name = "Data";
  const nRows = rnd.int(1, 22);
  const nCols = rnd.int(1, 7);
  const rows: Sheet["rows"] = [];
  for (let r = 0; r < nRows; r++) {
    if (r < nRows - 1 && rnd.chance(0.1)) continue; // a missing row; the last row always exists
    const row: Array<CellInput | undefined> = [];
    for (let c = 0; c < nCols; c++) {
      const v = genCell(rnd, name);
      if (v !== undefined) row[c] = v;
    }
    rows[r] = row;
  }
  rows.length = nRows;
  if (!rows[nRows - 1]) rows[nRows - 1] = [];
  const rowProps: Array<RowProps | undefined> = [];
  for (let r = 0; r < nRows + 4; r++) {
    if (!rnd.chance(0.35)) continue;
    const p: RowProps = {};
    if (rnd.chance(0.5)) p.height = rnd.int(0, 60) * 0.75; // integer px
    if (rnd.chance(0.35)) p.hidden = true;
    if (rnd.chance(0.25)) p.style = rnd.pick(STYLES);
    rowProps[r] = p;
  }
  const colProps: Array<ColumnProps | undefined> = [];
  for (let c = 0; c < nCols + 2; c++) {
    if (!rnd.chance(0.4)) continue;
    const p: ColumnProps = {};
    const w = rnd.int(0, 3);
    if (w === 1) p.width = rnd.int(0, 40) / 2;
    else if (w === 2) p.width = { wpx: rnd.int(0, 200) };
    else if (w === 3) p.width = { wch: rnd.int(1, 30) };
    if (rnd.chance(0.3)) p.hidden = true;
    if (rnd.chance(0.2)) p.style = rnd.pick(STYLES);
    colProps[c] = p;
  }
  // Non-overlapping merges inside the rows present: single-row ones, and some taller ones.
  const taken = new Set<string>();
  const merges: string[] = [];
  const nMerges = rnd.int(0, 5);
  for (let i = 0; i < nMerges; i++) {
    const r0 = rnd.int(0, nRows - 1);
    const c0 = rnd.int(0, nCols - 1);
    const tall = rnd.chance(0.35);
    const r1 = Math.min(nRows - 1, r0 + (tall ? rnd.int(1, 3) : 0));
    const c1 = Math.min(nCols - 1, c0 + rnd.int(tall ? 0 : 1, 2));
    if (r1 === r0 && c1 === c0) continue;
    const cells: string[] = [];
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) cells.push(`${r},${c}`);
    if (cells.some((x) => taken.has(x))) continue;
    for (const x of cells) taken.add(x);
    merges.push(encodeRange({ start: { row: r0, col: c0 }, end: { row: r1, col: c1 } }));
  }
  const sheet: Sheet = { name, rows, rowProps, colProps, merges };
  if (rnd.chance(0.5)) sheet.defaultRowHeight = rnd.pick([12, 15, 18, 20.25]);
  if (rnd.chance(0.4)) sheet.view = { freeze: { rows: rnd.int(0, nRows + 3), cols: rnd.int(0, nCols + 1) } };
  if (rnd.chance(0.3)) sheet.dimension = encodeRange({ start: { row: 0, col: 0 }, end: { row: nRows - 1, col: nCols - 1 } });
  const options: RenderOptions = { margin: { rows: rnd.int(0, 4), cols: rnd.int(0, 2) } };
  if (rnd.chance(0.5)) options.format = formatCell;
  return { sheet, options };
}

// ---------------------------------------------------------------------------
// The test's own record of the overrides, keyed by file row (rows travel), and the reference built from it

interface Model {
  colW: Map<number, number>;
  colHid: Map<number, boolean>;
  rowH: Map<number, number>;
  rowHid: Map<number, boolean>;
  fit: Map<number, number>;
  order: { start: number; rows: number[] } | null;
}

const mFile = (m: Model, v: number): number => (m.order && v >= m.order.start && v < m.order.start + m.order.rows.length ? m.order.rows[v - m.order.start]! : v);
const mView = (m: Model, f: number): number => (m.order && f >= m.order.start && f < m.order.start + m.order.rows.length ? m.order.start + m.order.rows.indexOf(f) : f);

/** px (an integer, the default row height or 409 pt) as points that convert back to exactly px. */
function pxToPt(px: number, sheet: Sheet): number {
  if (px === MAX_ROW_PX) return 409;
  const def = sheet.defaultRowHeight ?? 15;
  if (px === (def * 96) / 72) return def;
  expect(Number.isInteger(px)).toBe(true);
  return px * 0.75;
}

function referenceWorkbook(wb: Workbook<CellInput>, m: Model, extentRows: number, extentCols: number): Workbook<CellInput> {
  const sh = wb.sheets[0]!;
  const rows = Array.from({ length: sh.rows.length }, (_, v) => sh.rows[mFile(m, v)]);
  const rowProps: Array<RowProps | undefined> = [];
  for (let v = 0; v < extentRows; v++) {
    const f = mFile(m, v);
    const base = sh.rowProps?.[f];
    const hid = m.rowHid.get(f);
    const h = m.rowH.get(f);
    const fit = m.fit.get(f);
    if (hid === undefined && h === undefined && (fit === undefined || base?.height !== undefined)) {
      rowProps[v] = base;
      continue;
    }
    const p: RowProps = { ...base };
    if (hid !== undefined) p.hidden = hid;
    if (h !== undefined) p.height = pxToPt(h, sh);
    else if (base?.height === undefined && fit !== undefined) p.height = pxToPt(fit, sh);
    rowProps[v] = p;
  }
  const colProps: Array<ColumnProps | undefined> = [];
  for (let c = 0; c < extentCols; c++) {
    const base = sh.colProps?.[c];
    const hid = m.colHid.get(c);
    const w = m.colW.get(c);
    if (hid === undefined && w === undefined) {
      colProps[c] = base;
      continue;
    }
    const p: ColumnProps = { ...base };
    if (hid !== undefined) p.hidden = hid;
    if (w !== undefined) p.width = { wpx: w };
    colProps[c] = p;
  }
  const merges = (sh.merges ?? []).map((ref) => {
    const g = decodeRange(ref);
    if (g.start.row !== g.end.row) return ref;
    const v = mView(m, g.start.row);
    return encodeRange({ start: { row: v, col: g.start.col }, end: { row: v, col: g.end.col } });
  });
  const sheet: Sheet = { ...sh, rows, rowProps, colProps, merges };
  return { ...wb, sheets: [sheet] };
}

// ---------------------------------------------------------------------------
// Comparison

const json = (x: unknown): string => JSON.stringify(x, (_k, v: unknown) => (v === undefined ? "<undefined>" : v));

function compare(s: RenderSheet, ref: RenderSheet, m: Model, rnd: Rand, where: string): void {
  const fail = (what: string, got: unknown, want: unknown): never => {
    expect({ where, what, got }).toEqual({ where, what, got: want });
    throw new Error("unreachable");
  };
  const ext = sheetExtent(s);
  if (json(ext) !== json(sheetExtent(ref))) fail("extent", ext, sheetExtent(ref));
  let exact = true;
  for (let r = 0; r <= ext.rows; r++) {
    if (rowTop(s, r) === rowTop(ref, r)) continue;
    exact = false;
    if (hasViewOverrides(s) || !(Math.abs(rowTop(s, r) - rowTop(ref, r)) <= 1e-9)) fail(`rowTop ${r}`, rowTop(s, r), rowTop(ref, r));
  }
  for (let c = 0; c <= ext.cols; c++) if (colLeft(s, c) !== colLeft(ref, c)) fail(`colLeft ${c}`, colLeft(s, c), colLeft(ref, c));
  const totalH = rowTop(s, ext.rows);
  const totalW = colLeft(s, ext.cols);
  const ys = [-5, 0, totalH + 5];
  if (exact) {
    ys.push(totalH);
    for (let r = 0; r < ext.rows; r++) ys.push(rowTop(s, r), rowTop(s, r) - 0.5);
  } else for (let r = 0; r < ext.rows; r++) if (rowHeight(s, r) > 0.01) ys.push(rowTop(s, r) + rowHeight(s, r) / 2);
  for (let i = 0; i < 20; i++) ys.push(rnd.next() * (totalH + 10) - 5);
  for (const y of ys) if (rowAt(s, y) !== rowAt(ref, y)) fail(`rowAt ${y}`, rowAt(s, y), rowAt(ref, y));
  const xs = [-5, 0, totalW, totalW + 5];
  for (let c = 0; c < ext.cols; c++) xs.push(colLeft(s, c), colLeft(s, c) - 0.5);
  for (const x of xs) if (colAt(s, x) !== colAt(ref, x)) fail(`colAt ${x}`, colAt(s, x), colAt(ref, x));
  for (let r = 0; r < ext.rows; r++) {
    for (let c = 0; c < ext.cols; c++) {
      const a = json(renderCell(s, r, c));
      const b = json(renderCell(ref, r, c));
      if (a !== b) fail(`renderCell ${r},${c}`, renderCell(s, r, c), renderCell(ref, r, c));
      const ma = json(mergeAt(s, r, c));
      const mb = json(mergeAt(ref, r, c));
      if (ma !== mb) fail(`mergeAt ${r},${c}`, mergeAt(s, r, c), mergeAt(ref, r, c));
    }
  }
  for (let i = 0; i < 6; i++) {
    const from = { row: rnd.int(0, ext.rows - 1), col: rnd.int(0, ext.cols - 1) };
    for (const d of DIRS) {
      if (json(step(s, from, d)) !== json(step(ref, from, d))) fail(`step ${json(from)} ${d}`, step(s, from, d), step(ref, from, d));
      if (json(edge(s, from, d)) !== json(edge(ref, from, d))) fail(`edge ${json(from)} ${d}`, edge(s, from, d), edge(ref, from, d));
    }
  }
  const ranges = [{ start: { row: 0, col: 0 }, end: { row: ext.rows - 1, col: ext.cols - 1 } }];
  for (let i = 0; i < 2; i++) {
    ranges.push({ start: { row: rnd.int(0, ext.rows - 1), col: rnd.int(0, ext.cols - 1) }, end: { row: rnd.int(0, ext.rows - 1), col: rnd.int(0, ext.cols - 1) } });
  }
  for (const range of ranges) {
    if (rangeAsTsv(s, range) !== rangeAsTsv(ref, range)) fail(`tsv ${json(range)}`, rangeAsTsv(s, range), rangeAsTsv(ref, range));
    const raw = { values: "raw" as const };
    if (rangeAsTsv(s, range, raw) !== rangeAsTsv(ref, range, raw)) fail(`raw tsv ${json(range)}`, rangeAsTsv(s, range, raw), rangeAsTsv(ref, range, raw));
    if (rangeAsHtml(s, range) !== rangeAsHtml(ref, range)) fail(`html ${json(range)}`, rangeAsHtml(s, range), rangeAsHtml(ref, range));
    if (json(rangeStats(s, range)) !== json(rangeStats(ref, range))) fail(`stats ${json(range)}`, rangeStats(s, range), rangeStats(ref, range));
  }
  if (json(lastUsedCell(s)) !== json(lastUsedCell(ref))) fail("lastUsedCell", lastUsedCell(s), lastUsedCell(ref));
  for (let v = 0; v < ext.rows; v++) {
    if (fileRow(s, v) !== mFile(m, v)) fail(`fileRow ${v}`, fileRow(s, v), mFile(m, v));
    if (viewRow(s, v) !== mView(m, v)) fail(`viewRow ${v}`, viewRow(s, v), mView(m, v));
  }
  const any = m.colW.size + m.colHid.size + m.rowH.size + m.rowHid.size > 0 || m.order !== null;
  if (hasViewOverrides(s) !== any) fail("hasViewOverrides", hasViewOverrides(s), any);
}

// ---------------------------------------------------------------------------
// One sequence

const clampTo = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

function runSequence(seed: number): number {
  const rnd = prng(seed);
  const { sheet, options } = genSheet(rnd);
  const wb = deepFreeze<Workbook<CellInput>>({ sheets: [sheet] });
  const sh = wb.sheets[0]!;
  const s = createRenderSheet(wb, 0, options);
  const { rows: R, cols: C } = sheetExtent(s);
  const L = sh.rows.length;
  const defaultPx = ((sh.defaultRowHeight ?? 15) * 96) / 72;
  const multiRow = (sh.merges ?? []).map(decodeRange).filter((g) => g.end.row > g.start.row);
  const m: Model = { colW: new Map(), colHid: new Map(), rowH: new Map(), rowHid: new Map(), fit: new Map(), order: null };
  const check = (where: string): void => compare(s, createRenderSheet(referenceWorkbook(wb, m, R, C), 0, options), m, rnd, `seed ${seed}, ${where}`);
  check("start");
  const calls = rnd.int(1, MAX_CALLS);
  const rowIndex = (): number => (rnd.chance(0.05) ? rnd.pick([-1, R, 0.5]) : rnd.int(0, R - 1));
  const colIndex = (): number => (rnd.chance(0.05) ? rnd.pick([-1, C, 1.5]) : rnd.int(0, C - 1));
  const valid = (i: number, n: number): boolean => Number.isInteger(i) && i >= 0 && i < n;
  for (let call = 0; call < calls; call++) {
    const op = rnd.int(0, 9);
    let where = `call ${call}`;
    if (op === 0 || op === 1) {
      const list: Array<[number, number | null]> = [];
      for (let i = rnd.int(1, 4); i > 0; i--) list.push([colIndex(), rnd.chance(0.25) ? null : rnd.chance(0.05) ? Number.NaN : rnd.int(-10, 2000)]);
      where += ` setColWidths ${json(list)}`;
      setColWidths(s, list);
      for (const [c, px] of list) {
        if (!valid(c, C) || Number.isNaN(px)) continue;
        if (px === null) m.colW.delete(c);
        else m.colW.set(c, clampTo(px, 0, MAX_COL_PX));
      }
    } else if (op === 2) {
      const list: Array<[number, boolean | null]> = [];
      for (let i = rnd.int(1, 3); i > 0; i--) list.push([colIndex(), rnd.pick([true, false, null])]);
      where += ` setHiddenCols ${json(list)}`;
      setHiddenCols(s, list);
      for (const [c, h] of list) {
        if (!valid(c, C)) continue;
        if (h === null) m.colHid.delete(c);
        else m.colHid.set(c, h);
      }
    } else if (op === 3 || op === 4) {
      const list: Array<[number, number | null]> = [];
      for (let i = rnd.int(1, 4); i > 0; i--) list.push([rowIndex(), rnd.chance(0.25) ? null : rnd.int(-5, 600)]);
      where += ` setRowHeightOverrides ${json(list)}`;
      setRowHeightOverrides(s, list);
      for (const [r, px] of list) {
        if (!valid(r, R)) continue;
        const f = mFile(m, r);
        if (px === null) m.rowH.delete(f);
        else m.rowH.set(f, clampTo(px, 0, MAX_ROW_PX));
      }
    } else if (op === 5) {
      const list: Array<[number, boolean | null]> = [];
      for (let i = rnd.int(1, 4); i > 0; i--) list.push([rowIndex(), rnd.pick([true, false, null])]);
      where += ` setHiddenRows ${json(list)}`;
      setHiddenRows(s, list);
      for (const [r, h] of list) {
        if (!valid(r, R)) continue;
        const f = mFile(m, r);
        if (h === null) m.rowHid.delete(f);
        else m.rowHid.set(f, h);
      }
    } else if (op === 6) {
      const list: Array<[number, number]> = [];
      for (let i = rnd.int(1, 4); i > 0; i--) list.push([rowIndex(), rnd.int(0, 700)]);
      where += ` setRowHeights ${json(list)}`;
      // Each entry is compared with the row's height before the call, as 2.7.4 does; without overrides that
      // height is read back from the offsets (2.7.4's arithmetic), else it is the exact one.
      const plain = !hasViewOverrides(s);
      const before = Array.from({ length: R }, (_, r) => rowHeight(s, r));
      setRowHeights(s, list);
      const updates = new Map<number, number>();
      for (const [r, px] of list) {
        if (!valid(r, R)) continue;
        const f = mFile(m, r);
        if (sh.rowProps?.[f]?.height !== undefined || m.rowH.has(f)) continue;
        if (m.rowHid.get(f) ?? sh.rowProps?.[f]?.hidden) continue;
        const current = plain ? before[r]! : (m.fit.get(f) ?? defaultPx);
        if (current === 0) continue;
        const next = Math.min(MAX_ROW_PX, Math.max(defaultPx, px));
        if (next !== current) updates.set(f, next);
      }
      for (const [f, px] of updates) m.fit.set(f, px);
    } else if (op === 7 || op === 8) {
      if (rnd.chance(0.15)) {
        where += " setRowOrder null";
        setRowOrder(s, null);
        m.order = null;
      } else {
        // Ranges inside the rows the sheet has, so the reference keeps the same used range.
        const start = rnd.int(0, L - 1);
        const len = rnd.int(0, L - start);
        const rows = Array.from({ length: len }, (_, i) => start + i);
        for (let i = len - 1; i > 0; i--) {
          const j = rnd.int(0, i);
          [rows[i], rows[j]] = [rows[j]!, rows[i]!];
        }
        let bad = false;
        if (len > 1 && rnd.chance(0.1)) {
          rows[0] = rows[1]!; // not a permutation
          bad = true;
        }
        if (len > 0 && multiRow.some((g) => g.start.row <= start + len - 1 && g.end.row >= start)) bad = true;
        where += ` setRowOrder ${json({ start, rows })}`;
        if (bad) {
          expect(() => setRowOrder(s, { start, rows }), where).toThrow(RangeError);
        } else {
          setRowOrder(s, { start, rows });
          m.order = len === 0 || rows.every((f, i) => f === start + i) ? null : { start, rows };
        }
      }
    } else {
      where += " clearViewOverrides";
      clearViewOverrides(s);
      m.colW.clear();
      m.colHid.clear();
      m.rowH.clear();
      m.rowHid.clear();
      m.order = null;
    }
    check(where);
  }
  return calls;
}

describe("JSE-98 view overrides against a reference model", () => {
  it(`${SEQUENCES} seeded sequences of up to ${MAX_CALLS} calls agree after every call`, () => {
    let calls = 0;
    for (let i = 0; i < SEQUENCES; i++) calls += runSequence(FIRST_SEED + i);
    expect(calls).toBeGreaterThan(SEQUENCES);
  }, 600_000);
});
