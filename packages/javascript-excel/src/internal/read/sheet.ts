/**
 * Worksheet part -> model sheet (docs/api.md §3.3–3.7, §5.2). Internal.
 *
 * A streaming handler: cells are converted as soon as each `<c>` closes, and
 * nothing but the model is kept.
 */

import type { Cell, CellValue, ColumnProps, Hyperlink, PrintSetup, RichText, RowProps, Sheet, SheetView } from "../../model";
import { LimitError } from "../../errors";
import { AutoFilterReader } from "./autofilter";
import type { ReadContext } from "./context";
import { canShift, colLetters, colNumber, compileFormula, formulaShape, MAX_SHARED_FORMULA_LENGTH, partsOf, shiftCompiled, shiftedLength, type CompiledFormula } from "./formula";
import { isDateFormat } from "../../numfmt";
import type { Relationship } from "./opc";
import { serialToDate } from "../../dates";
import { excerpt } from "../excerpt";
import { cellTextTooLong, StringItem, TextBudget, XstringLength, decodeXstring } from "./strings";
import { bool, color, int, num, type StyleTable } from "./styles";
import type { XmlAttrs, XmlControl, XmlHandler } from "./xml-reader";
import { parseIsoDate } from "../csv/infer";
import { textLength, type TextBudget as TotalTextBudget } from "../text-budget";

export const MAX_ROWS = 1_048_576;
export const MAX_COLS = 16_384;
/** Synchronous loops over long lists consult the signal once per ABORT_EVERY + 1 (4,096) items (JSE-52). */
export const ABORT_EVERY = 4095;
/** `<col>` ranges kept before they are applied together (see SheetParser.flushCols). */
const COL_BATCH = 16_384;

