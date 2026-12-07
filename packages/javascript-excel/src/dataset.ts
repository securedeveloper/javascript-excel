/**
 * Dataset builders (docs/api.md §4.3): `{ columns, data }` ↔ Sheet.
 *
 * `fromDataset` lays out header rows (with header groups as merged cells),
 * data rows and an optional totals row; `fromDatasets` stacks several blocks
 * on one sheet; `toDataset` goes the other way for import.
 */

import { decodeCell, decodeRange, encodeCell, encodeCol, encodeRange, MAX_COLS, MAX_ROWS } from "./address";
import { type AutoWidthOptions } from "./auto-width";
import { cellText } from "./cells";
import { dateToSerial } from "./dates";
import { LimitError, ValidationError } from "./errors";
import { isoDate, parseIsoDate } from "./internal/iso-date";
import { MergeIndex } from "./internal/merge-index";
import type { TextBudget } from "./internal/text-budget";
import { AUTO_WIDTH, textWidth } from "./internal/write/sheet-features";
import type { Cell, CellInput, CellValue, ColumnProps, ColumnWidth, NumFmt, RichText, Sheet, Style } from "./model";
import { validateSheetName } from "./sheet-names";
import { mergeStyles } from "./styles";
import type { ExcelWarning } from "./warnings";

// ------------------------------------------------------------------ types

/** A dataset: column definitions and rows (objects or arrays). */
export interface Dataset<T> {
  /** Falsy entries are skipped (conditional columns). Omitted: inferred from the keys of the first object row. */
  columns?: Array<ColumnDef<T> | null | false | undefined> | undefined;
  /** Objects (picked by key, path or value) or arrays (picked by index). */
  data: readonly T[];
}

/** A column definition: a leaf (one sheet column) or a header group. */
export type ColumnDef<T> = LeafColumn<T> | GroupColumn<T>;

/** A header group: its title spans its leaf columns (a merged header cell). */
export interface GroupColumn<T> {
  title: string | RichText | Cell;
  headerStyle?: Style | undefined;
  children: Array<ColumnDef<T> | null | false | undefined>;
}

/** What a totals cell may be: a built-in, a fixed cell, or a function of the column's data. */
export type ColumnTotal = "sum" | "average" | "count" | "min" | "max" | CellInput | ((ctx: { range: string; values: CellValue[] }) => CellInput);

/** A leaf column: one sheet column. */
export interface LeafColumn<T> {
  /** Header cell. Default: the key or path, or '' for value/index accessors. */
  title?: string | RichText | Cell | undefined;
  /** Own property name, taken literally ('a.b' is a key containing a dot). */
  key?: string | undefined;
  /** Path into nested data: 'a.b', 'items[0].name', "a['x.y']". */
  path?: string | undefined;
  /** Computed value. */
  value?: ((row: T, ctx: { rowIndex: number }) => CellInput) | undefined;
  /** Array rows: index into the row. */
  index?: number | undefined;
  /** Coerce data cells. Default 'auto': take values as they are. */
  type?: "auto" | "string" | "number" | "boolean" | "date" | "datetime" | undefined;
  numFmt?: NumFmt | undefined;
  /** Style of this column's data cells. */
  style?: Style | undefined;
  /** Merged over options.headerStyle. */
  headerStyle?: Style | undefined;
  width?: ColumnWidth | undefined;
  hidden?: boolean | undefined;
  /** Totals row entry for this column. */
  total?: ColumnTotal | undefined;
}

/** Options for `fromDataset` and `fromDatasets`. */
export interface DatasetOptions<T> {
  /** Sheet name, default 'Sheet1'. An invalid name throws INVALID_SHEET_NAME (§12 Q19). */
  name?: string | undefined;
  /** Top-left cell of the block, default 'A1'. */
  origin?: string | undefined;
  /** Write header rows, default true. */
  header?: boolean | undefined;
  /** Default { font: { bold: true } }. */
  headerStyle?: Style | undefined;
  /** Freeze all header rows. */
  freezeHeader?: boolean | undefined;
  /** Autofilter from the last header row through the last data row (totals excluded). */
  autoFilter?: boolean | undefined;
  /** Estimate column widths from the text. Columns with their own width keep it. */
  autoWidth?: boolean | AutoWidthOptions | undefined;
  rightToLeft?: boolean | undefined;
  /** Totals row label (in the first leaf column, if it has no total) and style. */
  totals?: { label?: string | undefined; style?: Style | undefined } | undefined;
  rowStyle?: ((row: T, rowIndex: number) => Style | undefined) | undefined;
  /** COERCION_FAILED and NON_FINITE_NUMBER. */
  onWarning?: ((w: ExcelWarning) => void) | undefined;
}

/** A block for `fromDatasets`: placed below or to the right of the previous one, optionally offset. */
export type DatasetBlock<T> = Dataset<T> & {
  /**
   * 'below' (default): `gap` empty rows below the lowest row used so far by the previous
   * row of blocks, at the origin column. 'right': on the previous block's top row, `gap`
   * empty columns after its last column.
   */
  placement?: "below" | "right" | undefined;
  offset?: { rows?: number | undefined; cols?: number | undefined } | undefined;
};

