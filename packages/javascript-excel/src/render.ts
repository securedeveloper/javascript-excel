/**
 * javascript-excel/render: the render model a spreadsheet viewer draws from
 * (docs/api.md §5.8). Geometry, merges, concrete styles, border edges,
 * display text, formula text, hyperlinks, keyboard movement and copy, all
 * computed from a read workbook. Framework-free, no DOM. Per-cell work is
 * lazy: creating a RenderSheet costs O(rows + columns + merges × log merges),
 * whatever the merges' size.
 *
 * @module javascript-excel/render
 */

export type { BorderStyle, Cell, CellInput, CellType, CellValue, PatternType, Workbook } from "./model";

import { decodeCell, decodeRange, MAX_COLS, MAX_ROWS } from "./address";
import { cellText } from "./cells";
import { resolveColor } from "./colors";
import { dateToSerial } from "./dates";
import { MergeLookup } from "./internal/render/merge-lookup";
import { __viewWork } from "./internal/render/view-work";
import type { BorderSide, BorderStyle, Cell, CellInput, CellType, CellValue, Color, Font, PatternType, Sheet, Style, Workbook } from "./model";

// ---------------------------------------------------------------------------
// Public types

/** Any function with this shape; `formatCell` from javascript-excel/format fits. */
export type RenderFormatter = (
  cell: Cell,
  options: { locale?: string | undefined; date1904?: boolean | undefined; indexedColors?: readonly string[] | undefined },
) => { text: string; color?: string | undefined; fill?: { char: string; at: number } | undefined; align?: "left" | "center" | "right" | undefined };

/** Options for `createRenderSheet`. */
export interface RenderOptions {
  /** Display text. Pass `formatCell` from javascript-excel/format; default: `cellText` (raw values). */
  format?: RenderFormatter | undefined;
  /** Passed to `format`. Default 'en-US'. */
  locale?: string | undefined;
  /** Pixels of the default font's widest digit at 100 %. Default 7 (Calibri 11, §3.3). */
  maxDigitWidth?: number | undefined;
  /** Empty rows and columns after the used range. Default 50 rows, 10 columns. */
  margin?: { rows?: number | undefined; cols?: number | undefined } | undefined;
  /** External hyperlink schemes that may be opened. Default ['http', 'https', 'mailto']. */
  hyperlinkSchemes?: readonly string[] | undefined;
}

/** An opaque handle; its caches live with it. */
export interface RenderSheet {
  readonly sheet: number;
  readonly name: string;
}

export interface CellRef {
  row: number;
  col: number;
}
/** An inclusive range, start <= end. */
export interface RangeRef {
  start: CellRef;
  end: CellRef;
}

export interface RenderFont {
  family: string;
  sizePt: number;
  color: string;
  bold: boolean;
  italic: boolean;
  underline: "none" | "single" | "double" | "singleAccounting" | "doubleAccounting";
  strike: boolean;
  vertAlign: "baseline" | "superscript" | "subscript";
}
export interface RenderBorder {
  style: BorderStyle;
  color: string;
}
export interface RenderEdges {
  top?: RenderBorder | undefined;
  left?: RenderBorder | undefined;
  right?: RenderBorder | undefined;
  bottom?: RenderBorder | undefined;
}
export type RenderBackground =
  | { kind: "none" }
  | { kind: "solid"; color: string }
  | { kind: "pattern"; pattern: PatternType; fg: string; bg: string }
  | { kind: "gradient"; gradient: "linear" | "path"; degree: number; stops: Array<{ position: number; color: string }> };
export interface RenderStyle {
  font: RenderFont;
  background: RenderBackground;
  border: {
    top?: RenderBorder | undefined;
    right?: RenderBorder | undefined;
    bottom?: RenderBorder | undefined;
    left?: RenderBorder | undefined;
    diagonalUp?: RenderBorder | undefined;
    diagonalDown?: RenderBorder | undefined;
  };
  align: {
    horizontal: "general" | "left" | "center" | "right" | "fill" | "justify" | "centerContinuous" | "distributed";
    vertical: "top" | "center" | "bottom" | "justify" | "distributed";
    wrap: boolean;
    shrink: boolean;
    indent: number;
    rotation: number | "vertical";
    direction: "auto" | "ltr" | "rtl";
  };
}
export type RenderHyperlink =
  | { kind: "external"; href: string; allowed: true; tooltip?: string | undefined }
  | { kind: "external"; href: string; allowed: false; reason: "scheme" | "malformed"; tooltip?: string | undefined }
  | { kind: "internal"; sheet: number | null; ref: string; tooltip?: string | undefined };

export interface RenderCell {
  text: string;
  runs?: Array<{ text: string; font: RenderFont }> | undefined;
  value: CellValue | null;
  type: CellType;
  formula?: string | undefined;
  arrayFormula?: boolean | undefined;
  noCachedValue?: boolean | undefined;
  style: RenderStyle;
  edges: RenderEdges;
  merge?: { rows: number; cols: number } | undefined;
  hyperlink?: RenderHyperlink | undefined;
  align: "left" | "center" | "right";
  color?: string | undefined;
  fill?: { char: string; at: number } | undefined;
}

export interface SheetSettings {
  freeze: { rows: number; cols: number };
  rightToLeft: boolean;
  showGridLines: boolean;
  showHeaders: boolean;
  zoom: number;
  activeCell: CellRef;
  selection: RangeRef | null;
  tabColor: string | null;
}

export interface RangeStats {
  count: number;
  numericCount: number;
  sum: number;
  average: number | null;
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// State

interface Merge {
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}

interface State {
  wb: Workbook<CellInput>;
  sh: Sheet<CellInput>;
  rows: number;
  cols: number;
  usedRows: number;
  usedCols: number;
  rowTops: Float64Array;
  /** Default row height in pt, clamped; a file row height that isn't finite falls back to it. */
  defaultRowPt: number;
  /** Default row height in px at zoom 100 %, the floor for auto-fitted rows. */
  defaultRowPx: number;
  colLefts: Float64Array;
  /** Pixels of the default font's widest digit, for the file's column widths. */
  mdw: number;
  /** The default column width in characters, clamped; a file column width that isn't finite falls back to it. */
  defaultColChars: number;
  /** The default column width in px. */
  defaultColPx: number;
  merges: Merge[];
  mergeLookup: MergeLookup;
  format: RenderFormatter | undefined;
  locale: string;
  schemes: Set<string>;
  defaultFont: Font;
  styles: WeakMap<object, RenderStyle>;
  plain: RenderStyle;
  cells: Map<number, RenderCell | null>;
  /** View overrides (§5.8.1): created by the first setter call, so a handle without overrides stays as small as before. */
  v: View | null;
  /** Auto-fitted heights (`setRowHeights`) in px by file row, sparse. Not an override. */
  fit: Map<number, number> | null;
  /**
   * False once `setRowHeights` has changed the offsets incrementally (2.7's arithmetic, kept while no
   * override exists): the first override then rebuilds every row offset from the exact heights.
   */
  rowsExact: boolean;
  /** Row order: the file row at view row v.orderStart + i; null when the file's order applies. */
  order: Int32Array | null;
}

/** View overrides. Row entries are indexed by file row, so they travel with the row under a row order. Arrays are created on first use and dropped when empty. */
interface View {
  /** Column width overrides in px; NaN: none. */
  colW: Float64Array | null;
  colWn: number;
  /** Column hidden overrides: 0 none, 1 hidden, 2 shown. */
  colHid: Int8Array | null;
  colHidn: number;
  /** Row height overrides in px by file row; NaN: none. */
  rowH: Float64Array | null;
  rowHn: number;
  /** Row hidden overrides by file row: 0 none, 1 hidden, 2 shown. */
  rowHid: Int8Array | null;
  rowHidn: number;
  /** File row to view row inside the ordered range. */
  inv: Int32Array | null;
  orderStart: number;
  /** The last view row showing a row of the used range, under the row order. */
  lastUsedView: number;
}

const newView = (): View => ({ colW: null, colWn: 0, colHid: null, colHidn: 0, rowH: null, rowHn: 0, rowHid: null, rowHidn: 0, inv: null, orderStart: 0, lastUsedView: 0 });
const vw = (st: State): View => (st.v ??= newView());


const states = new WeakMap<RenderSheet, State>();
const CELL_CACHE = 20_000;
const key = (r: number, c: number): number => r * MAX_COLS + c;

function state(s: RenderSheet): State {
  const st = states.get(s);
  if (!st) throw new TypeError("Not a RenderSheet: create one with createRenderSheet().");
  return st;
}

// ---------------------------------------------------------------------------
// Creation and geometry

const asCell = (c: unknown): Cell | undefined => {
  if (c === undefined || c === null) return undefined;
  if (typeof c !== "object" || c instanceof Date || "error" in c || "richText" in c) return { value: c as CellValue };
  return c as Cell;
};

function charsToPx(chars: number, mdw: number): number {
  if (!(chars > 0)) return 0;
  const fileWidth = Math.trunc(((chars * mdw + 5) / mdw) * 256) / 256;
  return Math.trunc(((256 * fileWidth + Math.trunc(128 / mdw)) / 256) * mdw);
}

// Sizes are clamped to Excel's limits (409 pt rows, 255-character columns) so that the geometry is always
// finite. In-range sizes pass through unchanged; the model itself keeps what the file says.

/** A sheet's default row height in points: 15 when not finite or 0 or less, at most 409. */
function clampDefaultRowHeightPt(pt: unknown): number {
  if (typeof pt !== "number" || !Number.isFinite(pt) || pt <= 0) return 15;
  return Math.min(409, pt);
}

/** A row height in points: `defaultPt` when not finite, else within [0, 409]. */
function clampRowHeightPt(pt: unknown, defaultPt: number): number {
  if (typeof pt !== "number" || !Number.isFinite(pt)) return defaultPt;
  return Math.min(409, Math.max(0, pt));
}

/** A sheet's default column width in characters: 8.43 when not finite or 0 or less, at most 255. */
function clampDefaultColWidthChars(chars: unknown): number {
  if (typeof chars !== "number" || !Number.isFinite(chars) || chars <= 0) return 8.43;
  return Math.min(255, chars);
}

/** A column width in characters (a number or `wch`): `defaultChars` when not finite, else within [0, 255]. */
function clampColWidthChars(chars: unknown, defaultChars: number): number {
  if (typeof chars !== "number" || !Number.isFinite(chars)) return defaultChars;
  return Math.min(255, Math.max(0, chars));
}

/** The `maxDigitWidth` option in px: 7 when not a finite number above 0, else within [1, 1000]. */
function clampMaxDigitWidth(px: unknown): number {
  if (typeof px !== "number" || !Number.isFinite(px) || px <= 0) return 7;
  return Math.min(1000, Math.max(1, px));
}

/** A `margin` side: `fallback` when missing; 0 when not a number of 0 or more (`NaN`, negative); else truncated and at most `max`. */
function clampMargin(n: unknown, fallback: number, max: number): number {
  if (n === undefined || n === null) return fallback;
  return typeof n === "number" && n >= 0 ? Math.min(max, Math.trunc(n)) : 0;
}

/** A frozen row or column count from the sheet view: 0 when not a finite number of 0 or more, else truncated and at most `max`. */
function clampFreeze(n: unknown, max: number): number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.min(max, Math.trunc(n)) : 0;
}

