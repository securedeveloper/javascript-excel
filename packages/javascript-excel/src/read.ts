/**
 * javascript-excel/read: the xlsx reader (docs/api.md §5.2, §8).
 *
 * Parts are found through relationships, never by fixed path; each part is
 * inflated and streamed through the XML tokenizer; zip limits are counted on
 * the inflated bytes. ISO/IEC 29500 Strict files read like transitional ones,
 * because the tokenizer ignores namespace prefixes and relationship types
 * are matched by their last path segment, which both variants share.
 * .xlsm, .xltx and .xltm read like .xlsx; macros are never read or run.
 *
 * @module javascript-excel/read
 */

import type { BinaryInput } from "./binary";
import { toBytes } from "./internal/input";
import { DEFAULT_LIMITS } from "./internal/read/limits";
import { inspectImpl } from "./internal/read/inspect";
import { detectFormatImpl, readImpl, readSheetNamesImpl } from "./internal/read/reader";
import type { Cell, Workbook } from "./model";
import type { AbortSignalLike } from "./signal";
import type { Progress } from "./write";
import type { ExcelPartKind, ExcelWarning } from "./warnings";

export type { BinaryInput, BlobLike, BlobType } from "./binary";
export type { AbortSignalLike } from "./signal";
export type { Progress } from "./write";
export type { DroppedWarnings, ExcelPartKind, ExcelWarning, ExcelWarningCode } from "./warnings";
export { isDataLossWarning } from "./warnings";
export type {
  Alignment,
  AutoFilterColumn,
  AutoFilterState,
  Border,
  BorderSide,
  BorderStyle,
  Cell,
  CellErrorValue,
  CellInput,
  CellType,
  CellValue,
  Color,
  ColumnProps,
  ColumnWidth,
  DefinedName,
  DocProperties,
  ErrorCode,
  Fill,
  Font,
  GradientFill,
  Hyperlink,
  NumFmt,
  PatternFill,
  PatternType,
  PrintSetup,
  RichText,
  RichTextRun,
  RowProps,
  Sheet,
  SheetView,
  Style,
  Theme,
  Workbook,
} from "./model";

/** Result of `read`. */
export interface ReadResult {
  workbook: Workbook<Cell>;
  warnings: ExcelWarning[];
}

/** Options for `read`. */
export interface ReadOptions {
  /** Only parse these sheets (by name or index); the others are listed with empty rows. Default: all. */
  sheets?: Array<string | number> | undefined;
  /** Parse styles (default true). false is faster: no `cell.style`, but date detection still uses the number format. */
  styles?: boolean | undefined;
  /** Return formula text (default true). false: cached values only. */
  formulas?: boolean | undefined;
  /** `'date'` (default): date-formatted numbers become `Date`. `'serial'`: leave them as numbers. */
  dates?: "date" | "serial" | undefined;
  /** Default `'local'`. */
  dateZone?: "local" | "utc" | undefined;
  /** Rich text as runs (default) or flattened to a plain string. */
  richText?: "runs" | "plain" | undefined;
  /**
   * Also return the text stored in the file for number and ISO-date cells, as
   * `cell.rawText`, exactly as written in `<v>` (entities decoded and line ends
   * normalised as for any XML text, nothing trimmed): `50.30`, `1E-7`, `1234567890123456789`,
   * `2024-01-15`. `value` and `type` are unchanged, so a cell still says
   * whether it was a number or a date. Set on `t="n"` (the default) and
   * `t="d"` cells that have a value, including formula cells (the cached
   * `<v>`) and date-formatted serials (the serial as stored, with `dates`
   * `'date'` or `'serial'`). Strings, booleans, errors and cells with an
   * empty or blank `<v>` never get it. Default false: no `rawText` key at all.
   */
  rawText?: boolean | undefined;
  /**
   * Read only the first `maxRows` rows of each parsed sheet (zero-based rows
   * 0..maxRows-1). Later rows are skipped without building cells, with one
   * `ROWS_TRUNCATED` warning per sheet; merges, views and the other sheet
   * features after the cell data are still read. Default: all rows.
   */
  maxRows?: number | undefined;
  limits?: Partial<ReadLimits> | undefined;
  /** Rejects with `signal.reason` when aborted. */
  signal?: AbortSignalLike | undefined;
  onProgress?: ((p: Progress) => void) | undefined;
  /** Called as warnings occur, in addition to `ReadResult.warnings`. */
  onWarning?: ((w: ExcelWarning) => void) | undefined;
}