// ------------------------------------------------------------- accessors

function columnError(message: string, details: Record<string, unknown> = {}): ValidationError {
  return new ValidationError("INVALID_COLUMN", message, { details });
}

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

/** Parses 'a.b', 'items[0].name', "a['x.y']" and 'a["x"]' into segments. */
export function parsePath(path: string): string[] {
  const segs: string[] = [];
  let i = 0;
  const fail = (): never => {
    throw columnError(`Invalid path ${JSON.stringify(path)}.`, { path });
  };
  if (typeof path !== "string" || path.length === 0) fail();
  while (i < path.length) {
    if (path[i] === "[") {
      const q = path[i + 1];
      if (q === "'" || q === '"') {
        const end = path.indexOf(`${q}]`, i + 2);
        if (end < 0) fail();
        segs.push(path.slice(i + 2, end));
        i = end + 2;
      } else {
        const end = path.indexOf("]", i);
        const n = path.slice(i + 1, end);
        if (end < 0 || !/^\d+$/.test(n)) fail();
        segs.push(n);
        i = end + 1;
      }
      if (path[i] === ".") i++;
      continue;
    }
    let j = i;
    while (j < path.length && path[j] !== "." && path[j] !== "[") j++;
    if (j === i) fail();
    segs.push(path.slice(i, j));
    i = path[j] === "." ? j + 1 : j;
    if (path[j] === "." && i >= path.length) fail();
  }
  for (const s of segs) if (FORBIDDEN_SEGMENTS.has(s)) throw columnError(`Path ${JSON.stringify(path)} uses the forbidden segment ${s}.`, { path, segment: s });
  return segs;
}

const own = (o: unknown, k: string): unknown =>
  o !== null && (typeof o === "object" || typeof o === "function") && Object.prototype.hasOwnProperty.call(o, k) ? (o as Record<string, unknown>)[k] : undefined;

interface Leaf<T> {
  def: LeafColumn<T>;
  /** Column index relative to the block. */
  col: number;
  get: (row: T, rowIndex: number) => CellInput;
}