/** A column width in px (`wpx`): `defaultPx` when not finite, else within [0, the px width of 255 characters]. */
function clampColWidthPx(px: unknown, defaultPx: number, mdw: number): number {
  if (typeof px !== "number" || !Number.isFinite(px)) return defaultPx;
  return Math.min(charsToPx(255, mdw), Math.max(0, px));
}

/** Creates the render model of one sheet. Reader output (`Workbook<Cell>`) and built workbooks with bare values both work. */
export function createRenderSheet(workbook: Workbook<CellInput>, sheet: number, options: RenderOptions = {}): RenderSheet {
  const sh = workbook.sheets[sheet];
  if (!sh) throw new RangeError(`Sheet index ${sheet} does not exist.`);
  // In-range values are used directly; only others go through the clamp functions.
  const mdwIn = options.maxDigitWidth;
  const mdw = mdwIn === undefined ? 7 : clampMaxDigitWidth(mdwIn);
  // Used range: the reader's dimension, else the cells; merges and frozen panes extend it.
  let usedRows = 0;
  let usedCols = 0;
  let dim: { start: CellRef; end: CellRef } | undefined;
  try {
    dim = sh.dimension ? decodeRange(sh.dimension) : undefined;
  } catch {
    dim = undefined;
  }
  if (dim) {
    usedRows = dim.end.row + 1;
    usedCols = dim.end.col + 1;
  } else {
    usedRows = sh.rows.length;
    for (const row of sh.rows) if (row && row.length > usedCols) usedCols = row.length;
  }
  const merges: Merge[] = [];
  for (const ref of sh.merges ?? []) {
    try {
      const m = decodeRange(ref);
      merges.push({ r0: m.start.row, c0: m.start.col, r1: m.end.row, c1: m.end.col });
      usedRows = Math.max(usedRows, m.end.row + 1);
      usedCols = Math.max(usedCols, m.end.col + 1);
    } catch {
      // An unreadable merge is ignored.
    }
  }
  const freeze = sh.view?.freeze;
  const fr = freeze?.rows;
  const fc = freeze?.cols;
  const freezeRows = fr === undefined ? 0 : Number.isInteger(fr) && fr >= 0 && fr <= MAX_ROWS ? fr : clampFreeze(fr, MAX_ROWS);
  const freezeCols = fc === undefined ? 0 : Number.isInteger(fc) && fc >= 0 && fc <= MAX_COLS ? fc : clampFreeze(fc, MAX_COLS);
  const mr = options.margin?.rows;
  const mc = options.margin?.cols;
  const rows = Math.min(MAX_ROWS, Math.max(usedRows, freezeRows) + (mr === undefined ? 50 : clampMargin(mr, 50, MAX_ROWS)));
  const cols = Math.min(MAX_COLS, Math.max(usedCols, freezeCols) + (mc === undefined ? 10 : clampMargin(mc, 10, MAX_COLS)));

  // The same arithmetic as fileRowPx and colPx without overrides, written out: this loop runs once per row.
  // In-range sizes are used directly; only others go through the clamp functions.
  const dr = sh.defaultRowHeight;
  const defaultRowPt = dr === undefined ? 15 : typeof dr === "number" && dr > 0 && dr <= 409 ? dr : clampDefaultRowHeightPt(dr);
  const defaultRowPx = (defaultRowPt * 96) / 72;
  const rowTops = new Float64Array(rows + 1);
  for (let r = 0; r < rows; r++) {
    const p = sh.rowProps?.[r];
    const h = p?.hidden ? 0 : p?.height !== undefined ? ((typeof p.height === "number" && p.height >= 0 && p.height <= 409 ? p.height : clampRowHeightPt(p.height, defaultRowPt)) * 96) / 72 : defaultRowPx;
    rowTops[r + 1] = rowTops[r]! + Math.max(0, h);
  }
  const dc = sh.defaultColWidth;
  const defaultColChars = dc === undefined ? 8.43 : typeof dc === "number" && dc > 0 && dc <= 255 ? dc : clampDefaultColWidthChars(dc);
  const defaultColPx = charsToPx(defaultColChars, mdw);
  const colLefts = new Float64Array(cols + 1);
  for (let c = 0; c < cols; c++) {
    const p = sh.colProps?.[c];
    let w = defaultColPx;
    if (p?.hidden) w = 0;
    else if (typeof p?.width === "number") w = charsToPx(p.width >= 0 && p.width <= 255 ? p.width : clampColWidthChars(p.width, defaultColChars), mdw);
    else if (p?.width && typeof p.width === "object")
      w = "wpx" in p.width ? clampColWidthPx(p.width.wpx, defaultColPx, mdw) : charsToPx(clampColWidthChars(p.width.wch, defaultColChars), mdw);
    colLefts[c + 1] = colLefts[c]! + w;
  }

  const handle: RenderSheet = Object.freeze({ sheet, name: sh.name });
  const st: State = {
    wb: workbook,
    sh,
    rows,
    cols,
    usedRows,
    usedCols,
    rowTops,
    defaultRowPt,
    defaultRowPx,
    colLefts,
    mdw,
    defaultColChars,
    defaultColPx,
    merges,
    mergeLookup: new MergeLookup(merges),
    format: options.format,
    locale: options.locale ?? "en-US",
    schemes: new Set((options.hyperlinkSchemes ?? ["http", "https", "mailto"]).map((x) => x.toLowerCase())),
    defaultFont: workbook.defaultFont ?? {},
    styles: new WeakMap(),
    plain: undefined as unknown as RenderStyle,
    cells: new Map(),
    v: null,
    fit: null,
    rowsExact: true,
    order: null,
  };
  st.plain = buildStyle(st, undefined);
  states.set(handle, st);
  return handle;
}

export function sheetExtent(s: RenderSheet): { rows: number; cols: number } {
  const st = state(s);
  return { rows: st.rows, cols: st.cols };
}