const ERROR_CODES = new Set(["#NULL!", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#N/A", "#GETTING_DATA", "#SPILL!", "#CALC!", "#FIELD!", "#BLOCKED!", "#CONNECT!", "#UNKNOWN!", "#BUSY!", "#PYTHON!", "#EXTERNAL!"]);

/**
 * Shared-string cells whose text is filled in after the sheets are parsed
 * (ReadOptions.maxRows): the reader then decodes only the shared strings
 * up to the highest index the read rows use. Parallel arrays, one entry per
 * cell, kept small because a capped read can still hold many cells.
 */
export class DeferredStrings {
  readonly cells: Cell[] = [];
  readonly indexes: number[] = [];
  readonly rows: Array<Array<Cell | undefined>> = [];
  readonly cols: number[] = [];
  readonly refs: string[] = [];
  readonly sheets: string[] = [];
  readonly parts: string[] = [];
  maxIndex = -1;

  /** Fills each cell from `sst`; a missing entry is reported and the cell dropped unless it has a formula or style, as on the full path. */
  resolve(sst: ReadonlyArray<string | RichText>, warn: (ref: string, sheet: string, part: string, index: number) => void, checkAbort?: () => void, text?: TotalTextBudget): void {
    // maxTotalTextLength (JSE-63): as on the eager path (SheetParser.convert), every cell that takes
    // a string after the first is charged its length, in the order the cells were read.
    const seen = new Uint8Array(sst.length);
    for (let i = 0; i < this.cells.length; i++) {
      if (checkAbort && (i & ABORT_EVERY) === ABORT_EVERY) checkAbort();
      const cell = this.cells[i]!;
      const str = sst[this.indexes[i]!];
      if (str === undefined) {
        warn(this.refs[i]!, this.sheets[i]!, this.parts[i]!, this.indexes[i]!);
        delete cell.value;
        cell.type = "empty";
        const row = this.rows[i]!;
        // Only if the slot still holds this cell (a later duplicate may have replaced it).
        if (cell.formula === undefined && cell.style === undefined && row[this.cols[i]!] === cell) row[this.cols[i]!] = undefined;
        continue;
      }
      if (text) {
        const idx = this.indexes[i]!;
        if (seen[idx] === 1) text.charge(textLength(str));
        else seen[idx] = 1;
      }
      cell.value = str;
      cell.type = typeof str === "string" ? "string" : "richText";
    }
  }
}

export interface SheetOptions {
  formulas: boolean;
  /**
   * What a cell that shares a formula carries (JSE-62): "shifted", its own
   * translated text (ReadOptions.formulas); "master", the master's text as it
   * is, for callers that use only values and whether a cell has a formula
   * (importDataset). Which cells have a formula, and the warnings, are the same.
   * Default "shifted".
   */
  sharedFormulaText?: "shifted" | "master";
  dates: "date" | "serial";
  dateZone: "local" | "utc";
  richText: "runs" | "plain";
  /** Keep the stored `<v>` text of number and ISO-date cells in `cell.rawText` (ReadOptions.rawText). */
  rawText: boolean;
  date1904: boolean;
  /** Rows at or beyond this zero-based index are skipped (ReadOptions.maxRows). */
  maxRows: number;
  /**
   * false (inspect, JSE-71): every cell is converted, checked and counted as
   * a read keeps it, then dropped; merges and selections are counted, not
   * kept; a hyperlink is kept only when it could pass maxColumns. Default true.
   */
  keepCells?: boolean;
  /**
   * Read the criteria of the worksheet's own autofilter into
   * `sheet.autoFilterState` (JSE-99); without keepCells they are checked and
   * counted, not kept. false (importDataset): not read. Default true.
   */
  autoFilterCriteria?: boolean;
}

interface PendingCell {
  row: number;
  col: number;
  ref: string;
  t: string;
  s: number;
  v: string | undefined;
  f: string | undefined;
  fType: string | undefined;
  fRef: string | undefined;
  fSi: string | undefined;
  inline: string | RichText | undefined;
}

/** Bytes (UTF-8) of shared-formula masters a sheet keeps, at most, until a copy needs them (inspect, JSE-71). */
export const PENDING_TEXT: number = 8 * 1024 * 1024;

/**
 * A shared formula's master as inspect keeps it (keepCells false, JSE-71):
 * numbers only, in one small object; the bounds are canShift's.
 */
const UTF8 = new (globalThis as unknown as { TextEncoder: new () => { encode(s: string): Uint8Array } }).TextEncoder();
const UTF8_TEXT = new (globalThis as unknown as { TextDecoder: new () => { decode(b: Uint8Array): string } }).TextDecoder();

class LeanMaster {
  rowMin = Infinity;
  rowMax = -Infinity;
  colMin = Infinity;
  colMax = -Infinity;
  /** Whether every copy fits maxCellTextLength; `parts`, when set, decides per copy instead. */
  fits = false;
  fixed = 0;
  parts: number[] | undefined = undefined;
  /** The master's text, as UTF-8, until it is shaped (setLean); then undefined. */
  text: Uint8Array | string | undefined = undefined;
  constructor(
    readonly row: number,
    readonly col: number,
    readonly length: number,
  ) {}
}

interface RawHyperlink {
  ref: string;
  relId: string | undefined;
  location: string | undefined;
  tooltip: string | undefined;
}

/** Maximum digit width of Calibri 11 in pixels; the writer uses the same value (internal/write/sheet-features.ts). */
const MAX_DIGIT_WIDTH = 7;

/**
 * A column width as stored in the file (characters plus padding, ECMA-376
 * §18.3.1.13) to the width Excel's UI shows, which the model uses (§3.3).
 * The inverse of the writer's conversion: 20 is written as 20.7109375 and
 * reads back as 20.
 */
export function fileWidthToChars(width: number): number {
  if (width <= 0) return 0;
  const px = Math.trunc(((256 * width + Math.trunc(128 / MAX_DIGIT_WIDTH)) / 256) * MAX_DIGIT_WIDTH);
  return Math.max(0, Math.trunc(((px - 5) / MAX_DIGIT_WIDTH) * 100 + 0.5) / 100);
}

/** Parses "B12" -> [row 11, col 1]; undefined if not an A1 cell reference. */
export function parseRef(ref: string): [number, number] | undefined {
  // A hand-written scanner: this runs once per cell (JSE-8 profile).
  const n = ref.length;
  let i = 0;
  if (ref.charCodeAt(0) === 36) i++; // $
  let col = 0;
  const colStart = i;
  for (; i < n; i++) {
    let c = ref.charCodeAt(i);
    if (c >= 97 && c <= 122) c -= 32; // lower case
    if (c < 65 || c > 90) break;
    col = col * 26 + (c - 64);
  }
  const letters = i - colStart;
  if (letters < 1 || letters > 3) return undefined;
  if (ref.charCodeAt(i) === 36) i++;
  let row = 0;
  const rowStart = i;
  for (; i < n; i++) {
    const c = ref.charCodeAt(i);
    if (c < 48 || c > 57) return undefined;
    row = row * 10 + (c - 48);
  }
  const digits = i - rowStart;
  if (digits < 1 || digits > 7) return undefined;
  return [row - 1, col - 1];
}

/** "A1:B2" -> A1 with the dollar signs removed (sheet qualification stripped). */
function cleanRange(ref: string): string {
  const bang = ref.lastIndexOf("!");
  return (bang === -1 ? ref : ref.slice(bang + 1)).replace(/\$/g, "");
}

/**
 * A date-formatted number as a Date, or undefined when it is not a valid
 * serial: negative, beyond 9999-12-31, or the 1900 system's fictitious
 * 1900-02-29 (serial 60), which `serialToDate` maps to 1900-03-01.
 */
function dateOf(serial: number, date1904: boolean, dateZone: "local" | "utc"): Date | undefined {
  if (!date1904 && Math.floor(serial) === 60) return undefined;
  try {
    return serialToDate(serial, { date1904, dateZone });
  } catch {
    return undefined;
  }
}

export class SheetParser implements XmlHandler {
  readonly sheet: Sheet<Cell>;
  private readonly rows: Array<Array<Cell | undefined> | undefined> = [];
  private readonly rowProps: Array<RowProps | undefined> = [];
  private readonly colProps: Array<ColumnProps | undefined> = [];
  /** `<col>` ranges not applied yet, in document order: [first, end) columns, zero-based. */
  private colRanges: Array<{ first: number; end: number; p: ColumnProps }> = [];
  /** Per column, the properties of the last `<col>` element that covers it, as far as applied. */
  private readonly colOwner: Array<ColumnProps | undefined> = [];
  /** Columns that `colOwner` holds. */
  private colCount = 0;
  /** The columns [colLo, colHi) that `colOwner` can hold. */
  private colLo = MAX_COLS;
  private colHi = 0;
  /** Steps spent on `<col>` ranges, from the first batch to the column objects in finish() (for the linear-work tests, JSE-52). */
  colWork = 0;
  private readonly merges: string[] = [];
  private readonly hyperlinks: RawHyperlink[] = [];
  /** Shared formula masters by `si`; compiled when the first cell that shares one needs it. */
  private readonly shared = new Map<string, { formula: string; row: number; col: number; ref: string; compiled: CompiledFormula | undefined }>();
  private view: SheetView | undefined;
  private print: PrintSetup | undefined;
  private fitToPage = false;
  private fitTo: { width?: number; height?: number } | undefined;
  /** The worksheet's own `<autoFilter>` while it is open, and its index in `path`. */
  private filter: AutoFilterReader | undefined;
  private filterAt = 0;

  private path: string[] = [];
  private curRow = -1;
  private nextCol = 0;
  private cell: PendingCell | undefined;
  private textTarget: "v" | "f" | "hf" | undefined;
  private buf = "";
  private inline: StringItem | undefined;
  private inlineDepth = 0;
  private viewCount = 0;
  private activePane: string | undefined;
  private selections: Array<{ pane: string | undefined; activeCell: string | undefined; sqref: string | undefined }> = [];
  private headerKey: string | undefined;
  private minRow = Infinity;
  private minCol = Infinity;
  private maxRow = -1;
  private maxCol = -1;
  private truncated = false;
  private control: XmlControl | undefined;
  /** opts.keepCells (default true). */
  private readonly keep: boolean;
  /** Cells kept (or, without keepCells, that would have been), as maxCells counts them. */
  cellCount = 0;
  /** Without keepCells: the shared-formula masters by si, their reference records, and the masters whose text is pending (setLean). */
  private readonly lean = new Map<string, LeanMaster>();
  private leanRecords = 0;
  private pending: LeanMaster[] = [];
  private pendingHead = 0;
  /** Masters in `pending` that still wait (have text); the others are dropped by compactPending. */
  private pendingLive = 0;
  private pendingText = 0;
  /** Without keepCells: the rows that had properties, one bit per row (for counting each once, as `rowProps` does). */
  private rowPropSeen: Uint8Array | undefined;

  constructor(
    name: string,
    state: Sheet["state"],
    private readonly ctx: ReadContext,
    private readonly styles: StyleTable,
    private readonly opts: SheetOptions,
    private readonly part: string,
  ) {
    this.sheet = { name, rows: this.rows };
    if (state && state !== "visible") this.sheet.state = state;
    this.keep = opts.keepCells !== false;
  }

  // ------------------------------------------------------------------ events

  attach(control: XmlControl): void {
    this.control = control;
  }

  open(name: string, a: XmlAttrs, empty: boolean): void {
    if (this.inline) {
      if (!empty) this.inlineDepth++;
      this.inline.open(name, a);
      if (empty) this.inline.close(name);
      return;
    }
    const parent = this.path.at(-1);
    if (!empty) this.path.push(name);
    // Elements inside the autofilter are also handled as before (the switch below).
    if (this.filter) this.filter.open(name, a, empty, this.path.length - (empty ? 0 : 1) - this.filterAt - 1, this.path[this.filterAt + 1] ?? name);
    switch (name) {
      case "c":
        if (parent === "row") this.openCell(a, empty);
        return;
      case "v":
        if (this.cell) this.startText("v");
        return;
      case "f":
        if (this.cell) {
          this.cell.fType = a.get("t");
          this.cell.fRef = a.get("ref");
          this.cell.fSi = a.get("si");
          this.cell.f = "";
          if (!empty) this.startText("f");
        }
        return;
      case "is":
        if (this.cell && !empty) {
          this.inline = new StringItem((n) => this.ctx.charge(n), this.ctx.limits.maxCellTextLength, this.cell.ref ? { ref: this.cell.ref } : {});
          this.inlineDepth = 0;
        }
        return;
      case "row":
        if (parent === "sheetData") this.openRow(a);
        return;
      case "col":
        if (parent === "cols") this.openCol(a);
        return;
      case "mergeCell": {
        const ref = a.get("ref");
        if (ref) {
          this.ctx.charge(1);
          if (this.keep) this.merges.push(cleanRange(ref));
        }
        return;
      }
      case "hyperlink":
        if (parent === "hyperlinks") {
          const ref = a.get("ref");
          if (ref) this.ctx.charge(1); // the hyperlink, and the empty cell it may create
          if (ref && (this.keep || this.mayBeTooWide(ref))) this.hyperlinks.push({ ref: cleanRange(ref), relId: a.getPrefixed("id"), location: a.get("location"), tooltip: a.get("tooltip") });
        }
        return;
      case "sheetView":
        this.openView(a);
        return;
      case "pane":
        if (parent === "sheetView" && this.viewCount === 1) this.openPane(a);
        return;
      case "selection":
        if (parent === "sheetView" && this.viewCount === 1) {
          this.ctx.charge(1);
          if (this.keep) this.selections.push({ pane: a.get("pane"), activeCell: a.get("activeCell"), sqref: a.get("sqref") });
        }
        return;
      case "sheetFormatPr": {
        const w = num(a.get("defaultColWidth"));
        if (w !== undefined) this.sheet.defaultColWidth = fileWidthToChars(w);
        const h = num(a.get("defaultRowHeight"));
        if (h !== undefined) this.sheet.defaultRowHeight = h;
        return;
      }
      case "tabColor":
        if (parent === "sheetPr") {
          const c = color(a);
          if (c) this.sheet.tabColor = c;
        }
        return;
      case "pageSetUpPr":
        if (parent === "sheetPr") this.fitToPage = bool(a.get("fitToPage"), false);
        return;
      case "autoFilter":
        if (parent === "worksheet") {
          const ref = a.get("ref");
          if (ref) {
            this.sheet.autoFilter = cleanRange(ref);
            // The criteria belong to the element whose range is kept: a later one replaces them.
            delete this.sheet.autoFilterState;
            if (!empty) this.openFilter(this.sheet.autoFilter);
          }
        }
        return;
      case "printOptions":
        this.openPrintOptions(a);
        return;
      case "pageMargins":
        this.openMargins(a);
        return;
      case "pageSetup":
        if (parent === "worksheet") this.openPageSetup(a);
        return;
      case "oddHeader":
      case "oddFooter":
      case "evenHeader":
      case "evenFooter":
      case "firstHeader":
      case "firstFooter":
        if (parent === "headerFooter" && !empty) {
          this.headerKey = name;
          this.startText("hf");
        }
        return;
      default:
        return;
    }
  }

  close(name: string): void {
    if (this.inline) {
      if (this.inlineDepth === 0 && name === "is") {
        if (this.cell) this.cell.inline = this.inline.value(this.opts.richText);
        this.inline = undefined;
        this.path.pop();
        return;
      }
      this.inlineDepth--;
      this.inline.close(name);
      return;
    }
    this.path.pop();
    if (this.filter) {
      if (this.path.length === this.filterAt) this.closeFilter();
      else this.filter.close(name, this.path.length - this.filterAt - 1);
    }
    switch (name) {
      case "v":
        this.endText();
        if (this.cell && this.textTarget === "v") this.cell.v = this.buf;
        this.textTarget = undefined;
        return;
      case "f":
        this.endText();
        if (this.cell && this.textTarget === "f") this.cell.f = decodeXstring(this.buf);
        this.textTarget = undefined;
        return;
      case "c":
        if (this.cell) this.finishCell();
        return;
      case "sheetView":
        return;
      case "oddHeader":
      case "oddFooter":
      case "evenHeader":
      case "evenFooter":
      case "firstHeader":
      case "firstFooter":
        if (this.textTarget === "hf" && this.headerKey) this.setHeaderFooter(this.headerKey, this.buf);
        this.textTarget = undefined;
        this.headerKey = undefined;
        return;
      default:
        return;
    }
  }

  text(s: string): void {
    if (this.inline) {
      this.inline.text(s);
      return;
    }
    if (!this.textTarget) return;
    if (this.textTarget === "hf") this.hfBudget?.add(s);
    const len = this.textLength;
    if (len) {
      len.add(s);
      if (len.committed > this.ctx.limits.maxCellTextLength) this.textTooLong();
    }
    this.buf += s;
  }

  /**
   * Counts the text of a cell's `<v>` or `<f>` against maxCellTextLength as it
   * arrives (JSE-58), decoded as the cell's value will be: `_xHHHH_` escapes
   * count once in strings and formulas; other `<v>` text is kept as written.
   * Header and footer text is not cell text.
   */
  private textLength: XstringLength | undefined;
  private hfBudget: TextBudget | undefined;

  private endText(): void {
    const len = this.textLength;
    this.textLength = undefined;
    if (len && len.end() > this.ctx.limits.maxCellTextLength) this.textTooLong();
  }

  private textTooLong(): never {
    const ref = this.cell?.ref;
    throw cellTextTooLong(this.ctx.limits.maxCellTextLength, ref ? { ref } : {});
  }

  private startText(target: "v" | "f" | "hf"): void {
    this.textTarget = target;
    this.buf = "";
    const t = this.cell?.t;
    this.textLength = target === "hf" ? undefined : new XstringLength(target === "f" || t === "str" || t === "inlineStr");
    // Header and footer text is kept as written; it is bounded by the same limit (JSE-58 review).
    this.hfBudget = target === "hf" ? new TextBudget(this.ctx.limits.maxCellTextLength, "Header or footer text") : undefined;
  }

  // -------------------------------------------------------------- autofilter

  /** Starts reading the criteria of the worksheet's `<autoFilter>` (already in `path`) over `ref`. */
  private openFilter(ref: string): void {
    if (this.opts.autoFilterCriteria === false) return;
    const ends = ref.split(":");
    if (ends.length > 2) return;
    const p = parseRef(ends[0]!);
    const q = ends.length === 2 ? parseRef(ends[1]!) : p;
    // A range the criteria cannot be placed in (not A1, or past the sheet's last row or column): none are read.
    if (!p || !q || Math.max(p[0], q[0]) >= MAX_ROWS || Math.max(p[1], q[1]) >= MAX_COLS) return;
    const range = { r0: Math.min(p[0], q[0]), c0: Math.min(p[1], q[1]), r1: Math.max(p[0], q[0]), c1: Math.max(p[1], q[1]) };
    this.filter = new AutoFilterReader(this.ctx, range, parseRef, this.keep);
    this.filterAt = this.path.length - 1;
  }

  private closeFilter(): void {
    const state = this.filter!.result();
    this.filter = undefined;
    if (state) this.sheet.autoFilterState = state;
  }

  // ------------------------------------------------------------------- rows

  private openRow(a: XmlAttrs): void {
    const r = int(a.get("r"));
    if (r !== undefined && r >= 1) {
      if (r > MAX_ROWS) {
        this.curRow = MAX_ROWS; // out of bounds: every cell in it is skipped
        this.ctx.warn("CELL_OUT_OF_BOUNDS", `Row ${r} is beyond the format limit (${MAX_ROWS}); its cells were skipped.`, { part: this.part, sheet: this.sheet.name });
      } else this.curRow = r - 1;
    } else this.curRow++;
    this.nextCol = 0;
    if (this.curRow >= MAX_ROWS) return;
    if (this.curRow >= this.opts.maxRows) {
      this.truncate();
      return;
    }
    const p: RowProps = {};
    const ht = num(a.get("ht"));
    if (ht !== undefined && bool(a.get("customHeight"), false)) p.height = ht;
    if (bool(a.get("hidden"), false)) p.hidden = true;
    const ol = int(a.get("outlineLevel"));
    if (ol !== undefined && ol > 0) p.outlineLevel = ol;
    if (bool(a.get("collapsed"), false)) p.collapsed = true;
    const s = int(a.get("s"));
    if (s !== undefined && bool(a.get("customFormat"), false)) {
      const st = this.styles.style(s);
      if (st) p.style = st;
    }
    if (Object.keys(p).length) {
      // JSE-52: one row-property object per row that has properties (with or without cells),
      // counted once even when the row appears again; maxItems, not maxCells.
      if (!this.keep) {
        const seen = (this.rowPropSeen ??= new Uint8Array(MAX_ROWS >> 3));
        const bit = 1 << (this.curRow & 7);
        if (!(seen[this.curRow >> 3]! & bit)) this.ctx.charge(1);
        seen[this.curRow >> 3]! |= bit;
        return;
      }
      if (this.rowProps[this.curRow] === undefined) this.ctx.charge(1);
      this.rowProps[this.curRow] = p;
    }
  }

  private openCol(a: XmlAttrs): void {
    const min = int(a.get("min"));
    const max = int(a.get("max"));
    if (min === undefined || max === undefined || min < 1 || max < min) return;
    const p: ColumnProps = {};
    const w = num(a.get("width"));
    if (w !== undefined && (bool(a.get("customWidth"), false) || a.get("customWidth") === undefined)) p.width = fileWidthToChars(w);
    if (bool(a.get("hidden"), false)) p.hidden = true;
    const ol = int(a.get("outlineLevel"));
    if (ol !== undefined && ol > 0) p.outlineLevel = ol;
    if (bool(a.get("collapsed"), false)) p.collapsed = true;
    const s = int(a.get("style"));
    if (s !== undefined) {
      const st = this.styles.style(s);
      if (st) p.style = st;
    }
    if (!Object.keys(p).length) return;
    const end = Math.min(max, MAX_COLS);
    if (min - 1 >= end) return;
    this.colRanges.push({ first: min - 1, end, p });
    if (this.colRanges.length >= COL_BATCH) this.flushCols();
  }

  /**
   * Applies the pending `<col>` ranges: where they overlap, the later element
   * wins, as when each range was written out in document order. Writing every
   * column of every range cost up to 16,384 steps per element, so a tiny
   * compressed part of repeated `<col min="1" max="16384">` took minutes
   * (JSE-52). The batch is applied from last to first instead, and a column
   * already taken by a later range is jumped over (`next`, with path halving),
   * so a batch costs about its size plus the columns it covers. Batches are
   * applied in order, so a later batch still wins over an earlier one.
   */
  private flushCols(): void {
    const ranges = this.colRanges;
    if (!ranges.length) return;
    this.colRanges = [];
    let lo = MAX_COLS;
    let top = 0;
    for (const r of ranges) {
      if (r.end > top) top = r.end;
      if (r.first < lo) lo = r.first;
    }
    this.colWork += ranges.length;
    if (lo < this.colLo) this.colLo = lo;
    if (top > this.colHi) this.colHi = top;
    const owner = this.colOwner;
    // next[c - lo] leads to the first column >= c that no later range of this batch has taken.
    // It spans only the batch's columns, so a lone <col min="16384"> costs a few steps.
    const next = new Int32Array(top - lo + 1);
    for (let i = 0; i < next.length; i++) next[i] = i;
    this.colWork += next.length;
    const find = (col: number): number => {
      let x = col - lo;
      while (next[x] !== x) {
        next[x] = next[next[x]!]!;
        x = next[x]!;
        this.colWork++;
      }
      return x + lo;
    };
    for (let i = ranges.length - 1; i >= 0; i--) {
      const { first, end, p } = ranges[i]!;
      this.colWork++;
      for (let c = find(first); c < end; c = find(c + 1)) {
        if (owner[c] === undefined) this.colCount++;
        owner[c] = p;
        next[c - lo] = c + 1 - lo;
        this.colWork++;
      }
    }
  }

  // ------------------------------------------------------------------ cells

  private openCell(a: XmlAttrs, empty: boolean): void {
    let row = this.curRow;
    let col = this.nextCol;
    const r = a.get("r");
    if (r !== undefined) {
      const pos = parseRef(r);
      if (!pos) {
        this.ctx.warn("INVALID_CELL_REF", `Cell reference "${excerpt(r)}" is not valid; the cell was skipped.`, { part: this.part, sheet: this.sheet.name });
        this.skipCell(empty);
        return;
      }
      [row, col] = pos; // the cell reference wins over the enclosing row element
    }
    if (row < 0) row = 0;
    this.nextCol = col + 1;
    if (row >= this.opts.maxRows && row < MAX_ROWS) {
      this.truncate(); // jumps to </sheetData> when it can
      if (!this.control) this.skipCell(empty);
      return;
    }
    if (row >= MAX_ROWS || col >= MAX_COLS) {
      this.ctx.warn("CELL_OUT_OF_BOUNDS", `Cell ${excerpt(r ?? `${colLetters(col + 1)}${row + 1}`)} is beyond the format limits; it was skipped.`, {
        part: this.part,
        sheet: this.sheet.name,
      });
      this.skipCell(empty);
      return;
    }
    this.cell = {
      row,
      col,
      ref: `${colLetters(col + 1)}${row + 1}`,
      t: a.get("t") ?? "n",
      s: int(a.get("s")) ?? 0,
      v: undefined,
      f: undefined,
      fType: undefined,
      fRef: undefined,
      fSi: undefined,
      inline: undefined,
    };
    if (empty) this.finishCell();
  }

  /** maxRows reached: the rest of sheetData is tokenized but no cells are built; later elements (merges, views, …) are still read. */
  private truncate(): void {
    if (this.truncated) return;
    this.truncated = true;
    this.ctx.warn("ROWS_TRUNCATED", `Sheet "${excerpt(this.sheet.name)}" has rows beyond maxRows (${this.opts.maxRows}); they were not read.`, { part: this.part, sheet: this.sheet.name });
    // Jump to </sheetData> without tokenizing the remaining rows; the
    // elements after it (merges, hyperlinks, views, print setup) still parse.
    const depth = this.path.lastIndexOf("sheetData") + 1;
    if (this.control && depth > 0) {
      this.cell = undefined;
      this.inline = undefined;
      this.textTarget = undefined;
      this.path.length = depth;
      this.control.skipToEndOf(depth);
    }
  }

  private skipCell(empty: boolean): void {
    this.cell = undefined;
    if (!empty) {
      // Swallow the cell's children: a dummy cell collects them and is dropped.
      this.cell = { row: -1, col: -1, ref: "", t: "n", s: 0, v: undefined, f: undefined, fType: undefined, fRef: undefined, fSi: undefined, inline: undefined };
    }
  }

  private finishCell(): void {
    const p = this.cell!;
    this.cell = undefined;
    if (p.row < 0) return; // skipped
    const cell = this.convert(p);
    if (!cell) return;
    if (p.col >= this.ctx.limits.maxColumns) this.tooWide(p.col, p.ref);
    this.ctx.countCell();
    this.cellCount++;
    if (!this.keep) {
      this.pendingIndex = -1;
      this.extend(p.row, p.col);
      return;
    }
    let row = this.rows[p.row];
    if (!row) row = this.rows[p.row] = [];
    if (row[p.col] !== undefined) {
      this.ctx.warn("DUPLICATE_CELL", `Cell ${p.ref} appears more than once; the last one was kept.`, { part: this.part, sheet: this.sheet.name, ref: p.ref });
    }
    row[p.col] = cell;
    if (this.pendingIndex >= 0) {
      const d = this.deferred!;
      d.cells.push(cell);
      d.indexes.push(this.pendingIndex);
      d.rows.push(row);
      d.cols.push(p.col);
      d.refs.push(p.ref);
      d.sheets.push(this.sheet.name);
      d.parts.push(this.part);
      if (this.pendingIndex > d.maxIndex) d.maxIndex = this.pendingIndex;
      this.pendingIndex = -1;
    }
    this.extend(p.row, p.col);
  }

  /** Widens the sheet's dimension to a kept cell. */
  private extend(row: number, col: number): void {
    if (row < this.minRow) this.minRow = row;
    if (row > this.maxRow) this.maxRow = row;
    if (col < this.minCol) this.minCol = col;
    if (col > this.maxCol) this.maxCol = col;
  }

  /** Without keepCells: whether a hyperlink on `ref` could fail maxColumns when the sheet is finished (attachHyperlink). */
  private mayBeTooWide(ref: string): boolean {
    const pos = parseRef(cleanRange(ref).split(":")[0]!);
    return pos !== undefined && pos[1] >= this.ctx.limits.maxColumns;
  }

  /**
   * A kept cell in a column past maxColumns (JSE-68). Counted on the cells the
   * sheet actually has, as each is kept, never on `<dimension>`.
   */
  private tooWide(col: number, ref: string): never {
    const max = this.ctx.limits.maxColumns;
    throw new LimitError("LIMIT_EXCEEDED", `Sheet "${excerpt(this.sheet.name)}" has a cell in column ${colLetters(col + 1)} (${col + 1}); maxColumns is ${max}.`, {
      details: { limit: "maxColumns", value: col + 1, max, part: this.part, ref },
    });
  }

  private convert(p: PendingCell): Cell | undefined {
    const style = this.styles.style(p.s);
    let value: CellValue | undefined;
    let type: Cell["type"] = "empty";
    let deferredIndex = -1;
    /** Set when the value came from a number or ISO-date `<v>`: the text for `cell.rawText`. */
    let raw: string | undefined;
    const v = p.v;
    switch (p.t) {
      case "s": {
        if (v === undefined) break;
        const idx = Number(v);
        if (this.deferred && Number.isInteger(idx) && idx >= 0) {
          // Filled in by DeferredStrings.resolve once the strings are decoded.
          value = "";
          type = "string";
          deferredIndex = idx;
          break;
        }
        const sst = this.sharedStrings;
        const count = this.sharedStringCount;
        // Without keepCells only the table's size is known: any string stands for the one at idx.
        const str = Number.isInteger(idx) && idx >= 0 ? (count === undefined ? sst[idx] : idx < count ? "" : undefined) : undefined;
        if (str === undefined) {
          // The file places a cell here: counted toward maxColumns as on the deferred path
          // (ReadOptions.maxRows), where it is kept before its string resolves (JSE-68 review).
          if (p.col >= this.ctx.limits.maxColumns) this.tooWide(p.col, p.ref);
          this.ctx.warn("INVALID_SHARED_STRING", `Cell ${p.ref} refers to shared string ${excerpt(v)}, which does not exist; the cell was left empty.`, {
            part: this.part,
            sheet: this.sheet.name,
            ref: p.ref,
          });
          break;
        }
        if (count === undefined) {
          // maxTotalTextLength (JSE-63): the first cell to take a shared string takes it free; each
          // later one is charged its length (rich text: its runs together), whether or not a later
          // duplicate of the cell replaces it, as on the deferred path (DeferredStrings.resolve).
          const seen = this.sharedStringsSeen;
          if (seen[idx] === 1) this.ctx.totalText.charge(textLength(str));
          else seen[idx] = 1;
        }
        value = str;
        type = typeof str === "string" ? "string" : "richText";
        break;
      }
      case "inlineStr":
        if (p.inline !== undefined) {
          value = p.inline;
          type = typeof p.inline === "string" ? "string" : "richText";
        } else if (v !== undefined) {
          value = decodeXstring(v);
          type = "string";
        }
        break;
      case "str":
        if (v !== undefined) {
          value = decodeXstring(v);
          type = "string";
        }
        break;
      case "b":
        if (v !== undefined) {
          value = v.trim() === "1" || v.trim().toLowerCase() === "true";
          type = "boolean";
        }
        break;
      case "e":
        if (v !== undefined) {
          const code = v.trim();
          if (ERROR_CODES.has(code)) {
            // Codes beyond ECMA-376's seven (#SPILL!, #CALC!, ...) are returned as written.
            value = { error: code as "#N/A" };
            type = "error";
          } else {
            value = code;
            type = "string";
          }
        }
        break;
      case "d":
        if (v !== undefined) {
          if (v.trim() !== "") raw = v;
          const d = parseIsoDate(v.trim().replace(/(\.\d{3})\d+/, "$1"), this.opts.dateZone);
          if (d) {
            value = d;
            type = "date";
          } else {
            value = v;
            type = "string";
          }
        }
        break;
      default: {
        // "n" and anything unknown: a number.
        if (v === undefined || v.trim() === "") break;
        raw = v;
        const n = Number(v);
        if (!Number.isFinite(n)) {
          value = v;
          type = "string";
          break;
        }
        value = n;
        type = "number";
        if (this.opts.dates === "date" && isDateFormat(this.styles.numFmt(p.s))) {
          const d = dateOf(n, this.opts.date1904, this.opts.dateZone);
          if (d) {
            value = d;
            type = "date";
          } else {
            this.ctx.warn("INVALID_DATE_SERIAL", `Cell ${p.ref} has a date format but ${n} is not a valid date serial; it was returned as a number.`, {
              part: this.part,
              sheet: this.sheet.name,
              ref: p.ref,
            });
          }
        }
      }
    }

    const formula = this.formula(p);
    if (value === undefined && formula === undefined && !style) return undefined;
    const cell: Cell = { type };
    if (value !== undefined) cell.value = value;
    if (raw !== undefined && this.opts.rawText) cell.rawText = raw;
    if (formula !== undefined) {
      cell.formula = formula.text;
      if (formula.arrayRef) cell.arrayRef = formula.arrayRef;
    }
    if (style) cell.style = style;
    if (deferredIndex >= 0) this.pendingIndex = deferredIndex;
    return cell;
  }

  /** Set by convert() for a deferred shared-string cell; consumed by finishCell(). */
  private pendingIndex = -1;

  private formula(p: PendingCell): { text: string; arrayRef?: string } | undefined {
    if (p.f === undefined || !this.opts.formulas) return undefined;
    if (p.fType === "shared" && p.fSi !== undefined) {
      if (!this.keep) return this.leanFormula(p);
      if (p.f !== "") {
        this.shared.set(p.fSi, { formula: p.f, row: p.row, col: p.col, ref: p.ref, compiled: undefined });
        return { text: p.f };
      }
      const master = this.shared.get(p.fSi);
      // importDataset ("master"): the cell carries the master's text, so no copy is built and the
      // result is the same as 2.3.0's for every master; only whether it resolves is decided.
      const masterText = this.opts.sharedFormulaText === "master";
      if (master && !masterText && master.formula.length > MAX_SHARED_FORMULA_LENGTH) {
        // Longer than Excel allows: not expanded into every cell that shares it (JSE-62).
        this.unresolved(p, `: its master formula in cell ${master.ref} has ${master.formula.length} characters, more than Excel's limit of ${MAX_SHARED_FORMULA_LENGTH}`);
        return undefined;
      }
      const dRow = master ? p.row - master.row : 0;
      const dCol = master ? p.col - master.col : 0;
      // In "master" mode only the bounds are scanned (no copy is ever built from them).
      const compiled = master && (dRow !== 0 || dCol !== 0) ? (master.compiled ??= compileFormula(master.formula, masterText)) : undefined;
      if (!master || (compiled && !canShift(compiled, dRow, dCol))) {
        this.unresolved(p, "");
        return undefined;
      }
      if (masterText) return { text: master.formula };
      // JSE-91: the master's own text was free; each further cell that takes text from it is charged
      // what it gets against maxTotalTextLength. Here a sharing cell at the master's own position,
      // which gets the master's string itself.
      if (!compiled) {
        this.ctx.totalText.charge(master.formula.length);
        return { text: master.formula };
      }
      // Each shifted copy is cell text: one longer than maxCellTextLength is not built, and the
      // cell keeps its cached value, as for an over-long master (the read goes on, as in 2.3.0).
      const max = this.ctx.limits.maxCellTextLength;
      const text = shiftCompiled(compiled, dRow, dCol, max);
      if (typeof text === "number") {
        this.unresolved(p, `: shifted, it would have ${text} characters, more than maxCellTextLength (${max})`);
        return undefined;
      }
      // The cell's text (JSE-91): a new string per cell when a reference moved, the master's own
      // string when it has no relative reference (one string in the workbook, but one copy per cell
      // in a worker message or a JSON export). Charged its length either way, so the formula text
      // of one read stays within the budget plus this one cell's text.
      this.ctx.totalText.charge(text.length);
      return { text };
    }
    if (p.fType === "dataTable") return undefined; // what-if data tables: the cached values are the content
    if (p.f === "") return undefined;
    if (p.fType === "array" && p.fRef) return { text: p.f, arrayRef: cleanRange(p.fRef) };
    return { text: p.f };
  }

  /**
   * keepCells false (JSE-71): a shared formula decided as formula() decides
   * it, in the same order, from a LeanMaster instead of the master's text.
   * Only whether the cell has a formula matters here, so a resolved one
   * returns an empty text.
   */
  private leanFormula(p: PendingCell): { text: string } | undefined {
    const si = p.fSi!;
    if (p.f !== "") {
      this.setLean(si, p);
      return { text: "" };
    }
    const m = this.lean.get(si);
    if (m && m.length > MAX_SHARED_FORMULA_LENGTH) {
      this.unresolved(p, `: its master formula in cell ${colLetters(m.col + 1)}${m.row + 1} has ${m.length} characters, more than Excel's limit of ${MAX_SHARED_FORMULA_LENGTH}`);
      return undefined;
    }
    if (!m) {
      this.unresolved(p, "");
      return undefined;
    }
    const dRow = p.row - m.row;
    const dCol = p.col - m.col;
    if (dRow === 0 && dCol === 0) return { text: "" };
    if (m.text !== undefined) this.shape(m, p);
    if (!canShift(m, dRow, dCol)) {
      this.unresolved(p, "");
      return undefined;
    }
    const max = this.ctx.limits.maxCellTextLength;
    if (m.parts ? shiftedLength(m.fixed, m.parts, dRow, dCol) <= max : m.fits) return { text: "" };
    this.unresolved(p, `: shifted, it would have more than maxCellTextLength (${max}) characters`);
    return undefined;
  }

  /**
   * Keeps a master as a LeanMaster. Its text is kept only until a copy needs
   * it (as read compiles a master only then), and only while the text pending
   * on this sheet is at most PENDING_TEXT characters; past that, the oldest
   * pending masters are shaped and their text dropped. Shaping (formula.ts
   * formulaShape) keeps numbers only: the bounds, and whether copies fit
   * maxCellTextLength from the range of lengths a copy can have, or, when the
   * limit falls inside that range, records of the relative parts (partsOf).
   * Every live master (one per si: a redefinition replaces it, its pending
   * text and its records) and every record counts against maxItems (budget()).
   */
  private setLean(si: string, p: PendingCell): void {
    const f = p.f!;
    const old = this.lean.get(si);
    if (old) this.release(old);
    const m = new LeanMaster(p.row, p.col, f.length);
    this.lean.set(si, m);
    if (f.length <= MAX_SHARED_FORMULA_LENGTH) {
      // Long text as UTF-8 bytes (a byte per ASCII character; a parsed string may keep a whole decoded chunk alive);
      // a short one as a string, which V8 copies and which costs less than an array.
      m.text = f.length > 12 ? UTF8.encode(f) : (" " + f).slice(1);
      this.pendingText += m.text.length;
      this.pending.push(m);
      this.pendingLive++;
      while (this.pendingText > PENDING_TEXT) {
        const next = this.pending[this.pendingHead++]!;
        if (next.text !== undefined) this.shape(next, p);
      }
      this.compactPending();
    }
    this.budget(p);
  }

  /** A master's numbers from its text, which is then dropped (setLean). */
  private shape(m: LeanMaster, p: PendingCell): void {
    const bytes = m.text!;
    m.text = undefined;
    this.pendingText -= bytes.length;
    this.pendingLive--;
    const f = typeof bytes === "string" ? bytes : UTF8_TEXT.decode(bytes);
    const limit = this.ctx.limits.maxCellTextLength;
    // A copy is at most 7 times as long as its master (a 1-digit relative row becomes 7 digits): below that, no parts are needed.
    const shape = formulaShape(f, 7 * f.length > limit);
    if (shape.min <= limit && shape.max > limit) {
      m.parts = partsOf(shape.keys);
      this.leanRecords += m.parts.length / 3;
    }
    m.rowMin = shape.rowMin;
    m.rowMax = shape.rowMax;
    m.colMin = shape.colMin;
    m.colMax = shape.colMax;
    m.fixed = shape.fixed;
    m.fits = shape.max <= limit;
    if (m.parts) this.budget(p);
  }

  /** A replaced master: its pending text and its records no longer count. */
  private release(m: LeanMaster): void {
    if (m.text !== undefined) {
      this.pendingText -= m.text.length;
      this.pendingLive--;
      m.text = undefined;
    }
    if (m.parts) this.leanRecords -= m.parts.length / 3;
    m.parts = undefined;
  }

  /**
   * Drops the masters that no longer wait (shaped, or replaced by a
   * redefinition) from `pending` once they outnumber the waiting ones, so a
   * replaced master is unreachable and nothing is kept per redefinition.
   * Amortised constant time per master.
   */
  private compactPending(): void {
    const queued = this.pending.length - this.pendingHead;
    if (queued <= 2 * this.pendingLive + 64) return;
    const live: LeanMaster[] = [];
    for (let i = this.pendingHead; i < this.pending.length; i++) if (this.pending[i]!.text !== undefined) live.push(this.pending[i]!);
    this.pending = live;
    this.pendingHead = 0;
  }

  /**
   * inspect's own budget, a documented exception to "the same error as
   * read" (docs/api.md §5.2.1): live masters and reference records, with the
   * items the read built besides cells, may not pass maxItems.
   */
  private budget(p: PendingCell): void {
    const most = this.ctx.limits.maxItems;
    if (this.ctx.items + this.lean.size + this.leanRecords <= most) return;
    throw new LimitError("LIMIT_EXCEEDED", `Sheet "${excerpt(this.sheet.name)}": its shared formulas need more than maxItems (${most}) masters and reference records, with the items the read built besides cells, to be checked without their text.`, {
      details: { limit: "maxItems", value: most + 1, max: most, part: this.part, ref: p.ref, sharedFormulaMasters: this.lean.size, sharedFormulaReferences: this.leanRecords },
    });
  }

  private unresolved(p: PendingCell, why: string): void {
    this.ctx.warn("SHARED_FORMULA_UNRESOLVED", `The shared formula of cell ${p.ref} could not be resolved${why}; only its cached value was read.`, {
      part: this.part,
      sheet: this.sheet.name,
      ref: p.ref,
    });
  }

  /** Set before parsing; the shared strings table. */
  sharedStrings: ReadonlyArray<string | RichText> = [];
  /** One flag per shared string, set once a cell has taken it; shared by the sheets of a read (maxTotalTextLength). */
  sharedStringsSeen: Uint8Array = new Uint8Array(0);
  /**
   * The relationships a hyperlink has taken already, shared by the sheets of a read
   * (maxTotalTextLength): relationship parts are cached, so sheet entries that name one
   * part share its Relationship objects and their targets.
   */
  linkedRelationships: Set<Relationship> = new Set();
  /** Set instead of `sharedStrings` when they were counted, not kept (inspect, JSE-71). */
  sharedStringCount: number | undefined;
  /** When set, shared-string cells are collected here and filled in later (ReadOptions.maxRows). */
  deferred: DeferredStrings | undefined;

  // ------------------------------------------------------------- view/print

  private openView(a: XmlAttrs): void {
    this.viewCount++;
    if (this.viewCount !== 1) return;
    const v: SheetView = {};
    if (bool(a.get("rightToLeft"), false)) v.rightToLeft = true;
    if (a.get("showGridLines") !== undefined && !bool(a.get("showGridLines"))) v.showGridLines = false;
    if (a.get("showRowColHeaders") !== undefined && !bool(a.get("showRowColHeaders"))) v.showRowColHeaders = false;
    const zoom = int(a.get("zoomScale"));
    if (zoom !== undefined && zoom !== 100 && zoom >= 10 && zoom <= 400) v.zoom = zoom;
    this.view = v;
  }

  private openPane(a: XmlAttrs): void {
    const state = a.get("state") ?? "split";
    this.activePane = a.get("activePane");
    if (state === "frozen" || state === "frozenSplit") {
      const freeze: { rows?: number; cols?: number } = {};
      const ys = int(a.get("ySplit"));
      const xs = int(a.get("xSplit"));
      if (ys !== undefined && ys > 0) freeze.rows = ys;
      if (xs !== undefined && xs > 0) freeze.cols = xs;
      if (Object.keys(freeze).length && this.view) this.view.freeze = freeze;
    } else {
      this.ctx.warn("SPLIT_PANE_IGNORED", "The sheet has a split (not frozen) pane, which the model does not represent; it was ignored.", {
        part: this.part,
        sheet: this.sheet.name,
      });
    }
  }

  private printSetup(): PrintSetup {
    return (this.print ??= {});
  }

  private openPrintOptions(a: XmlAttrs): void {
    const p = this.printSetup();
    if (bool(a.get("gridLines"), false)) p.gridLines = true;
    if (bool(a.get("headings"), false)) p.headings = true;
    const h = bool(a.get("horizontalCentered"), false);
    const v = bool(a.get("verticalCentered"), false);
    if (h || v) {
      p.center = {};
      if (h) p.center.horizontal = true;
      if (v) p.center.vertical = true;
    }
    if (!Object.keys(p).length) this.print = undefined;
  }

  private openMargins(a: XmlAttrs): void {
    const m: NonNullable<PrintSetup["margins"]> = {};
    for (const k of ["left", "right", "top", "bottom", "header", "footer"] as const) {
      const n = num(a.get(k));
      if (n !== undefined) m[k] = n;
    }
    if (Object.keys(m).length) this.printSetup().margins = m;
  }

  private openPageSetup(a: XmlAttrs): void {
    const p = this.printSetup();
    const o = a.get("orientation");
    if (o === "portrait" || o === "landscape") p.orientation = o;
    const paper = int(a.get("paperSize"));
    if (paper !== undefined) p.paperSize = paper;
    const scale = int(a.get("scale"));
    if (scale !== undefined && scale !== 100) p.scale = scale;
    const fw = int(a.get("fitToWidth"));
    const fh = int(a.get("fitToHeight"));
    this.fitTo = { width: fw ?? 1, height: fh ?? 1 };
  }

  private setHeaderFooter(key: string, text: string): void {
    const p = this.printSetup();
    const kind = key.endsWith("Header") ? "header" : "footer";
    const which = key.startsWith("odd") ? "odd" : key.startsWith("even") ? "even" : "first";
    (p[kind] ??= {})[which] = text;
  }

  // ------------------------------------------------------------------ result

  /** Applies hyperlinks, merges and layout once the part is parsed. */
  finish(rels: Relationship[]): Sheet<Cell> {
    const sheet = this.sheet;
    this.flushCols();
    const owner = this.colOwner;
    if (this.colCount) {
      // One column object per defined column, counted before it is built (JSE-52).
      this.ctx.charge(this.colCount);
      for (let c = this.colLo; c < this.colHi; c++) {
        this.colWork++;
        const p = owner[c];
        if (p) this.colProps[c] = { ...p };
      }
    }
    if (this.rowProps.length) sheet.rowProps = this.rowProps;
    if (this.colProps.length) sheet.colProps = this.colProps;
    if (this.merges.length) sheet.merges = this.merges;
    if (this.view) {
      const sel = this.selections.find((s) => s.pane === this.activePane) ?? this.selections[0];
      if (sel?.activeCell && sel.activeCell !== "A1") this.view.activeCell = sel.activeCell;
      if (sel?.sqref && sel.sqref !== "A1" && sel.sqref !== sel.activeCell) this.view.selection = sel.sqref.split(" ")[0]!;
      if (Object.keys(this.view).length) sheet.view = this.view;
    }
    if (this.fitToPage && this.fitTo) this.printSetup().fitTo = this.fitTo;
    if (this.print && Object.keys(this.print).length) sheet.print = this.print;
    if (this.hyperlinks.length) {
      // By id, built once: the first relationship of an id wins, as a linear search found it (JSE-52).
      const byId = new Map<string, Relationship>();
      for (let i = 0; i < rels.length; i++) {
        if ((i & ABORT_EVERY) === ABORT_EVERY) this.ctx.checkAbort();
        const r = rels[i]!;
        if (!byId.has(r.id)) byId.set(r.id, r);
      }
      const linked = this.linkedRelationships;
      for (let i = 0; i < this.hyperlinks.length; i++) {
        if ((i & ABORT_EVERY) === ABORT_EVERY) this.ctx.checkAbort();
        this.attachHyperlink(this.hyperlinks[i]!, byId, linked);
      }
    }
    if (this.maxRow >= 0) {
      const tl = `${colLetters(this.minCol + 1)}${this.minRow + 1}`;
      const br = `${colLetters(this.maxCol + 1)}${this.maxRow + 1}`;
      sheet.dimension = tl === br ? tl : `${tl}:${br}`;
    }
    return sheet;
  }

  /** `linked`: the relationships a link of this read has taken already (maxTotalTextLength). */
  private attachHyperlink(h: RawHyperlink, rels: ReadonlyMap<string, Relationship>, linked: Set<Relationship>): void {
    const first = h.ref.split(":")[0]!;
    const pos = parseRef(first);
    if (!pos) return;
    if (h.ref.includes(":") && h.ref.split(":")[1] !== first) {
      this.ctx.warn("HYPERLINK_RANGE_REDUCED", `The hyperlink on ${excerpt(h.ref)} was attached to its top-left cell ${excerpt(first)}.`, {
        part: this.part,
        sheet: this.sheet.name,
        ref: h.ref,
      });
    }
    let link: Hyperlink | undefined;
    let rel: Relationship | undefined;
    if (h.relId) {
      rel = rels.get(h.relId);
      if (rel) {
        const target = h.location ? `${rel.target}#${h.location}` : rel.target;
        link = h.tooltip !== undefined ? { target, tooltip: h.tooltip } : { target };
      }
    } else if (h.location !== undefined) {
      link = h.tooltip !== undefined ? { location: h.location, tooltip: h.tooltip } : { location: h.location };
    }
    if (!link) return;
    const [r, c] = pos;
    if (r >= MAX_ROWS || c >= MAX_COLS) return;
    if (c >= this.ctx.limits.maxColumns) this.tooWide(c, `${colLetters(c + 1)}${r + 1}`);
    if (!this.keep) return;
    if (rel) {
      // maxTotalTextLength (JSE-63): the first link through a relationship takes its target free;
      // each later one is charged the target's length (a location after "#" is the link's own text).
      if (linked.has(rel)) this.ctx.totalText.charge(rel.target.length);
      else linked.add(rel);
    }
    let row = this.rows[r];
    if (!row) row = this.rows[r] = [];
    const cell = row[c] ?? (row[c] = { type: "empty" });
    cell.hyperlink = link;
  }
}