/**
 * Limits for untrusted input. Exceeding one throws `LimitError` (`LIMIT_EXCEEDED`, `details.limit` names it).
 * New optional members may be added in minor releases, so do not write `Required<ReadLimits>` literals;
 * spread `DEFAULT_READ_LIMITS` instead.
 */
export interface ReadLimits {
  maxInputBytes: number;
  maxEntries: number;
  /** Decompressed bytes of one part. */
  maxEntryBytes: number;
  /** Decompressed bytes of all parts read. */
  maxTotalBytes: number;
  /** Decompressed / compressed, per entry, checked once an entry has produced more than 1 MiB. */
  maxRatio: number;
  maxXmlDepth: number;
  /**
   * Characters (UTF-16 code units, as `string.length` counts them) in one XML
   * tag with its attributes, comment, CDATA section or processing instruction.
   * Checked while the token is read, so it is never buffered past this. It does
   * not limit text between tags: cell values, shared and inline strings and
   * formulas are text, and `maxCellTextLength` limits those. On a `LimitError`,
   * `details.value` is `max + 1` ("more than max"): the token's full length is
   * not read. Default 16 Mi (`DEFAULT_READ_LIMITS`).
   *
   * Optional only so that a complete `ReadLimits` object written for 2.0
   * still compiles; when it is left out the default applies.
   */
  maxXmlTokenLength?: number;
  /**
   * Sheet entries (`<sheet>` elements, worksheets or not) that `xl/workbook.xml`
   * may declare. Checked while that part is parsed, before any sheet is read;
   * `readSheetNames` applies it too. Default 10,000 (`DEFAULT_READ_LIMITS`).
   * It bounds the sheet list and the bookkeeping per entry. It does not bound
   * memory on its own: several entries can name the same part, which is then
   * read once per entry; memory is bounded by `maxCells`, `maxItems` and
   * `maxTotalBytes`, which count what every sheet builds and every read of a
   * part. On a `LimitError`, `details.value` is `max + 1` and
   * `details.part` names the workbook part.
   *
   * Optional only so that a complete `ReadLimits` object written for 2.0 or
   * 2.1 still compiles; when it is left out the default applies.
   */
  maxSheets?: number;
  /**
   * All sheets together. `importDataset` also counts against it, separately, the
   * empty fields its dataset pads short rows with (since 2.4).
   */
  maxCells: number;
  /**
   * Items other than cells that a read builds, all sheets together (added in
   * 2.2): one per column object of a `<col>` range, row-property object,
   * merge, hyperlink (with the empty cell it may create), selection, defined
   * name, kept style record (number format, cell format, indexed colour, and
   * with `styles` on: font, fill, gradient stop, border), custom document
   * property, and rich-text run after the first of a string. Each is counted
   * before it is built. `readSheetNames` counts defined names. Default
   * 10,000,000 (`DEFAULT_READ_LIMITS`). On a `LimitError`, `details.value` is
   * `max + 1`.
   *
   * Optional only so that a complete `ReadLimits` object written for 2.0 or
   * 2.1 still compiles; when it is left out the default applies.
   */
  maxItems?: number;
  maxSharedStrings: number;
  /**
   * Characters (UTF-16 code units) of one cell's text, as the cell will hold
   * it (entities and `_xHHHH_` escapes decoded, rich-text runs together): a
   * shared string, an inline string, the text of a `<v>` and of a formula
   * (added in 2.3). Counted while the text streams in, so a longer one is
   * refused before it is held whole. Default 1,048,576 (1 Mi,
   * `DEFAULT_READ_LIMITS`), 32 times Excel's own limit of 32,767 characters
   * per cell. On a `LimitError`, `details.value` is `max + 1` ("more than
   * max"), `details.part` names the part and, for a sheet cell, `details.ref`
   * the cell. The same limit bounds header and footer text, defined-name
   * formulas and document property values, counted as written;
   * `readSheetNames` applies it to defined names.
   *
   * Optional only so that a complete `ReadLimits` object written for 2.0 to
   * 2.2 still compiles; when it is left out the default applies.
   */
  maxCellTextLength?: number;
  /**
   * Columns a sheet may use: the highest column of any cell a read keeps, on
   * each sheet read (added in 2.4). Checked as each cell is kept, while the
   * sheet streams in, so a wider sheet is refused at its first cell past the
   * limit; `<dimension>` is not trusted. Cells beyond Excel's own width (XFD,
   * 16,384) are skipped with `CELL_OUT_OF_BOUNDS` as before. Default 16,384
   * (`DEFAULT_READ_LIMITS`), so no sheet Excel can write is refused; a server
   * or browser reading untrusted files should set it to the widest sheet it
   * accepts (for example 256). A wide header over short rows costs little to
   * read but a value per column in every row of a dataset (`importDataset`
   * also bounds that, against `maxCells`). On a `LimitError`, `details.value`
   * is the offending cell's column number (1-based), `details.part` names the
   * sheet part and `details.ref` the cell. `readSheetNames` reads no cells; it
   * accepts and checks the member like any other. For CSV the same name
   * limits the fields of one record (`CsvParseOptions.maxColumns`).
   *
   * Optional only so that a complete `ReadLimits` object written for 2.0 to
   * 2.3 still compiles; when it is left out the default applies.
   */
  maxColumns?: number;
  /**
   * Characters (UTF-16 code units) of text taken more than once, per call
   * (added in 2.7). A string's first use is free: distinct text in the file is
   * bounded by the byte limits. Each further use is charged its length, before
   * it is used: a shared string taken by a cell after the first cell that took
   * it (rich text: its runs together), a hyperlink target taken by a link after
   * the first link through the same relationship, in `importDataset` each
   * key built as a new string (a title joined from a header of several rows,
   * a deduplicated key such as `Title_2`; a title that is one cell's own text
   * is free, and rows share the key strings), and in the worker client
   * (`javascript-excel/worker`) the keys structured clone writes once per row
   * object of an `importDataset` result, (rows - 1) x their length past 256
   * characters, charged before posting against the same budget as the
   * worker-side call. Shared formula text counts as well (since 2.7.1): the
   * cell that defines a shared formula holds its text for free, and every other
   * cell that shares it is charged the length of the formula text `read` gives
   * it, a copy with shifted references or the same text again. Inline strings,
   * CSV fields and formulas written out in their own cell are not charged, and
   * nothing is charged for formula text that is not built (`formulas: false`,
   * `importDataset`, `inspect`).
   * A thousand cells that share one 1 Mi string are a few kilobytes of file
   * but a gigabyte in a dataset, a JSON export or a worker message. Default
   * 268,435,456 (256 Mi, `DEFAULT_READ_LIMITS`); `Infinity` turns it off. On a
   * `LimitError`, `details.value` is the total charged when it passed `max`.
   *
   * Optional only so that a complete `ReadLimits` object written for 2.0 to
   * 2.6 still compiles; when it is left out the default applies.
   */
  maxTotalTextLength?: number;
  /**
   * Warnings kept before the cap applies. Past it, informational warnings are dropped and
   * counted in one `WARNINGS_TRUNCATED` (added where the first one is dropped); data-loss
   * warnings (`isDataLossWarning`) are still kept, up to the first 100 of each code.
   */
  maxWarnings: number;
}