export function sheetSettings(s: RenderSheet): SheetSettings {
  const st = state(s);
  const v = st.sh.view;
  const cell = (ref: string | undefined): CellRef | undefined => {
    try {
      return ref ? decodeCell(ref) : undefined;
    } catch {
      return undefined;
    }
  };
  let selection: RangeRef | null = null;
  try {
    selection = v?.selection ? decodeRange(v.selection) : null;
  } catch {
    selection = null;
  }
  return {
    freeze: { rows: clampFreeze(v?.freeze?.rows, MAX_ROWS), cols: clampFreeze(v?.freeze?.cols, MAX_COLS) },
    rightToLeft: v?.rightToLeft === true,
    showGridLines: v?.showGridLines !== false,
    showHeaders: v?.showRowColHeaders !== false,
    zoom: v?.zoom ?? 100,
    activeCell: cell(v?.activeCell) ?? { row: 0, col: 0 },
    selection,
    tabColor: st.sh.tabColor ? hex(st, st.sh.tabColor) : null,
  };
}

const clampTo = (i: number, n: number): number => Math.max(0, Math.min(n, Math.trunc(i)));

/** Excel's largest row height, 409 pt, in CSS px. */
const MAX_ROW_PX = (409 * 96) / 72;
/** Excel's widest column, 255 characters, in CSS px at the default digit width. */
const MAX_COL_PX = 1790;

/** The file row shown at view row `r` (an index inside the extent). */
const fileRowOf = (st: State, r: number): number => {
  const o = st.order;
  if (o === null) return r;
  const f = o[r - st.v!.orderStart]; // undefined outside the range
  return f === undefined ? r : f;
};

/** A file row's height in px: 0 when hidden (override, else the file), else the height override, the file's height, the auto-fitted height or the default. */
function fileRowPx(st: State, f: number): number {
  const p = st.sh.rowProps?.[f];
  const v = st.v;
  const hid = v === null || v.rowHid === null ? 0 : v.rowHid[f]!;
  if (hid === 1 || (hid !== 2 && p?.hidden)) return 0;
  if (v !== null && v.rowH !== null) {
    const o = v.rowH[f]!;
    if (o === o) return o;
  }
  if (p?.height !== undefined) {
    const h = p.height;
    return Math.max(0, ((typeof h === "number" && h >= 0 && h <= 409 ? h : clampRowHeightPt(h, st.defaultRowPt)) * 96) / 72);
  }
  if (st.fit !== null) {
    const a = st.fit.get(f);
    if (a !== undefined) return a;
  }
  return Math.max(0, st.defaultRowPx);
}

/** A column's width in px: 0 when hidden (override, else the file), else the width override or the file's width. */
function colPx(st: State, c: number): number {
  const p = st.sh.colProps?.[c];
  const v = st.v;
  const hid = v === null || v.colHid === null ? 0 : v.colHid[c]!;
  if (hid === 1 || (hid !== 2 && p?.hidden)) return 0;
  if (v !== null && v.colW !== null) {
    const o = v.colW[c]!;
    if (o === o) return o;
  }
  const width = p?.width;
  if (typeof width === "number") return charsToPx(width >= 0 && width <= 255 ? width : clampColWidthChars(width, st.defaultColChars), st.mdw);
  if (width && typeof width === "object")
    return "wpx" in width ? clampColWidthPx(width.wpx, st.defaultColPx, st.mdw) : charsToPx(clampColWidthChars(width.wch, st.defaultColChars), st.mdw);
  return st.defaultColPx;
}

/**
 * Rewrites the prefix sums from index `first`, stopping once past `last` where the old and new offsets agree
 * (every later size is unchanged). Returns true when an index became hidden or visible, which changes border
 * edges and so the cell cache.
 */
function rebuild(offsets: Float64Array, n: number, first: number, last: number, size: (i: number) => number, rows: boolean): boolean {
  let toggled = false;
  let oldTop = offsets[first]!;
  for (let i = first; i < n; i++) {
    if (i > last && offsets[i] === oldTop) break;
    const oldNext = offsets[i + 1]!;
    const next = offsets[i]! + size(i);
    if ((oldNext - oldTop === 0) !== (next - offsets[i]! === 0)) toggled = true;
    offsets[i + 1] = next;
    oldTop = oldNext;
    if (rows) __viewWork.rowsRebuilt++;
    else __viewWork.colsRebuilt++;
  }
  return toggled;
}

function rebuildRows(st: State, first: number, last: number): void {
  if (rebuild(st.rowTops, st.rows, first, last, (r) => fileRowPx(st, fileRowOf(st, r)), true)) st.cells.clear();
}
function rebuildCols(st: State, first: number, last: number): void {
  if (rebuild(st.colLefts, st.cols, first, last, (c) => colPx(st, c), false)) st.cells.clear();
}
/**
 * After an override changed rows `first … last`: rebuilds the row offsets from there, or, when auto-fit has
 * changed them incrementally (see `rowsExact`), from the exact heights onwards from the first changed or
 * first auto-fitted row.
 */
function rowsChanged(st: State, first: number, last: number): void {
  if (st.rowsExact) rebuildRows(st, first, last);
  else exactRows(st, first);
}
/**
 * Makes every row offset the exact prefix sum of the row heights (once, after 2.7-style auto-fit). The
 * incremental rebuild in `setRowHeightsPlain` only writes offsets after its first updated row, and every
 * updated row is kept in `fit` (never removed), so the offsets up to the lowest row in `fit` were last
 * written by createRenderSheet or by an exact rebuild: they are exact, and the rebuild starts there.
 */
function exactRows(st: State, from = Number.POSITIVE_INFINITY): void {
  if (st.rowsExact) return;
  let first = from;
  if (st.fit !== null) for (const r of st.fit.keys()) if (r < first) first = r;
  if (first < st.rows) rebuildRows(st, first, st.rows - 1);
  st.rowsExact = true;
}
const hasOverrides = (st: State): boolean => st.order !== null || (st.v !== null && (st.v.colW !== null || st.v.colHid !== null || st.v.rowH !== null || st.v.rowHid !== null));

export function rowTop(s: RenderSheet, row: number): number {
  const st = state(s);
  return st.rowTops[clampTo(row, st.rows)]!;
}
export function rowHeight(s: RenderSheet, row: number): number {
  const st = state(s);
  const r = clampTo(row, st.rows - 1);
  return st.rowTops[r + 1]! - st.rowTops[r]!;
}
export function colLeft(s: RenderSheet, col: number): number {
  const st = state(s);
  return st.colLefts[clampTo(col, st.cols)]!;
}
export function colWidth(s: RenderSheet, col: number): number {
  const st = state(s);
  const c = clampTo(col, st.cols - 1);
  return st.colLefts[c + 1]! - st.colLefts[c]!;
}
export function isRowHidden(s: RenderSheet, row: number): boolean {
  return rowHeight(s, row) === 0;
}

/** True when the row's height comes from the file (`rowProps[row].height`); only other rows may be auto-fitted (§5.8.1). A height override doesn't count. */
export function hasStoredRowHeight(s: RenderSheet, row: number): boolean {
  const st = state(s);
  const r = Number.isInteger(row) && row >= 0 && row < st.rows ? fileRowOf(st, row) : row;
  return st.sh.rowProps?.[r]?.height !== undefined;
}

/**
 * Sets measured heights, in CSS px at zoom 100 %, for rows without a stored height: the viewer's
 * auto-fit (§5.8.1). Rows with a stored height or a height override, hidden rows and rows outside the
 * extent are ignored. Heights are clamped to [default row height, 409 pt], so auto-fit only grows rows.
 * The offset table is rebuilt from the first changed row onwards. Returns true when anything changed.
 * (An array, not an Iterable, so the declaration works with ES5 lib typings; see Consumer TS.)
 */
export function setRowHeights(s: RenderSheet, heights: ReadonlyArray<readonly [row: number, px: number]>): boolean {
  const st = state(s);
  if (!hasOverrides(st)) return setRowHeightsPlain(st, heights);
  // With overrides: heights compared with each row's height before the call, as below; offsets rebuilt exactly.
  const updates = new Map<number, number>();
  let first = Number.POSITIVE_INFINITY;
  let last = -1;
  for (const [row, px] of heights) {
    if (!(Number.isInteger(row) && row >= 0 && row < st.rows) || !Number.isFinite(px)) continue;
    const f = fileRowOf(st, row);
    if (st.sh.rowProps?.[f]?.height !== undefined) continue;
    const rowH = st.v === null ? null : st.v.rowH;
    if (rowH !== null && rowH[f] === rowH[f]) continue;
    const current = fileRowPx(st, f);
    if (current === 0) continue;
    const next = Math.min(MAX_ROW_PX, Math.max(st.defaultRowPx, px));
    if (next !== current) {
      updates.set(f, next);
      if (row < first) first = row;
      if (row > last) last = row;
    }
  }
  if (updates.size === 0) return false;
  st.fit ??= new Map();
  for (const [f, px] of updates) st.fit.set(f, px);
  rebuildRows(st, first, last);
  return true;
}