function accessorOf<T>(def: LeafColumn<T>, position: number): Leaf<T>["get"] {
  const given = [def.key !== undefined, def.path !== undefined, def.value !== undefined, def.index !== undefined].filter(Boolean).length;
  if (given > 1) throw columnError(`Column ${JSON.stringify(def.title ?? def.key ?? def.path)} has more than one accessor (key, path, value, index).`);
  if (def.key !== undefined) {
    if (typeof def.key !== "string") throw columnError("key must be a string.");
    const key = def.key;
    return (row) => own(row, key) as CellInput;
  }
  if (def.path !== undefined) {
    const segs = parsePath(def.path);
    return (row) => {
      let v: unknown = row;
      for (const s of segs) {
        v = own(v, s);
        if (v === undefined) return undefined;
      }
      return v as CellInput;
    };
  }
  if (def.value !== undefined) {
    if (typeof def.value !== "function") throw columnError("value must be a function.");
    const fn = def.value;
    return (row, rowIndex) => fn(row, { rowIndex });
  }
  const index = def.index ?? position;
  if (!Number.isInteger(index) || index < 0) throw columnError(`index must be a non-negative integer, got ${String(def.index)}.`);
  const named = def.index !== undefined;
  return (row) => {
    if (Array.isArray(row)) return row[index] as CellInput;
    if (named || row === null || row === undefined) return undefined;
    throw columnError(`Column ${JSON.stringify(def.title ?? `#${position + 1}`)} has no accessor (key, path, value or index) and the data rows are objects.`);
  };
}

// --------------------------------------------------------------- coercion

const PLAIN_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function isCellObject(v: unknown): v is Cell {
  return typeof v === "object" && v !== null && !(v instanceof Date) && !("error" in v) && !("richText" in v);
}

type Coerced = { value: CellValue | null | undefined; failed: boolean };

function coerce(v: CellValue | null | undefined, type: LeafColumn<unknown>["type"]): Coerced {
  if (v === null || v === undefined || type === undefined || type === "auto") return { value: v, failed: false };
  switch (type) {
    case "string":
      if (v instanceof Date) return { value: Number.isFinite(v.getTime()) ? isoDate(v, "local") : "", failed: false };
      return { value: typeof v === "object" ? cellText(v) : String(v), failed: false };
    case "number":
      if (typeof v === "number") return { value: v, failed: false };
      if (typeof v === "string" && PLAIN_NUMBER.test(v.trim())) return { value: Number(v.trim()), failed: false };
      return { value: typeof v === "object" && !(v instanceof Date) ? cellText(v) : String(v instanceof Date ? isoDate(v, "local") : v), failed: true };
    case "boolean":
      if (typeof v === "boolean") return { value: v, failed: false };
      if (typeof v === "string" && /^(true|false)$/i.test(v.trim())) return { value: v.trim().toLowerCase() === "true", failed: false };
      return { value: typeof v === "object" ? cellText(v) : String(v), failed: true };
    case "date":
    case "datetime": {
      if (v instanceof Date) return Number.isFinite(v.getTime()) ? { value: v, failed: false } : { value: "Invalid Date", failed: true };
      if (typeof v === "number" && Number.isFinite(v)) return { value: new Date(v), failed: false };
      if (typeof v === "string") {
        const d = parseIsoDate(v);
        if (d) return { value: d, failed: false };
      }
      return { value: typeof v === "object" ? cellText(v) : String(v), failed: true };
    }
    default:
      throw columnError(`Unknown column type ${JSON.stringify(type)}.`, { type });
  }
}

// ------------------------------------------------------------- layout

interface Grid {
  rows: CellInput[][];
  merges: string[];
  widths: Map<number, ColumnWidth>; // absolute column → explicit width
  measured: Map<number, number>; // absolute column → widest text (for auto)
  autoCols: Set<number>;
  hidden: Set<number>;
}

const set = (g: Grid, r: number, c: number, v: CellInput): void => {
  if (r >= MAX_ROWS || c >= MAX_COLS) throw new ValidationError("OUT_OF_BOUNDS", `Dataset does not fit the sheet: ${encodeCol(Math.min(c, MAX_COLS - 1))}${r + 1} is out of bounds.`);
  (g.rows[r] ??= [])[c] = v;
};

const range = (r1: number, c1: number, r2: number, c2: number): string => {
  const a = encodeCell({ row: r1, col: c1 });
  const b = encodeCell({ row: r2, col: c2 });
  return a === b ? a : `${a}:${b}`;
};

type Node<T> = { group: GroupColumn<T>; children: Array<Node<T>> } | { leaf: LeafColumn<T> };

function normalise<T>(defs: Array<ColumnDef<T> | null | false | undefined>): Array<Node<T>> {
  const out: Array<Node<T>> = [];
  for (const d of defs) {
    if (!d) continue;
    if (typeof d !== "object") throw columnError("A column definition must be an object.");
    if ("children" in d && d.children !== undefined) {
      if (!Array.isArray(d.children)) throw columnError("children must be an array.");
      const children = normalise(d.children);
      if (children.length) out.push({ group: d, children });
    } else out.push({ leaf: d as LeafColumn<T> });
  }
  return out;
}

const depthOf = <T>(n: Node<T>): number => ("group" in n ? 1 + Math.max(...n.children.map(depthOf)) : 1);
const leafCount = <T>(n: Node<T>): number => ("group" in n ? n.children.reduce((s, c) => s + leafCount(c), 0) : 1);

function titleCell(title: string | RichText | Cell | undefined, style: Style | undefined): CellInput {
  if (title === undefined) return style ? { value: "", style } : "";
  if (isCellObject(title)) return { ...title, style: mergeStyles(style, title.style) };
  return style ? { value: title, style } : title;
}

interface BlockResult {
  headerRows: number;
  /** Last row the block uses, totals included. */
  lastRow: number;
  firstRow: number;
  lastHeaderRow: number;
  lastDataRow: number;
  firstCol: number;
  lastCol: number;
}

function layoutBlock<T>(g: Grid, dataset: Dataset<T>, options: DatasetOptions<T>, top: number, left: number, sheet: string): BlockResult {
  if (typeof dataset !== "object" || dataset === null || !Array.isArray(dataset.data)) {
    throw columnError("A dataset needs a data array.");
  }
  const data = dataset.data;
  let defs = dataset.columns;
  let inferredArrays = false;
  if (defs === undefined) {
    const first = data.find((r) => r !== null && r !== undefined);
    if (Array.isArray(first)) {
      inferredArrays = true;
      const width = data.reduce((m, r) => (Array.isArray(r) ? Math.max(m, r.length) : m), 0);
      defs = Array.from({ length: width }, (_, i) => ({ index: i }));
    } else if (first !== undefined && typeof first === "object") {
      defs = Object.keys(first as object).map((key) => ({ title: key, key }));
    } else defs = [];
  }
  if (!Array.isArray(defs)) throw columnError("columns must be an array.");
  const nodes = normalise(defs);

  // Leaves in order, with their block-relative column.
  const leaves: Array<Leaf<T>> = [];
  const collect = (n: Node<T>): void => {
    if ("group" in n) n.children.forEach(collect);
    else {
      const def = n.leaf;
      leaves.push({ def, col: leaves.length, get: accessorOf(def, leaves.length) });
    }
  };
  nodes.forEach(collect);

  const headerOn = options.header !== false && !inferredArrays && leaves.length > 0;
  const headerRows = headerOn ? Math.max(...nodes.map(depthOf)) : 0;
  const baseHeader = options.headerStyle ?? { font: { bold: true } };

  // Column properties.
  for (const { def, col } of leaves) {
    const c = left + col;
    if (def.width === "auto" || (def.width === undefined && options.autoWidth)) g.autoCols.add(c);
    else if (def.width !== undefined && !g.widths.has(c)) g.widths.set(c, def.width);
    if (def.hidden) g.hidden.add(c);
  }

  // Header rows: groups merge across their leaves; shallow leaves merge down.
  if (headerOn) {
    let next = 0;
    const place = (n: Node<T>, level: number): void => {
      if ("group" in n) {
        const span = leafCount(n);
        const c = left + next;
        set(g, top + level, c, titleCell(n.group.title, mergeStyles(baseHeader, n.group.headerStyle)));
        if (span > 1) g.merges.push(range(top + level, c, top + level, c + span - 1));
        n.children.forEach((child) => place(child, level + 1));
      } else {
        const def = n.leaf;
        const c = left + next++;
        const title = def.title ?? def.key ?? def.path ?? "";
        const cell = titleCell(title, mergeStyles(baseHeader, def.headerStyle));
        set(g, top + level, c, cell);
        if (level < headerRows - 1) g.merges.push(range(top + level, c, top + headerRows - 1, c));
        // Leaf titles count for auto width; group titles do not.
        if (g.autoCols.has(c)) g.measured.set(c, Math.max(g.measured.get(c) ?? 0, textWidth(cellText(cell))));
      }
    };
    nodes.forEach((n) => place(n, 0));
  }

  // Data rows.
  const warn = options.onWarning ?? ((): void => {});
  const dataTop = top + headerRows;
  const sampleRows = typeof options.autoWidth === "object" && options.autoWidth.sampleRows !== undefined ? options.autoWidth.sampleRows : Infinity;
  const columnValues: CellValue[][] = leaves.map(() => []);
  const columnStyles: Array<Style | undefined> = leaves.map(({ def }) => {
    const typeFmt: Style | undefined = def.type === "date" ? { numFmt: 14 } : def.type === "datetime" ? { numFmt: 22 } : undefined;
    const merged = mergeStyles(typeFmt, def.style, def.numFmt !== undefined ? { numFmt: def.numFmt } : undefined);
    return Object.keys(merged).length ? merged : undefined;
  });
  // Style objects are shared, not rebuilt per cell, so the writer's identity cache hits:
  // a column's style object for every row, and one merged object per (column, rowStyle object)
  // when rowStyle returns the same objects (banding). Only a cell's own style forces a new merge.
  const rowMerges = new WeakMap<Style, Array<Style | undefined>>();
  const styleFor = (col: number, rowStyle: Style | undefined, cellStyle: Style | undefined): Style | undefined => {
    if (cellStyle) return mergeStyles(columnStyles[col], rowStyle, cellStyle);
    if (!rowStyle) return columnStyles[col];
    let perColumn = rowMerges.get(rowStyle);
    if (!perColumn) rowMerges.set(rowStyle, (perColumn = []));
    if (!(col in perColumn)) perColumn[col] = mergeStyles(columnStyles[col], rowStyle);
    return perColumn[col];
  };
  data.forEach((row, i) => {
    const r = dataTop + i;
    const rowStyle = options.rowStyle?.(row, i);
    for (const { def, col, get } of leaves) {
      const c = left + col;
      const refOf = (): string => encodeCell({ row: r, col: c });
      const raw = get(row, i);
      let cell: Cell = isCellObject(raw) ? { ...raw } : { value: raw as CellValue | null | undefined };
      if (!cell.formula) {
        const { value, failed } = coerce(cell.value, def.type);
        if (failed) {
          const ref = refOf();
          warn({ code: "COERCION_FAILED", message: `${sheet}!${ref}: value does not fit type '${def.type}'; written as text.`, sheet, ref });
        }
        cell.value = value;
      }
      if (typeof cell.value === "number" && !Number.isFinite(cell.value)) {
        const ref = refOf();
        warn({ code: "NON_FINITE_NUMBER", message: `${sheet}!${ref}: ${String(cell.value)} cannot be stored; the cell is left empty.`, sheet, ref });
        cell = { ...cell, value: null };
      }
      const style = styleFor(col, rowStyle, isCellObject(raw) ? raw.style : undefined);
      const styled = style !== undefined && Object.keys(style).length > 0;
      const out: CellInput = styled ? { ...cell, style } : Object.keys(cell).length === 1 && "value" in cell ? (cell.value as CellInput) : cell;
      if (out !== undefined && out !== null) set(g, r, c, out);
      const v = cell.value;
      if (v !== null && v !== undefined) columnValues[col]!.push(v);
      if (i < sampleRows && g.autoCols.has(c)) g.measured.set(c, Math.max(g.measured.get(c) ?? 0, textWidth(cellText(out))));
    }
  });
  const lastDataRow = dataTop + data.length - 1;

  // Totals row.
  const hasTotals = leaves.some(({ def }) => def.total !== undefined);
  let lastRow = Math.max(top + headerRows - 1, lastDataRow);
  if (hasTotals) {
    const r = lastDataRow + 1;
    const totalsStyle = options.totals?.style;
    leaves.forEach(({ def, col }, k) => {
      const c = left + col;
      const values = columnValues[col]!;
      const dataRange = data.length ? range(dataTop, c, lastDataRow, c) : "";
      let cell: CellInput;
      if (def.total === undefined) {
        if (k !== 0 || options.totals?.label === undefined) return;
        cell = { value: options.totals.label, ...(totalsStyle ? { style: totalsStyle } : {}) };
      } else {
        cell = totalCell(def.total, dataRange, values);
        const base = def.total === "count" ? { ...columnStyles[col], numFmt: undefined } : columnStyles[col];
        const cellStyle = isCellObject(cell) ? cell.style : undefined;
        const style = mergeStyles(base, totalsStyle, cellStyle);
        if (Object.keys(style).length) cell = isCellObject(cell) ? { ...cell, style } : { value: cell as CellValue | null, style };
      }
      set(g, r, c, cell);
      if (g.autoCols.has(c)) g.measured.set(c, Math.max(g.measured.get(c) ?? 0, textWidth(cellText(cell))));
    });
    lastRow = r;
  }
  return {
    headerRows,
    firstRow: top,
    lastHeaderRow: top + headerRows - 1,
    lastDataRow: Math.max(lastDataRow, top + headerRows - 1),
    firstCol: left,
    lastCol: left + Math.max(leaves.length, 1) - 1,
    lastRow,
  };
}

const SUBTOTAL: Record<string, number> = { sum: 109, average: 101, count: 103, min: 105, max: 104 };

function numeric(values: CellValue[]): number[] {
  const out: number[] = [];
  for (const v of values) {
    if (typeof v === "number") out.push(v);
    else if (v instanceof Date) {
      try {
        out.push(dateToSerial(v));
      } catch {
        // dates Excel cannot store are not counted
      }
    }
  }
  return out;
}

function totalCell(total: ColumnTotal, dataRange: string, values: CellValue[]): CellInput {
  if (typeof total === "function") return total({ range: dataRange, values });
  if (typeof total === "string" && total in SUBTOTAL) {
    const nums = numeric(values);
    let cached: CellValue;
    switch (total) {
      case "sum":
        cached = nums.reduce((a, b) => a + b, 0);
        break;
      case "average":
        cached = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : { error: "#DIV/0!" };
        break;
      case "count":
        cached = values.length; // COUNTA: every non-empty cell
        break;
      case "min":
        cached = nums.length ? Math.min(...nums) : 0;
        break;
      default:
        cached = nums.length ? Math.max(...nums) : 0;
    }
    // Without data rows there is no range for SUBTOTAL; the value alone is written.
    return dataRange ? { formula: `SUBTOTAL(${SUBTOTAL[total]},${dataRange})`, value: cached } : { value: cached };
  }
  return total as CellInput;
}

function finish<T>(g: Grid, options: DatasetOptions<T>, first: BlockResult | undefined, name: string): Sheet {
  const sheet: Sheet = { name, rows: g.rows };
  if (g.merges.length) sheet.merges = g.merges;
  const auto = typeof options.autoWidth === "object" ? options.autoWidth : {};
  const min = auto.min ?? AUTO_WIDTH.min;
  const max = Math.min(255, auto.max ?? AUTO_WIDTH.max);
  const cols = new Set<number>([...g.widths.keys(), ...g.autoCols, ...g.hidden]);
  if (cols.size) {
    const colProps: Array<ColumnProps | undefined> = [];
    for (const c of [...cols].sort((a, b) => a - b)) {
      const p: ColumnProps = {};
      const w = g.autoCols.has(c) ? Math.min(max, Math.max(min, (g.measured.get(c) ?? 0) + AUTO_WIDTH.padding)) : g.widths.get(c);
      if (w !== undefined) p.width = w;
      if (g.hidden.has(c)) p.hidden = true;
      colProps[c] = p;
    }
    sheet.colProps = colProps;
  }
  const view: NonNullable<Sheet["view"]> = {};
  if (options.rightToLeft) view.rightToLeft = true;
  if (options.freezeHeader && first && first.headerRows > 0) view.freeze = { rows: first.lastHeaderRow + 1 };
  if (Object.keys(view).length) sheet.view = view;
  if (options.autoFilter && first && first.headerRows > 0) {
    sheet.autoFilter = range(first.lastHeaderRow, first.firstCol, first.lastDataRow, first.lastCol);
  }
  return sheet;
}

function sheetName(options: { name?: string | undefined }): string {
  const name = options.name ?? "Sheet1";
  const problem = validateSheetName(name);
  if (problem) throw new ValidationError("INVALID_SHEET_NAME", `Sheet name ${JSON.stringify(name)} is invalid (${problem}).`, { details: { sheet: name, problem } });
  return name;
}

function originOf(options: { origin?: string | undefined }): { row: number; col: number } {
  if (options.origin === undefined) return { row: 0, col: 0 };
  return decodeCell(options.origin);
}

const newGrid = (): Grid => ({ rows: [], merges: [], widths: new Map(), measured: new Map(), autoCols: new Set(), hidden: new Set() });

/** Builds a sheet from `{ columns, data }`. */
export function fromDataset<T>(dataset: Dataset<T>, options: DatasetOptions<T> = {}): Sheet {
  const name = sheetName(options);
  const origin = originOf(options);
  const g = newGrid();
  const block = layoutBlock(g, dataset, options, origin.row, origin.col, name);
  return finish(g, options, block, name);
}

/**
 * Places several datasets on one sheet (replaces the old xSteps/ySteps).
 * A block with placement 'below' (the default) starts `gap` empty rows
 * (default 1) below the lowest row used by the previous row of blocks, or
 * `offset.rows` rows when given, and `offset.cols` columns right of the
 * origin. A block with placement 'right' starts on the previous block's top
 * row (moved down by `offset.rows`), `gap` empty columns plus `offset.cols`
 * after the previous block's last column. Freeze and filter apply to the
 * first block with header rows.
 */
export function fromDatasets(blocks: Array<DatasetBlock<any>>, options: DatasetOptions<any> & { gap?: number | undefined } = {}): Sheet {
  if (!Array.isArray(blocks)) throw columnError("fromDatasets needs an array of datasets.");
  const name = sheetName(options);
  const origin = originOf(options);
  const gap = options.gap ?? 1;
  if (!Number.isInteger(gap) || gap < 0) throw columnError(`gap must be a non-negative integer, got ${String(gap)}.`);
  const g = newGrid();
  let first: BlockResult | undefined;
  let prev: { top: number; lastCol: number } | undefined;
  // Lowest row used by the current row of blocks (a 'below' block and the 'right' blocks after it).
  let bottom = origin.row - 1;
  blocks.forEach((block, i) => {
    const placement = block?.placement ?? "below";
    if (placement !== "below" && placement !== "right") {
      throw columnError(`placement must be 'below' or 'right', got ${JSON.stringify(placement)}.`, { block: i, placement });
    }
    const offRows = block.offset?.rows;
    const offCols = block.offset?.cols ?? 0;
    let top: number;
    let left: number;
    if (prev && placement === "right") {
      top = prev.top + (offRows ?? 0);
      left = prev.lastCol + 1 + gap + offCols;
    } else {
      top = i === 0 ? origin.row + (offRows ?? 0) : bottom + 1 + (offRows ?? gap);
      left = origin.col + offCols;
      bottom = top - 1;
    }
    const result = layoutBlock(g, block, options, top, left, name);
    if (!first && result.headerRows > 0) first = result;
    prev = { top, lastCol: result.lastCol };
    bottom = Math.max(bottom, result.lastRow);
  });
  return finish(g, options, first, name);
}

// --------------------------------------------------------------- toDataset

const SUBTOTAL_FORMULA = /^\s*=?\s*SUBTOTAL\s*\(/i;

/** A row with at least one formula, all of them SUBTOTAL(...): the totals row fromDataset writes. */
function isTotalsRow(row: ReadonlyArray<CellInput>): boolean {
  let formulas = 0;
  for (const c of row) {
    if (!isCellObject(c) || !c.formula) continue;
    if (!SUBTOTAL_FORMULA.test(c.formula)) return false;
    formulas++;
  }
  return formulas > 0;
}

/** Options for `toDataset`. */
export interface ToDatasetOptions {
  /** Zero-based header row, default 0; false = no header, keys are column letters. */
  headerRow?: number | false | undefined;
  /** Range to read, e.g. 'A1:F100'. Default: sheet.dimension, else the used range. */
  range?: string | undefined;
  /** 'value' (default): each field is the cell's value; 'cell': the whole Cell. */
  values?: "value" | "cell" | undefined;
  /**
   * Drop a totals row at the end. 'auto' (default): drop the last row when it
   * has at least one formula and all its formulas are SUBTOTAL(...), as
   * fromDataset writes them (a label such as "Total" may sit next to them).
   * true: always drop the last row. false: keep it.
   */
  skipTotals?: "auto" | boolean | undefined;
  /** Header rows from `headerRow` on, flattened into one title per column (merged cells expanded). Default 1. */
  headerRows?: number | undefined;
  /** Joins the parts of a multi-row title. Default ' / '. */
  join?: string | undefined;
}

/** The result of `toDataset`. Rows are null-prototype objects. */
export interface DatasetResult {
  columns: Array<{ title: string; key: string }>;
  data: Array<Record<string, unknown>>;
}

function usedRange(sheet: Sheet<CellInput>): { start: { row: number; col: number }; end: { row: number; col: number } } | undefined {
  let minR = Infinity, maxR = -1, minC = Infinity, maxC = -1;
  sheet.rows.forEach((row, r) =>
    row?.forEach((c, col) => {
      if (c === undefined || c === null) return;
      minR = Math.min(minR, r);
      maxR = Math.max(maxR, r);
      minC = Math.min(minC, col);
      maxC = Math.max(maxC, col);
    }),
  );
  return maxR < 0 ? undefined : { start: { row: minR, col: minC }, end: { row: maxR, col: maxC } };
}

/**
 * Reads a sheet back into `{ columns, data }` (import direction). Keys come
 * from the header text, deduplicated with _2, _3...; an empty header gives the
 * column letter. Empty rows are skipped. Rows are null-prototype objects, so
 * a header named __proto__ in an untrusted file is just a key.
 */
export function toDataset(sheet: Sheet<Cell> | Sheet, options: ToDatasetOptions = {}): DatasetResult {
  const { columns, data } = toDatasetDetailed(sheet, options);
  return { columns: columns.map(({ title, key }) => ({ title, key })), data };
}

/** @internal toDataset plus what javascript-excel/import needs: letters, row numbers, whether a totals row was dropped. */
export interface DetailedDataset {
  columns: Array<{ title: string; key: string; letter: string }>;
  data: Array<Record<string, unknown>>;
  /** 1-based sheet row of each data entry. */
  rowNumbers: number[];
  totalsSkipped: boolean;
  /** The range read, or undefined for an empty sheet. */
  range: string | undefined;
}

/** Key length up to which a key costs nothing per data row (maxTotalTextLength, JSE-63). */
const LONG_KEY = 256;

/** @internal What javascript-excel/import bounds while it builds the dataset (JSE-68). */
export interface DatasetBudget {
  /** Empty fields the rows may be padded with: a column where a data row has no cell, or a cell with neither value nor formula. */
  maxCells: number;
  /**
   * maxTotalTextLength (JSE-63). Row objects share the key strings, so keys do not multiply memory
   * per row; what does: a title joined from a multi-row header (multiRowTitles) and a deduplicated key (`Title_2`, `Title_3`, …) is a new string built from the
   * title, charged its full length before it is built (a title's own first use is free), and every
   * data row after the first does work on each key, charged only for the part of a key past
   * LONG_KEY (256) characters, so ordinary titles cost nothing per row.
   */
  text?: TextBudget | undefined;
}

/**
 * Every data row gets a key for every column, null where the row has no cell
 * (the contract of toDataset). A wide header over short rows therefore costs
 * rows × columns, far beyond the cells the sheet holds: 16,384 titles over
 * 10,000 three-cell rows are 164 million fields. This counts those empty
 * fields, row by row in the order they would be built, and refuses at the
 * first row that passes `max`, before any row is built (JSE-68). A cell with
 * neither value nor formula (only a hyperlink, which the reader charges to
 * maxItems, or a style) is an empty field too. Work is
 * bounded by the cells visited plus `max`: a row costs at most its stored
 * cells plus its empty fields.
 */
function checkPadding(s: Sheet<CellInput>, rng: { start: { col: number }; end: { row: number; col: number } }, firstData: number, max: number): void {
  const width = rng.end.col - rng.start.col + 1;
  const height = rng.end.row - firstData + 1;
  if (height <= 0 || width * height <= max) return; // cannot pass it
  let padding = 0;
  let rows = 0;
  for (let r = firstData; r <= rng.end.row; r++) {
    const row = s.rows[r];
    if (!row) continue;
    const end = Math.min(rng.end.col, row.length - 1);
    let any = false;
    let present = 0;
    for (let c = rng.start.col; c <= end; c++) {
      const v = row[c];
      if (v === undefined || v === null) continue;
      // A cell with neither value nor formula (one that only carries a hyperlink or a style)
      // still becomes a null field: it is counted as empty, as the empty-row test treats it.
      if (isCellObject(v) && (v.value === undefined || v.value === null) && !v.formula) continue;
      present++;
      any = true;
    }
    if (!any) continue; // an empty row is skipped, not built
    rows++;
    padding += width - present;
    if (padding > max) {
      throw new LimitError(
        "LIMIT_EXCEEDED",
        `The dataset needs more than maxCells (${max}) empty fields: ${rows} data rows × ${width} columns hold few cells. Read a narrower range or set maxColumns.`,
        { details: { limit: "maxCells", value: padding, max, rows, columns: width } },
      );
    }
  }
}

/** @internal */
export function toDatasetDetailed(sheet: Sheet<Cell> | Sheet, options: ToDatasetOptions = {}, budget?: DatasetBudget): DetailedDataset {
  const s = sheet as Sheet<CellInput>;
  const rng = options.range ? decodeRange(options.range) : s.dimension ? decodeRange(s.dimension) : usedRange(s);
  if (!rng) return { columns: [], data: [], rowNumbers: [], totalsSkipped: false, range: undefined };
  const headerRow = options.headerRow ?? 0;
  if (headerRow !== false && (!Number.isInteger(headerRow) || headerRow < 0)) throw columnError(`headerRow must be a non-negative integer or false, got ${String(headerRow)}.`);
  const headerRows = options.headerRows ?? 1;
  if (!Number.isInteger(headerRows) || headerRows < 1) throw columnError(`headerRows must be a positive integer, got ${String(headerRows)}.`);
  const join = options.join ?? " / ";
  if (typeof join !== "string") throw new TypeError("join must be a string");
  const asCell = options.values === "cell";

  const titleOf = headerRow === false ? undefined : headerRows === 1 ? (c: number) => cellText(s.rows[headerRow]?.[c]).trim() : multiRowTitles(s, headerRow, headerRows, join, rng.start.col, budget?.text);
  const columns: DetailedDataset["columns"] = [];
  const used = new Map<string, number>();
  const text = budget?.text;
  for (let c = rng.start.col; c <= rng.end.col; c++) {
    const letter = encodeCol(c);
    const title = titleOf ? titleOf(c) : letter;
    const base = title === "" ? letter : title;
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    // maxTotalTextLength: `${base}_${n}` is a new string, charged before it is built.
    if (text && n > 1) text.charge(base.length + 1 + String(n).length);
    columns.push({ title, key: n === 1 ? base : `${base}_${n}`, letter });
  }

  const data: DetailedDataset["data"] = [];
  const rowNumbers: number[] = [];
  let lastRaw: ReadonlyArray<CellInput> | undefined;
  const firstData = headerRow === false ? rng.start.row : Math.max(rng.start.row, headerRow + headerRows);
  if (budget) checkPadding(s, rng, firstData, budget.maxCells);
  // maxTotalTextLength: each data row after the first is charged the keys' length past LONG_KEY.
  let longKeyChars = 0;
  if (text) for (const c of columns) longKeyChars += Math.max(0, c.key.length - LONG_KEY);
  // Row objects built: the totals row that skipTotals drops later was built, and charged, too.
  let built = 0;
  for (let r = firstData; r <= rng.end.row; r++) {
    const row = s.rows[r];
    if (!row) continue;
    let any = false;
    const obj = Object.create(null) as Record<string, unknown>;
    columns.forEach(({ key }, k) => {
      const c = row[rng.start.col + k];
      const empty = c === undefined || c === null || (isCellObject(c) && (c.value === undefined || c.value === null) && !c.formula);
      if (!empty) any = true;
      obj[key] = asCell ? (c === undefined ? null : isCellObject(c) ? c : { value: c }) : c === undefined || c === null ? null : isCellObject(c) ? (c.value ?? null) : c;
    });
    if (any) {
      if (text && built++ > 0 && longKeyChars > 0) text.charge(longKeyChars);
      data.push(obj);
      rowNumbers.push(r + 1);
      lastRaw = row.slice(rng.start.col, rng.end.col + 1);
    }
  }
  const skipTotals = options.skipTotals ?? "auto";
  let totalsSkipped = false;
  if (data.length && (skipTotals === true || (skipTotals === "auto" && lastRaw && isTotalsRow(lastRaw)))) {
    data.pop();
    rowNumbers.pop();
    totalsSkipped = true;
  }
  return { columns, data, rowNumbers, totalsSkipped, range: encodeRange(rng) };
}

/**
 * Titles of a header spanning several rows: the text of each row joined,
 * with merged cells expanded (a group title merged across columns prefixes
 * each of them) and a cell merged down through the rows counted once.
 *
 * Without merges (CSV), a group title is written once, over the first of its
 * columns: "Q1," over "Jan,Feb". So an empty, unmerged cell in an upper header
 * row takes the nearest non-empty cell to its left in that row, as long as
 * the column has text in a lower header row (it is a sub-column). The fill
 * stops at the table's first column and at a merged cell, whose extent the
 * merge already gives.
 */
function multiRowTitles(s: Sheet<CellInput>, top: number, count: number, join: string, firstCol: number, text?: TextBudget): (c: number) => string {
  const bottom = top + count - 1;
  const merges = new MergeIndex(
    (s.merges ?? []).map((m) => decodeRange(m)).filter((m) => m.start.row <= bottom && m.end.row >= top),
    top,
    bottom,
  );
  const mergeAt = (r: number, c: number) => merges.covering(r, c);
  const textAt = (r: number, c: number) => cellText(s.rows[r]?.[c]).trim();
  // The text a group title leaves to its right: for column c, the nearest
  // non-empty text left of c in the row, or "" when a merged cell comes first.
  // Built left to right per row on demand, so the headers cost one pass.
  const fills = new Map<number, string[]>();
  const filledFromLeft = (r: number, c: number): string => {
    if (c <= firstCol) return "";
    let row = fills.get(r);
    if (!row) fills.set(r, (row = [""])); // row[i] is the value for column firstCol + i
    while (row.length <= c - firstCol) {
      const k = firstCol + row.length - 1;
      row.push(mergeAt(r, k) ? "" : textAt(r, k) || row[row.length - 1]!);
    }
    return row[c - firstCol]!;
  };
  const budgetText = text;
  return (c) => {
    const parts: string[] = [];
    let last: unknown;
    for (let r = top; r <= bottom; r++) {
      const m = mergeAt(r, c);
      const id = m ?? `${r}`;
      if (id === last) continue;
      last = id;
      let text = m ? cellText(s.rows[m.start.row]?.[m.start.col]).trim() : textAt(r, c);
      if (text === "" && !m && r < bottom) {
        let subColumn = false;
        for (let q = r + 1; q <= bottom && !subColumn; q++) subColumn = mergeAt(q, c) === undefined && textAt(q, c) !== "";
        if (subColumn) text = filledFromLeft(r, c);
      }
      if (text !== "") parts.push(text);
    }
    if (parts.length < 2) return parts[0] ?? "";
    // maxTotalTextLength (JSE-63): a joined title is a new string, in every column it is built for
    // (a group title merged over many columns is copied into each), so it is charged its full
    // length before it is built; a title that is one cell's own text is that cell's string.
    if (budgetText) {
      let n = join.length * (parts.length - 1);
      for (const p of parts) n += p.length;
      budgetText.charge(n);
    }
    return parts.join(join);
  };
}