/** Default limits (docs/api.md §5.2; the measurements behind each value are listed there). */
export const DEFAULT_READ_LIMITS: Readonly<Required<ReadLimits>> = DEFAULT_LIMITS;

/** A sheet as listed by `readSheetNames`. */
export interface SheetInfo {
  name: string;
  index: number;
  state: "visible" | "hidden" | "veryHidden";
}

/**
 * What `detectFormat` recognises. `'cfb'` is a legacy `.xls` or an encrypted OOXML file.
 * `read` reads xlsx, xlsm, xltx and xltm; the others are rejected with UNSUPPORTED_FORMAT.
 */
export type DetectedFormat = "xlsx" | "xlsm" | "xltx" | "xltm" | "xlsb" | "ods" | "cfb" | "zip" | "unknown";

/** Detects the file format from the bytes. Never throws for unreadable input; returns `'unknown'` or `'zip'` instead. */
export async function detectFormat(input: BinaryInput): Promise<DetectedFormat> {
  return detectFormatImpl(await toBytes(input, "detectFormat"));
}

/** Lists the worksheets (name, index, visibility) without parsing any sheet. */
export async function readSheetNames(
  input: BinaryInput,
  options?: { limits?: Partial<ReadLimits> | undefined; signal?: AbortSignalLike | undefined },
): Promise<SheetInfo[]> {
  return readSheetNamesImpl(await toBytes(input, "readSheetNames"), options);
}