/** `setRowHeights` without any override: 2.7's algorithm, unchanged, plus a record of the fitted heights. */
function setRowHeightsPlain(st: State, heights: ReadonlyArray<readonly [row: number, px: number]>): boolean {
  const tops = st.rowTops;
  const updates = new Map<number, number>();
  let first = Number.POSITIVE_INFINITY;
  for (const [row, px] of heights) {
    if (!(Number.isInteger(row) && row >= 0 && row < st.rows) || !Number.isFinite(px)) continue;
    const props = st.sh.rowProps?.[row];
    if (props?.hidden || props?.height !== undefined) continue;
    const current = tops[row + 1]! - tops[row]!;
    if (current === 0) continue;
    const next = Math.min(MAX_ROW_PX, Math.max(st.defaultRowPx, px));
    if (next !== current) {
      updates.set(row, next);
      if (row < first) first = row;
    }
  }
  if (updates.size === 0) return false;
  // Rebuild the prefix sums from the first changed row, reading each old height before it is overwritten.
  let oldTop = tops[first]!;
  for (let r = first; r < st.rows; r++) {
    const oldNext = tops[r + 1]!;
    tops[r + 1] = tops[r]! + (updates.get(r) ?? oldNext - oldTop);
    oldTop = oldNext;
  }
  st.fit ??= new Map();
  for (const [row, px] of updates) st.fit.set(row, px);
  st.rowsExact = false;
  return true;
}

export function isColHidden(s: RenderSheet, col: number): boolean {
  return colWidth(s, col) === 0;
}

/** The last index i with offsets[i] <= pos whose size is > 0; the first visible one when pos is before 0. */
function at(offsets: Float64Array, n: number, pos: number): number {
  let lo = 0;
  let hi = n; // offsets has n + 1 entries
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid]! <= pos) lo = mid;
    else hi = mid - 1;
  }
  let i = Math.min(lo, n - 1);
  while (i > 0 && offsets[i + 1]! - offsets[i]! === 0) i--;
  while (i < n - 1 && offsets[i + 1]! - offsets[i]! === 0) i++;
  return i;
}
export function rowAt(s: RenderSheet, y: number): number {
  const st = state(s);
  return at(st.rowTops, st.rows, y);
}
export function colAt(s: RenderSheet, x: number): number {
  const st = state(s);
  return at(st.colLefts, st.cols, x);
}

// ---------------------------------------------------------------------------
// View overrides (§5.8.1): what the viewer changes without touching the workbook.

const isIndex = (i: unknown, n: number): i is number => Number.isInteger(i) && (i as number) >= 0 && (i as number) < n;
const nanArray = (n: number): Float64Array => new Float64Array(n).fill(Number.NaN);

/**
 * Width overrides in CSS px at zoom 100 %. `null` restores the file's width. Clamped to 0..1,790 px
 * (Excel's 255 characters). A hidden column stays hidden until `setHiddenCols` shows it. Entries with an
 * index outside the extent or a size that isn't a finite number are ignored; a later entry for the same
 * column wins. Returns true when anything changed.
 */
export function setColWidths(s: RenderSheet, widths: ReadonlyArray<readonly [col: number, px: number | null]>): boolean {
  const st = state(s);
  const v = vw(st);
  let first = Number.POSITIVE_INFINITY;
  let last = -1;
  for (const [col, px] of widths) {
    if (!isIndex(col, st.cols)) continue;
    let next: number;
    if (px === null) next = Number.NaN;
    else if (typeof px === "number" && Number.isFinite(px)) next = Math.min(MAX_COL_PX, Math.max(0, px));
    else continue;
    const old = v.colW === null ? Number.NaN : v.colW[col]!;
    if (Object.is(old, next)) continue;
    if (v.colW === null) v.colW = nanArray(st.cols);
    v.colW[col] = next;
    v.colWn += (next === next ? 1 : 0) - (old === old ? 1 : 0);
    if (col < first) first = col;
    if (col > last) last = col;
  }
  if (last < 0) return false;
  if (v.colWn === 0) v.colW = null;
  exactRows(st);
  rebuildCols(st, first, last);
  return true;
}

/**
 * Height overrides in CSS px at zoom 100 %, replacing a stored or auto-fitted height. `null` restores.
 * Clamped to 0..545 px (409 pt). `setRowHeights` (auto-fit) skips rows that have an override. A hidden
 * row stays hidden until `setHiddenRows` shows it. Rows are view rows; the override travels with the
 * file row under a row order. Returns true when anything changed.
 */
export function setRowHeightOverrides(s: RenderSheet, heights: ReadonlyArray<readonly [row: number, px: number | null]>): boolean {
  const st = state(s);
  const v = vw(st);
  let first = Number.POSITIVE_INFINITY;
  let last = -1;
  for (const [row, px] of heights) {
    if (!isIndex(row, st.rows)) continue;
    let next: number;
    if (px === null) next = Number.NaN;
    else if (typeof px === "number" && Number.isFinite(px)) next = Math.min(MAX_ROW_PX, Math.max(0, px));
    else continue;
    const f = fileRowOf(st, row);
    const old = v.rowH === null ? Number.NaN : v.rowH[f]!;
    if (Object.is(old, next)) continue;
    if (v.rowH === null) v.rowH = nanArray(st.rows);
    v.rowH[f] = next;
    v.rowHn += (next === next ? 1 : 0) - (old === old ? 1 : 0);
    if (row < first) first = row;
    if (row > last) last = row;
  }
  if (last < 0) return false;
  if (v.rowHn === 0) v.rowH = null;
  rowsChanged(st, first, last);
  return true;
}

function setHidden(
  st: State,
  list: ReadonlyArray<readonly [index: number, hidden: boolean | null]>,
  rows: boolean,
): boolean {
  const v = vw(st);
  const n = rows ? st.rows : st.cols;
  let first = Number.POSITIVE_INFINITY;
  let last = -1;
  for (const [index, hidden] of list) {
    if (!isIndex(index, n)) continue;
    const next = hidden === true ? 1 : hidden === false ? 2 : hidden === null ? 0 : -1;
    if (next < 0) continue;
    const i = rows ? fileRowOf(st, index) : index;
    const arr = rows ? v.rowHid : v.colHid;
    const old = arr === null ? 0 : arr[i]!;
    if (old === next) continue;
    const target = arr ?? new Int8Array(n);
    if (rows) v.rowHid = target;
    else v.colHid = target;
    target[i] = next;
    const delta = (next !== 0 ? 1 : 0) - (old !== 0 ? 1 : 0);
    if (rows) v.rowHidn += delta;
    else v.colHidn += delta;
    if (index < first) first = index;
    if (index > last) last = index;
  }
  if (last < 0) return false;
  if (rows) {
    if (v.rowHidn === 0) v.rowHid = null;
    rowsChanged(st, first, last);
  } else {
    if (v.colHidn === 0) v.colHid = null;
    exactRows(st);
    rebuildCols(st, first, last);
  }
  return true;
}

/** `true` hides, `false` shows (also a row the file hides), `null` restores the file's flag. Rows are view rows. Returns true when anything changed. */
export function setHiddenRows(s: RenderSheet, rows: ReadonlyArray<readonly [row: number, hidden: boolean | null]>): boolean {
  return setHidden(state(s), rows, true);
}
/** `true` hides, `false` shows (also a column the file hides), `null` restores the file's flag. Returns true when anything changed. */
export function setHiddenCols(s: RenderSheet, cols: ReadonlyArray<readonly [col: number, hidden: boolean | null]>): boolean {
  return setHidden(state(s), cols, false);
}

/**
 * Orders the rows of one range: view rows `start … start + rows.length - 1` show the file rows listed,
 * a permutation of those same rows. `null` (or an empty list) restores the file's order; a second call
 * replaces the first. Once an order is set, every row-indexed function takes and returns view rows; a
 * row's height, hidden flag, cells, single-row merges and hyperlinks travel with it. Throws `RangeError`
 * and changes nothing when the range leaves the extent, the list isn't a permutation of the range, or a
 * merge spanning more than one row has a row in the range. Returns true when anything changed.
 */
export function setRowOrder(s: RenderSheet, order: { start: number; rows: ArrayLike<number> } | null): boolean {
  const st = state(s);
  const v = vw(st);
  let next: Int32Array | null = null;
  let inv: Int32Array | null = null;
  let start = 0;
  if (order !== null) {
    start = order.start;
    const len = order.rows?.length;
    if (!Number.isInteger(start) || start < 0 || !Number.isInteger(len) || start + len > st.rows) {
      throw new RangeError(`A row order must lie inside the sheet's ${st.rows} rows.`);
    }
    if (len > 0) {
      const end = start + len - 1;
      for (const m of st.merges) {
        __viewWork.mergeChecks++;
        if (m.r1 > m.r0 && m.r0 <= end && m.r1 >= start) {
          throw new RangeError("Rows that contain a merge spanning more than one row can't be ordered.");
        }
      }
      next = new Int32Array(len);
      inv = new Int32Array(len).fill(-1);
      let identity = true;
      for (let i = 0; i < len; i++) {
        __viewWork.orderRows++;
        const f = order.rows[i];
        if (!Number.isInteger(f) || f! < start || f! > end || inv[f! - start] !== -1) {
          throw new RangeError("A row order must list each row of its range exactly once.");
        }
        next[i] = f!;
        inv[f! - start] = i;
        if (f !== start + i) identity = false;
      }
      if (identity) {
        next = null;
        inv = null;
      }
    }
  }
  const old = st.order;
  if (next === null && old === null) return false;
  if (next !== null && old !== null && start === v.orderStart && next.length === old.length && next.every((x, i) => x === old[i])) return false;
  const oldStart = v.orderStart;
  const oldEnd = old === null ? -1 : oldStart + old.length - 1;
  st.order = next;
  v.inv = inv;
  v.orderStart = next === null ? 0 : start;
  if (next !== null) {
    // The last view row showing a row of the used range: the bounding box of the used range, reordered.
    const used = st.usedRows - 1;
    let lastInRange = -1;
    for (let i = next.length - 1; i >= 0; i--) {
      if (next[i]! <= used) {
        lastInRange = start + i;
        break;
      }
    }
    v.lastUsedView = used >= start && used < start + next.length ? lastInRange : Math.max(used, lastInRange);
  }
  st.cells.clear();
  const newEnd = next === null ? -1 : start + next.length - 1;
  const first = Math.min(old === null ? Number.POSITIVE_INFINITY : oldStart, next === null ? Number.POSITIVE_INFINITY : start);
  rowsChanged(st, first, Math.max(oldEnd, newEnd));
  return true;
}

/** The file row shown at a view row. Identity without a row order and outside its range. */
export function fileRow(s: RenderSheet, viewRow: number): number {
  const st = state(s);
  return isIndex(viewRow, st.rows) ? fileRowOf(st, viewRow) : viewRow;
}
/** The view row that shows a file row. Identity without a row order and outside its range. */
export function viewRow(s: RenderSheet, fileRow: number): number {
  const st = state(s);
  const v = st.v;
  if (st.order === null || v === null || v.inv === null || !Number.isInteger(fileRow)) return fileRow;
  const i = fileRow - v.orderStart;
  return i >= 0 && i < v.inv.length ? v.orderStart + v.inv[i]! : fileRow;
}

/** True when any width, height, hidden flag or row order is overridden. Auto-fitted heights don't count. */
export function hasViewOverrides(s: RenderSheet): boolean {
  return hasOverrides(state(s));
}
/** Removes every override and the row order, restoring the file's view (auto-fitted heights stay). Returns true when anything changed. */
export function clearViewOverrides(s: RenderSheet): boolean {
  if (!hasViewOverrides(s)) return false;
  const st = state(s);
  // The first index any override touches: a row override at file row f shows at view row f or inside the ordered range.
  const v = vw(st);
  const firstRow = Math.min(st.order === null ? Number.POSITIVE_INFINITY : v.orderStart, firstSet(v.rowH), firstSet(v.rowHid));
  const firstCol = Math.min(firstSet(v.colW), firstSet(v.colHid));
  v.colW = null;
  v.colWn = 0;
  v.colHid = null;
  v.colHidn = 0;
  v.rowH = null;
  v.rowHn = 0;
  v.rowHid = null;
  v.rowHidn = 0;
  st.order = null;
  v.inv = null;
  v.orderStart = 0;
  st.cells.clear();
  if (firstRow < st.rows) rebuildRows(st, firstRow, st.rows - 1);
  if (firstCol < st.cols) rebuildCols(st, firstCol, st.cols - 1);
  return true;
}

/** The first index with an entry (a size: not NaN; a flag: not 0); Infinity for none. */
function firstSet(a: Float64Array | Int8Array | null): number {
  if (a === null) return Number.POSITIVE_INFINITY;
  const flags = a instanceof Int8Array;
  for (let i = 0; i < a.length; i++) {
    const v = a[i]!;
    if (flags ? v !== 0 : v === v) return i;
  }
  return Number.POSITIVE_INFINITY;
}

/** Sort ranks in Excel's ascending order; empty cells go last in both directions. */
const RANK_NUMBER = 0;
const RANK_TEXT = 1;
const RANK_BOOLEAN = 2;
const RANK_ERROR = 3;
const RANK_EMPTY = 4;

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

/**
 * The file rows `first … last` in sorted order by the cached values of the key columns, in Excel's order:
 * numbers (dates as their serials), then text compared by the handle's `locale` ignoring case, then
 * `false` before `true`, then errors (all equal). Empty cells (no cached value) go last in both
 * directions. Stable: equal rows keep their file order. Reads the file's rows whatever row order is set,
 * and never evaluates a formula. For `setRowOrder({ start: first, rows })`. Checks `signal` every 4,096
 * comparisons and throws its reason. Throws `RangeError` when the range isn't inside the extent; key
 * columns outside the extent are ignored.
 */
export function sortedRows(
  s: RenderSheet,
  range: { first: number; last: number },
  by: ReadonlyArray<{ col: number; descending?: boolean | undefined }>,
  options?: { signal?: AbortSignal | undefined },
): Uint32Array {
  const st = state(s);
  const { first, last } = range;
  if (!isIndex(first, st.rows) || !isIndex(last, st.rows) || first > last) {
    throw new RangeError(`A sort range must satisfy 0 <= first <= last < ${st.rows}.`);
  }
  const signal = options?.signal;
  if (signal?.aborted) throw abortReason(signal);
  const n = last - first + 1;
  const collator = new Intl.Collator(st.locale, { sensitivity: "accent" });
  const keys: Array<{ rank: Uint8Array; num: Float64Array; text: Array<string | undefined>; sign: number }> = [];
  for (const k of by) {
    if (!isIndex(k?.col, st.cols)) continue;
    const rank = new Uint8Array(n);
    const num = new Float64Array(n);
    const text: Array<string | undefined> = [];
    for (let i = 0; i < n; i++) {
      if ((i & 4095) === 4095 && signal?.aborted) throw abortReason(signal);
      const v = asCell(st.sh.rows[first + i]?.[k.col])?.value;
      let r = RANK_EMPTY;
      if (v === null || v === undefined) r = RANK_EMPTY;
      else if (typeof v === "number") {
        r = Number.isNaN(v) ? RANK_ERROR : RANK_NUMBER;
        num[i] = v;
      } else if (typeof v === "string") {
        r = RANK_TEXT;
        text[i] = v;
      } else if (typeof v === "boolean") {
        r = RANK_BOOLEAN;
        num[i] = v ? 1 : 0;
      } else if (v instanceof Date) {
        try {
          num[i] = dateToSerial(v, { date1904: st.wb.date1904 });
          r = Number.isFinite(num[i]) ? RANK_NUMBER : RANK_ERROR;
        } catch {
          r = RANK_ERROR;
        }
      } else if ("richText" in v) {
        r = RANK_TEXT;
        text[i] = v.richText.map((x) => x.text).join("");
      } else r = RANK_ERROR;
      rank[i] = r;
    }
    keys.push({ rank, num, text, sign: k.descending === true ? -1 : 1 });
  }
  const idx: number[] = new Array<number>(n);
  for (let i = 0; i < n; i++) idx[i] = i;
  let count = 0;
  idx.sort((a, b) => {
    __viewWork.comparisons++;
    if ((++count & 4095) === 0 && signal?.aborted) throw abortReason(signal);
    for (const k of keys) {
      const ra = k.rank[a]!;
      const rb = k.rank[b]!;
      if (ra === RANK_EMPTY || rb === RANK_EMPTY) {
        if (ra !== rb) return ra === RANK_EMPTY ? 1 : -1;
        continue;
      }
      let d = ra - rb;
      if (d === 0) {
        if (ra === RANK_NUMBER || ra === RANK_BOOLEAN) d = k.num[a]! < k.num[b]! ? -1 : k.num[a]! > k.num[b]! ? 1 : 0;
        else if (ra === RANK_TEXT) d = collator.compare(k.text[a]!, k.text[b]!);
      }
      if (d !== 0) return d * k.sign;
    }
    return a - b;
  });
  const out = new Uint32Array(n);
  for (let i = 0; i < n; i++) out[i] = first + idx[i]!;
  return out;
}

// ---------------------------------------------------------------------------
// Merges