/** Reads an .xlsx, .xlsm, .xltx or .xltm file into the model. */
export async function read(input: BinaryInput, options?: ReadOptions): Promise<ReadResult> {
  const { workbook, warnings } = await readImpl(input, options);
  return { workbook, warnings };
}

/** Options for `inspect`: the limits and the signal, as for `read`. */
export interface InspectOptions {
  limits?: Partial<ReadLimits> | undefined;
  /** Rejects with `signal.reason` when aborted. */
  signal?: AbortSignalLike | undefined;
}

/** The formats `inspect` (like `read`) accepts. */
export type InspectFormat = "xlsx" | "xlsm" | "xltx" | "xltm";

/** A worksheet as `inspect` found it. */
export interface InspectedSheet {
  name: string;
  /** Position among the worksheets, as in `readSheetNames` and `read`'s `workbook.sheets`. */
  index: number;
  state: "visible" | "hidden" | "veryHidden";
  /** The sheet's part; left out when the part is missing (`read` gives an empty sheet). */
  part?: string;
  /** Cells as `maxCells` counts them: each `<c>` kept with a value, formula or style (a cell written twice counts twice; hyperlink-only cells are not counted). */
  cells: number;
  /** The used range of those cells, as `read` sets `sheet.dimension`; left out for a sheet without cells. */
  dimension?: string;
}

/** Result of `inspect`. */
export interface InspectResult {
  format: InspectFormat;
  /** The worksheets in book order (chart, dialog and macro sheets are part kinds, not worksheets). */
  sheets: InspectedSheet[];
  /** The kinds of the `warnings`, each once, in the order found. */
  partKinds: ExcelPartKind[];
  /** The `UNSUPPORTED_PART` warnings `read` gives for this file, the same objects (no other warnings, and not capped by `maxWarnings`). */
  warnings: ExcelWarning[];
  /** Parts in the package (zip entries that are not folders). */
  parts: number;
  /** Bytes inflated, counted as `maxTotalBytes` counts them (a part read twice counts twice). */
  inflatedBytes: number;
  /** Cells of all worksheets together, as `maxCells` counts them (the sum of `sheets[].cells`). */
  cells: number;
  /** Items in the shared strings table. */
  sharedStrings: number;
}

/**
 * Checks an .xlsx, .xlsm, .xltx or .xltm file part by part without building
 * its cells: every part `read` parses is parsed with the same checks and
 * limits (every sheet to its end), every other part is inflated and its
 * bytes searched for a DOCTYPE, and XML parts must be UTF-8 or UTF-16. Throws what `read` throws for any file
 * `read` refuses under the same limits (docs/api.md §5.2.1).
 */
export async function inspect(input: BinaryInput, options?: InspectOptions): Promise<InspectResult> {
  return inspectImpl(await toBytes(input, "inspect"), options);
}