/** The first merge (in the sheet's order) containing (r, c), in view rows. */
function mergeIndex(st: State, r: number, c: number): Merge | undefined {
  if (st.order !== null) return mergeIndexOrdered(st, r, c);
  const i = st.mergeLookup.at(r, c);
  return i < 0 ? undefined : st.merges[i];
}
/** mergeIndex without a row order. The cell functions have a copy per case, so a handle without a row order runs the same code as before. */
function mergeIndexPlain(st: State, r: number, c: number): Merge | undefined {
  const i = st.mergeLookup.at(r, c);
  return i < 0 ? undefined : st.merges[i];
}
function mergeIndexOrdered(st: State, r: number, c: number): Merge | undefined {
  // Inside an ordered range only single-row merges exist (setRowOrder refuses others): they move with their row.
  const f = fileRowOf(st, r);
  const i = st.mergeLookup.at(f, c);
  if (i < 0) return undefined;
  const m = st.merges[i]!;
  return f === r ? m : { r0: r, c0: m.c0, r1: r, c1: m.c1 };
}

export function mergeAt(s: RenderSheet, row: number, col: number): { anchor: CellRef; range: RangeRef } | null {
  const m = mergeIndex(state(s), row, col);
  return m ? { anchor: { row: m.r0, col: m.c0 }, range: { start: { row: m.r0, col: m.c0 }, end: { row: m.r1, col: m.c1 } } } : null;
}

// ---------------------------------------------------------------------------
// Styles

const hex = (st: State, c: Color): string => `#${resolveColor(c, { theme: st.wb.theme, indexedColors: st.wb.indexedColors }).slice(2)}`;
const isAuto = (c: Color | undefined): boolean => typeof c === "object" && c !== null && "auto" in c;

function buildFont(st: State, f: Font | undefined): RenderFont {
  const font = { ...st.defaultFont, ...f };
  const u = font.underline;
  return {
    family: font.name ?? "Calibri",
    sizePt: font.size ?? 11,
    color: font.color && !isAuto(font.color) ? hex(st, font.color) : "#000000",
    bold: font.bold === true,
    italic: font.italic === true,
    underline: u === true ? "single" : u === false || u === undefined ? "none" : u,
    strike: font.strike === true,
    vertAlign: font.vertAlign ?? "baseline",
  };
}

function side(st: State, b: BorderSide | undefined): RenderBorder | undefined {
  if (!b || b.style === "none") return undefined;
  return { style: b.style, color: b.color && !isAuto(b.color) ? hex(st, b.color) : "#000000" };
}

function buildStyle(st: State, style: Style | undefined): RenderStyle {
  let background: RenderBackground = { kind: "none" };
  const fill = style?.fill;
  if (typeof fill === "string") background = { kind: "solid", color: hex(st, fill) };
  else if (fill && fill.type === "gradient") {
    background = {
      kind: "gradient",
      gradient: fill.gradient,
      degree: fill.degree ?? 0,
      stops: fill.stops.map((x) => ({ position: x.position, color: hex(st, x.color) })),
    };
  } else if (fill && "pattern" in fill && fill.pattern !== "none") {
    const fg = fill.fgColor && !isAuto(fill.fgColor) ? hex(st, fill.fgColor) : "#000000";
    background = fill.pattern === "solid" ? { kind: "solid", color: fg } : { kind: "pattern", pattern: fill.pattern, fg, bg: fill.bgColor && !isAuto(fill.bgColor) ? hex(st, fill.bgColor) : "#FFFFFF" };
  }
  const b = style?.border;
  const diagonal = side(st, b?.diagonal);
  const a = style?.alignment;
  const out: RenderStyle = {
    font: buildFont(st, style?.font),
    background,
    border: {
      top: side(st, b?.top),
      right: side(st, b?.right),
      bottom: side(st, b?.bottom),
      left: side(st, b?.left),
      diagonalUp: b?.diagonalUp ? diagonal : undefined,
      diagonalDown: b?.diagonalDown ? diagonal : undefined,
    },
    align: {
      horizontal: a?.horizontal ?? "general",
      vertical: a?.vertical ?? "bottom",
      wrap: a?.wrapText === true,
      shrink: a?.shrinkToFit === true,
      indent: a?.indent ?? 0,
      rotation: a?.rotation ?? 0,
      direction: a?.readingOrder === "ltr" ? "ltr" : a?.readingOrder === "rtl" ? "rtl" : "auto",
    },
  };
  return Object.freeze(out);
}

function styleOf(st: State, style: Style | undefined): RenderStyle {
  if (!style) return st.plain;
  let r = st.styles.get(style);
  if (!r) {
    r = buildStyle(st, style);
    st.styles.set(style, r);
  }
  return r;
}

/** The model style that applies at (r, c): the merge anchor's for covered cells, else the cell's, the row's or the column's. */
function modelStyle(st: State, r: number, c: number): Style | undefined {
  const m = mergeIndexPlain(st, r, c);
  const [rr, cc] = m ? [m.r0, m.c0] : [r, c];
  return asCell(st.sh.rows[rr]?.[cc])?.style ?? st.sh.rowProps?.[rr]?.style ?? st.sh.colProps?.[cc]?.style;
}
/** modelStyle under a row order: r is a view row. */
function modelStyleOrdered(st: State, r: number, c: number): Style | undefined {
  const m = mergeIndexOrdered(st, r, c);
  const [rr, cc] = m ? [fileRowOf(st, m.r0), m.c0] : [fileRowOf(st, r), c];
  return asCell(st.sh.rows[rr]?.[cc])?.style ?? st.sh.rowProps?.[rr]?.style ?? st.sh.colProps?.[cc]?.style;
}

// Heavier styles win a shared edge `[to verify: Excel's precedence on screen]`.
const WEIGHT: Readonly<Record<string, number>> = {
  hair: 1, dotted: 2, dashDotDot: 3, dashDot: 4, dashed: 5, thin: 6, mediumDashDotDot: 7,
  slantDashDot: 8, mediumDashDot: 9, mediumDashed: 10, medium: 11, double: 12, thick: 13,
};
/** The edge between `before` (upper/left cell) and `after` (lower/right cell); the later cell wins a tie. */
function winner(before: RenderBorder | undefined, after: RenderBorder | undefined): RenderBorder | undefined {
  if (!before) return after;
  if (!after) return before;
  return (WEIGHT[before.style] ?? 0) > (WEIGHT[after.style] ?? 0) ? before : after;
}

function prevVisible(offsets: Float64Array, i: number): number {
  for (let j = i - 1; j >= 0; j--) if (offsets[j + 1]! - offsets[j]! > 0) return j;
  return -1;
}
function nextVisible(offsets: Float64Array, n: number, i: number): number {
  for (let j = i + 1; j < n; j++) if (offsets[j + 1]! - offsets[j]! > 0) return j;
  return -1;
}

function edgesAt(st: State, r: number, c: number, own: RenderStyle): RenderEdges {
  const edges: RenderEdges = {};
  const up = prevVisible(st.rowTops, r);
  const left = prevVisible(st.colLefts, c);
  const top = up >= 0 ? winner(styleOf(st, modelStyle(st, up, c)).border.bottom, own.border.top) : own.border.top;
  const lft = left >= 0 ? winner(styleOf(st, modelStyle(st, r, left)).border.right, own.border.left) : own.border.left;
  if (top) edges.top = top;
  if (lft) edges.left = lft;
  if (nextVisible(st.colLefts, st.cols, c) < 0 && own.border.right) edges.right = own.border.right;
  if (nextVisible(st.rowTops, st.rows, r) < 0 && own.border.bottom) edges.bottom = own.border.bottom;
  return edges;
}
/** edgesAt under a row order: r is a view row. */
function edgesAtOrdered(st: State, r: number, c: number, own: RenderStyle): RenderEdges {
  const edges: RenderEdges = {};
  const up = prevVisible(st.rowTops, r);
  const left = prevVisible(st.colLefts, c);
  const top = up >= 0 ? winner(styleOf(st, modelStyleOrdered(st, up, c)).border.bottom, own.border.top) : own.border.top;
  const lft = left >= 0 ? winner(styleOf(st, modelStyleOrdered(st, r, left)).border.right, own.border.left) : own.border.left;
  if (top) edges.top = top;
  if (lft) edges.left = lft;
  if (nextVisible(st.colLefts, st.cols, c) < 0 && own.border.right) edges.right = own.border.right;
  if (nextVisible(st.rowTops, st.rows, r) < 0 && own.border.bottom) edges.bottom = own.border.bottom;
  return edges;
}

// ---------------------------------------------------------------------------
// Cells

const PREFIXES = ["_xlfn._xlws.", "_xlfn.", "_xlpm.", "_xlws."];

/** '=' + formula with Excel's storage prefixes removed outside string literals. */
function displayFormula(f: string): string {
  let out = "=";
  let inString = false;
  for (let i = 0; i < f.length; i++) {
    const ch = f[i]!;
    if (ch === '"') inString = !inString;
    if (!inString && ch === "_") {
      const p = PREFIXES.find((x) => f.slice(i, i + x.length).toLowerCase() === x);
      if (p) {
        i += p.length - 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function typeOf(cell: Cell): CellType {
  if (cell.type) return cell.type;
  const v = cell.value;
  if (v === null || v === undefined) return "empty";
  if (typeof v === "number") return "number";
  if (typeof v === "string") return "string";
  if (typeof v === "boolean") return "boolean";
  if (v instanceof Date) return "date";
  return "error" in v ? "error" : "richText";
}

const alignFor = (t: CellType): "left" | "center" | "right" => (t === "number" || t === "date" ? "right" : t === "boolean" || t === "error" ? "center" : "left");
const argbToHex = (s: string | undefined): string | undefined => (s && /^[0-9a-f]{8}$/i.test(s) ? `#${s.slice(2).toUpperCase()}` : undefined);

function sheetRef(st: State, text: string): { sheet: number | null; ref: string } {
  const bang = text.lastIndexOf("!");
  const ref = (bang === -1 ? text : text.slice(bang + 1)).replace(/\$/g, "");
  if (bang === -1) return { sheet: st.wb.sheets.indexOf(st.sh), ref };
  let name = text.slice(0, bang);
  if (name.startsWith("'") && name.endsWith("'")) name = name.slice(1, -1).replace(/''/g, "'");
  const i = st.wb.sheets.findIndex((x) => x.name.toLowerCase() === name.toLowerCase());
  return { sheet: i === -1 ? null : i, ref };
}

function hyperlink(st: State, h: Cell["hyperlink"]): RenderHyperlink | undefined {
  if (h === undefined) return undefined;
  const tooltip = typeof h === "object" ? h.tooltip : undefined;
  const tip = tooltip === undefined ? {} : { tooltip };
  if (typeof h === "object" && "location" in h) {
    const loc = h.location.replace(/^#/, "");
    const named = st.wb.definedNames?.find((d) => d.name.toLowerCase() === loc.toLowerCase());
    const { sheet, ref } = sheetRef(st, named ? named.ref : loc);
    let valid = true;
    try {
      decodeRange(ref);
    } catch {
      valid = false;
    }
    return { kind: "internal", sheet: valid ? sheet : null, ref, ...tip };
  }
  const href = (typeof h === "string" ? h : h.target).trim();
  // eslint-disable-next-line no-control-regex
  const scheme = /[\u0000-\u001f\u007f]/.test(href) ? undefined : /^([a-z][a-z0-9+.-]*):/i.exec(href)?.[1];
  if (!scheme) return { kind: "external", href, allowed: false, reason: "malformed", ...tip };
  if (!st.schemes.has(scheme.toLowerCase())) return { kind: "external", href, allowed: false, reason: "scheme", ...tip };
  return { kind: "external", href, allowed: true, ...tip };
}

function computeCell(st: State, r: number, c: number): RenderCell | null {
  const m = mergeIndexPlain(st, r, c);
  if (m && (m.r0 !== r || m.c0 !== c)) return null;
  const raw = st.sh.rows[r]?.[c];
  const cell = asCell(raw);
  const ownStyle = cell?.style ?? st.sh.rowProps?.[r]?.style ?? st.sh.colProps?.[c]?.style;
  const style = styleOf(st, ownStyle);
  const edges = edgesAt(st, r, c, style);
  const hasEdges = edges.top !== undefined || edges.left !== undefined || edges.right !== undefined || edges.bottom !== undefined;
  if (!cell && !ownStyle && !m && !hasEdges) return null;

  const base = cell ?? {};
  const type = typeOf(base);
  const out: RenderCell = { text: "", value: base.value ?? null, type, style, edges, align: alignFor(type) };
  if (m) out.merge = { rows: m.r1 - m.r0 + 1, cols: m.c1 - m.c0 + 1 };
  if (base.formula !== undefined) {
    out.formula = displayFormula(base.formula);
    if (base.arrayRef) out.arrayFormula = true;
  }
  const noValue = base.value === null || base.value === undefined;
  if (base.formula !== undefined && noValue) out.noCachedValue = true;
  else if (!noValue) {
    if (st.format) {
      const f = st.format(base, { locale: st.locale, date1904: st.wb.date1904, indexedColors: st.wb.indexedColors });
      out.text = f.text;
      if (f.align) out.align = f.align;
      const color = argbToHex(f.color);
      if (color) out.color = color;
      if (f.fill) out.fill = f.fill;
    } else out.text = cellText(base);
    const v = base.value;
    if (v && typeof v === "object" && "richText" in v) {
      out.runs = v.richText.map((run) => ({ text: run.text, font: run.font ? buildFont(st, { ...ownStyle?.font, ...run.font }) : style.font }));
    }
  }
  const link = hyperlink(st, base.hyperlink);
  if (link) out.hyperlink = link;
  return out;
}

/** computeCell under a row order: r is a view row; the cell, its row style and merge come from its file row. Keep in step with computeCell. */
function computeCellOrdered(st: State, r: number, c: number): RenderCell | null {
  const m = mergeIndexOrdered(st, r, c);
  if (m && (m.r0 !== r || m.c0 !== c)) return null;
  const f = fileRowOf(st, r);
  const raw = st.sh.rows[f]?.[c];
  const cell = asCell(raw);
  const ownStyle = cell?.style ?? st.sh.rowProps?.[f]?.style ?? st.sh.colProps?.[c]?.style;
  const style = styleOf(st, ownStyle);
  const edges = edgesAtOrdered(st, r, c, style);
  const hasEdges = edges.top !== undefined || edges.left !== undefined || edges.right !== undefined || edges.bottom !== undefined;
  if (!cell && !ownStyle && !m && !hasEdges) return null;

  const base = cell ?? {};
  const type = typeOf(base);
  const out: RenderCell = { text: "", value: base.value ?? null, type, style, edges, align: alignFor(type) };
  if (m) out.merge = { rows: m.r1 - m.r0 + 1, cols: m.c1 - m.c0 + 1 };
  if (base.formula !== undefined) {
    out.formula = displayFormula(base.formula);
    if (base.arrayRef) out.arrayFormula = true;
  }
  const noValue = base.value === null || base.value === undefined;
  if (base.formula !== undefined && noValue) out.noCachedValue = true;
  else if (!noValue) {
    if (st.format) {
      const f = st.format(base, { locale: st.locale, date1904: st.wb.date1904, indexedColors: st.wb.indexedColors });
      out.text = f.text;
      if (f.align) out.align = f.align;
      const color = argbToHex(f.color);
      if (color) out.color = color;
      if (f.fill) out.fill = f.fill;
    } else out.text = cellText(base);
    const v = base.value;
    if (v && typeof v === "object" && "richText" in v) {
      out.runs = v.richText.map((run) => ({ text: run.text, font: run.font ? buildFont(st, { ...ownStyle?.font, ...run.font }) : style.font }));
    }
  }
  const link = hyperlink(st, base.hyperlink);
  if (link) out.hyperlink = link;
  return out;
}

/** What to draw at (row, col), or null when there is nothing (§5.8.2). Covered merge cells are null. */
export function renderCell(s: RenderSheet, row: number, col: number): RenderCell | null {
  const st = state(s);
  if (!(row >= 0 && row < st.rows && col >= 0 && col < st.cols)) return null;
  if (st.order !== null) return renderCellOrdered(st, row, col);
  const k = key(row, col);
  if (st.cells.has(k)) return st.cells.get(k)!;
  const out = computeCell(st, row, col);
  // Clearing beats evicting one entry at a time: deleting a Map's oldest keys makes later lookups skip their tombstones.
  if (st.cells.size >= CELL_CACHE) st.cells.clear();
  st.cells.set(k, out);
  return out;
}

/** renderCell under a row order. Keyed by file row; the cache is cleared whenever the row order or a row's visibility changes. */
function renderCellOrdered(st: State, row: number, col: number): RenderCell | null {
  const k = key(fileRowOf(st, row), col);
  if (st.cells.has(k)) return st.cells.get(k)!;
  const out = computeCellOrdered(st, row, col);
  if (st.cells.size >= CELL_CACHE) st.cells.clear();
  st.cells.set(k, out);
  return out;
}

// ---------------------------------------------------------------------------
// Navigation

/** A movement direction for `step` and `edge`. */
export type RenderDirection = "up" | "down" | "left" | "right";
type Dir = RenderDirection;

function anchorOf(st: State, r: number, c: number): CellRef {
  const m = mergeIndex(st, r, c);
  return m ? { row: m.r0, col: m.c0 } : { row: r, col: c };
}

function isEmpty(st: State, r: number, c: number): boolean {
  if (st.order !== null) return isEmptyOrdered(st, r, c);
  const m = mergeIndex(st, r, c);
  const cell = asCell(m ? st.sh.rows[m.r0]?.[m.c0] : st.sh.rows[r]?.[c]);
  return !cell || ((cell.value === null || cell.value === undefined) && cell.formula === undefined);
}
function isEmptyOrdered(st: State, r: number, c: number): boolean {
  const m = mergeIndexOrdered(st, r, c);
  const cell = asCell(m ? st.sh.rows[fileRowOf(st, m.r0)]?.[m.c0] : st.sh.rows[fileRowOf(st, r)]?.[c]);
  return !cell || ((cell.value === null || cell.value === undefined) && cell.formula === undefined);
}

/** The next visible index from `i` in the direction, skipping the merge `i` sits in; -1 at the edge. */
function nextIndex(st: State, from: CellRef, dir: Dir): number {
  const m = mergeIndex(st, from.row, from.col);
  const vertical = dir === "up" || dir === "down";
  const offsets = vertical ? st.rowTops : st.colLefts;
  const n = vertical ? st.rows : st.cols;
  if (dir === "down") return nextVisible(offsets, n, m ? m.r1 : from.row);
  if (dir === "up") return prevVisible(offsets, m ? m.r0 : from.row);
  if (dir === "right") return nextVisible(offsets, n, m ? m.c1 : from.col);
  return prevVisible(offsets, m ? m.c0 : from.col);
}

const moveTo = (from: CellRef, dir: Dir, i: number): CellRef => (dir === "up" || dir === "down" ? { row: i, col: from.col } : { row: from.row, col: i });

/** Arrow keys: the next visible cell, merge-aware; stays put at the edge. */
export function step(s: RenderSheet, from: CellRef, dir: Dir): CellRef {
  const st = state(s);
  const start = { row: clampTo(from.row, st.rows - 1), col: clampTo(from.col, st.cols - 1) };
  const i = nextIndex(st, start, dir);
  if (i < 0) return anchorOf(st, start.row, start.col);
  const to = moveTo(start, dir, i);
  return anchorOf(st, to.row, to.col);
}

/** Ctrl+arrow: Excel's data-region edge (§5.8.3). */
export function edge(s: RenderSheet, from: CellRef, dir: Dir): CellRef {
  const st = state(s);
  let cur = { row: clampTo(from.row, st.rows - 1), col: clampTo(from.col, st.cols - 1) };
  let i = nextIndex(st, cur, dir);
  if (i < 0) return anchorOf(st, cur.row, cur.col);
  let next = moveTo(cur, dir, i);
  if (!isEmpty(st, cur.row, cur.col) && !isEmpty(st, next.row, next.col)) {
    // Run to the last non-empty cell of the block.
    while (true) {
      cur = next;
      i = nextIndex(st, cur, dir);
      if (i < 0) break;
      next = moveTo(cur, dir, i);
      if (isEmpty(st, next.row, next.col)) break;
    }
    return anchorOf(st, cur.row, cur.col);
  }
  // Jump to the next non-empty cell, or the edge.
  while (isEmpty(st, next.row, next.col)) {
    i = nextIndex(st, next, dir);
    if (i < 0) break;
    next = moveTo(next, dir, i);
  }
  return anchorOf(st, next.row, next.col);
}

/** Ctrl+End: the last row and column of the used range; under a row order, the last view row showing a row of it. */
export function lastUsedCell(s: RenderSheet): CellRef {
  const st = state(s);
  return { row: Math.max(0, st.order === null ? st.usedRows - 1 : st.v!.lastUsedView), col: Math.max(0, st.usedCols - 1) };
}

// ---------------------------------------------------------------------------
// Copy and summary

function clampRange(st: State, range: RangeRef): RangeRef {
  const r0 = clampTo(Math.min(range.start.row, range.end.row), st.rows - 1);
  const r1 = clampTo(Math.max(range.start.row, range.end.row), st.rows - 1);
  const c0 = clampTo(Math.min(range.start.col, range.end.col), st.cols - 1);
  const c1 = clampTo(Math.max(range.start.col, range.end.col), st.cols - 1);
  return { start: { row: r0, col: c0 }, end: { row: r1, col: c1 } };
}

const tsvField = (t: string): string => (/[\t\r\n"]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t);

/** text/plain for the clipboard: TAB between cells, CRLF between rows (§5.8.4). */
export function rangeAsTsv(s: RenderSheet, range: RangeRef, options?: { values?: "displayed" | "raw" | undefined }): string {
  const st = state(s);
  const { start, end } = clampRange(st, range);
  const raw = options?.values === "raw";
  const lines: string[] = [];
  for (let r = start.row; r <= end.row; r++) {
    const fields: string[] = [];
    for (let c = start.col; c <= end.col; c++) {
      const cell = renderCell(s, r, c);
      const text = !cell ? "" : raw ? (cell.value === null ? "" : cellText({ value: cell.value })) : cell.text;
      fields.push(tsvField(text));
    }
    lines.push(fields.join("\t"));
  }
  return lines.join("\r\n");
}

const esc = (t: string): string => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const cssFamily = (f: string): string => `"${f.replace(/["\\]/g, "")}"`;
const borderCss = (b: RenderBorder): string => `${b.style === "thick" ? 3 : b.style === "medium" || b.style.startsWith("medium") ? 2 : 1}px ${b.style === "double" ? "double" : b.style === "dotted" || b.style === "hair" ? "dotted" : /dash/i.test(b.style) ? "dashed" : "solid"} ${b.color}`;

/** text/html for the clipboard: an escaped <table> with inline styles (§5.8.4). */
export function rangeAsHtml(s: RenderSheet, range: RangeRef): string {
  const st = state(s);
  const { start, end } = clampRange(st, range);
  let html = "<table>";
  for (let r = start.row; r <= end.row; r++) {
    html += "<tr>";
    for (let c = start.col; c <= end.col; c++) {
      const m = mergeIndex(st, r, c);
      const covered = m && (m.r0 !== r || m.c0 !== c);
      // A covered cell whose anchor is inside the range is spanned; one whose anchor is outside is an empty cell.
      if (covered && m.r0 >= start.row && m.c0 >= start.col) continue;
      const cell = covered ? null : renderCell(s, r, c);
      if (!cell) {
        html += "<td></td>";
        continue;
      }
      const f = cell.style.font;
      const css = [`font-family:${cssFamily(f.family)}`, `font-size:${f.sizePt}pt`, `color:${cell.color ?? f.color}`];
      if (f.bold) css.push("font-weight:bold");
      if (f.italic) css.push("font-style:italic");
      if (f.underline !== "none" || f.strike) css.push(`text-decoration:${[f.underline !== "none" ? "underline" : "", f.strike ? "line-through" : ""].filter(Boolean).join(" ")}`);
      if (cell.style.background.kind === "solid") css.push(`background-color:${cell.style.background.color}`);
      const h = cell.style.align.horizontal;
      css.push(`text-align:${h === "general" ? cell.align : h === "centerContinuous" ? "center" : h === "distributed" ? "justify" : h === "fill" ? "left" : h}`);
      css.push(`white-space:${cell.style.align.wrap ? "pre-wrap" : "pre"}`);
      for (const [sideName, b] of Object.entries(cell.style.border) as Array<[string, RenderBorder | undefined]>) {
        if (b && !sideName.startsWith("diagonal")) css.push(`border-${sideName}:${borderCss(b)}`);
      }
      let span = "";
      if (m) {
        const rows = Math.min(m.r1, end.row) - r + 1;
        const cols = Math.min(m.c1, end.col) - c + 1;
        if (rows > 1) span += ` rowspan="${rows}"`;
        if (cols > 1) span += ` colspan="${cols}"`;
      }
      html += `<td${span} style="${esc(css.join(";"))}">${esc(cell.text)}</td>`;
    }
    html += "</tr>";
  }
  return `${html}</table>`;
}

/** A status-bar summary of the cached values in a range (§5.8.4). */
export function rangeStats(s: RenderSheet, range: RangeRef, limit = 1_000_000): RangeStats {
  const st = state(s);
  const { start, end } = clampRange(st, range);
  let count = 0;
  let numericCount = 0;
  let sum = 0;
  let scanned = 0;
  let truncated = false;
  const ordered = st.order !== null;
  outer: for (let r = start.row; r <= end.row; r++) {
    const row = st.sh.rows[ordered ? fileRowOf(st, r) : r];
    for (let c = start.col; c <= end.col; c++) {
      if (++scanned > limit) {
        truncated = true;
        break outer;
      }
      const cell = asCell(row?.[c]);
      const v = cell?.value;
      if (v === null || v === undefined) continue;
      const m = mergeIndex(st, r, c);
      if (m && (m.r0 !== r || m.c0 !== c)) continue;
      count++;
      let n: number | undefined;
      if (typeof v === "number") n = v;
      else if (v instanceof Date) {
        try {
          n = dateToSerial(v, { date1904: st.wb.date1904 });
        } catch {
          n = undefined;
        }
      }
      if (n !== undefined && Number.isFinite(n)) {
        numericCount++;
        sum += n;
      }
    }
  }
  return { count, numericCount, sum, average: numericCount ? sum / numericCount : null, truncated };
}
