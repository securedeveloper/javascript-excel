/**
 * importDataset: a user's .xlsx or .csv file -> { columns, data }
 * (docs/api.md §5.6). Each step is a public function or an existing API.
 */

import type { BinaryInput } from "../../binary";
import { readCsv } from "../../csv";
import { toDatasetDetailed, type DetailedDataset } from "../../dataset";
import { FormatError, LimitError, ValidationError } from "../../errors";
import type { CellInput, Sheet } from "../../model";
import { detectFormat, readSheetNames, type ReadLimits, type SheetInfo } from "../../read";
import { readImpl } from "../read/reader";
import type { AbortSignalLike } from "../../signal";
import type { ExcelWarning } from "../../warnings";
import { DEFAULT_MAX_FIELD_BYTES } from "../csv/parse";
import { excerpt } from "../excerpt";
import { DEFAULT_LIMITS } from "../read/limits";
import { TextBudget } from "../text-budget";
import { checkBlobSize, toBytes } from "../input";
import { checkMaxWarnings } from "../warning-cap";
import { DEFAULT_MAX_SCAN, detectHeaderImpl, type ImportLocale } from "./header";
import { applyMappingDetailed, mapColumns, mappingPlan, type ColumnMapping, type ImportedColumn, type ImportSchema } from "./mapping";
import { checkTwoDigitYearPivot } from "./parse";
import { coerceInto, inferDetailed, throwIfAborted, type ColumnType, type ImportIssue, type ImportIssueCode, type InferredColumn } from "./types";

export interface ImportProgress {
  phase: "unzip" | "parse" | "dataset";
  ratio: number;
}

export interface ImportDatasetOptions {
  format?: "auto" | "xlsx" | "csv" | undefined;
  fileName?: string | undefined;
  mimeType?: string | undefined;
  sheet?: number | string | "first-visible" | undefined;
  header?: "auto" | number | { row?: number | undefined; rows: number; join?: string | undefined } | false | undefined;
  range?: string | undefined;
  types?: "infer" | "none" | Record<string, ColumnType> | undefined;
  locale?: ImportLocale | undefined;
  delimiter?: string | undefined;
  /** CSV: the delimiters `'auto'` chooses from, in order of preference (see `CsvParseOptions`). */
  delimiterCandidates?: readonly string[] | undefined;
  /** CSV without a BOM: any `TextDecoder` label, or `'auto'` (UTF-8, then Windows-1252; see `CsvReadOptions`). Default `'utf-8'`. */
  encoding?: string | "auto" | undefined;
  /** CSV: refuse text with control characters text files do not contain (`CSV_BINARY_INPUT`; see `CsvReadOptions`). Default false. */
  rejectBinary?: boolean | undefined;
  skipTotals?: "auto" | boolean | undefined;
  errorCells?: "null" | "keep" | undefined;
  dates?: "date" | "serial" | undefined;
  dateZone?: "local" | "utc" | undefined;
  schema?: ImportSchema | undefined;
  mapping?: ColumnMapping | undefined;
  maxRows?: number | undefined;
  preview?: number | undefined;
  /**
   * Issues kept in `issues` (added in 2.3). Past it, an issue is counted in `meta.droppedIssues`
   * instead, unless it is the first of its code, so every kind of issue that occurred is listed at
   * least once (and so is an `error` severity, if any). An integer of at least 1, or `Infinity` for no
   * cap; default 100,000.
   */
  maxIssues?: number | undefined;
  /**
   * Reader limits for xlsx. For a CSV file, `maxInputBytes` (when given) limits its bytes,
   * `maxWarnings` caps its warnings,
   * `maxCellTextLength` limits its fields (raising CSV's 1 MiB `maxFieldBytes` to match)
   * and `maxColumns` the fields of one record. For both formats, `maxCells` also bounds
   * the empty fields the dataset pads short rows with (since 2.4; docs/api.md §5.6), and
   * `maxTotalTextLength` bounds the text taken again: shared strings and hyperlink targets as
   * `read` charges them, plus each key built as a new string: a title joined from a multi-row header and a deduplicated key (`Title_2`, …) (since 2.7).
   */
  limits?: Partial<ReadLimits> | undefined;
  signal?: AbortSignalLike | undefined;
  onProgress?: ((p: ImportProgress) => void) | undefined;
  onWarning?: ((w: ExcelWarning) => void) | undefined;
}

export interface ImportMeta {
  format: "xlsx" | "xlsm" | "xltx" | "xltm" | "csv";
  fileName?: string | undefined;
  sheet?: { name: string; index: number } | undefined;
  sheets?: SheetInfo[] | undefined;
  header: { rows: number[]; detected: boolean; confidence?: "high" | "low" | undefined };
  range: string;
  delimiter?: string | undefined;
  encoding?: string | undefined;
  bom?: boolean | undefined;
  totalsRowSkipped: boolean;
  truncated: boolean;
  mapping?: ColumnMapping | undefined;
  unmappedColumns?: string[] | undefined;
  /** Set only when `maxIssues` dropped issues: how many, by code (added in 2.3). */
  droppedIssues?: DroppedIssues | undefined;
}

/** Issues `maxIssues` kept out of `ImportDatasetResult.issues`. */
export interface DroppedIssues {
  total: number;
  byCode: Partial<Record<ImportIssueCode, number>>;
  /**
   * Added in 2.7. Present only when at least one dropped issue had severity `error`: the spreadsheet row
   * numbers (`ImportIssue.row`, rows above 0) of every row that had at least one dropped `error` issue,
   * also when another error of the same row was kept. Ascending, without duplicates. A consumer that
   * leaves out rows with an error leaves out these rows too, besides those with a kept `error` issue.
   */
  errorRows?: number[] | undefined;
}

/** Default `maxIssues`. */
export const DEFAULT_MAX_ISSUES = 100_000;

/**
 * The issue list of one import, bounded (JSE-58). Every issue is kept until
 * `max` are; after that an issue is kept only if it is the first of its code,
 * and the others are counted. A code's severity never varies, so a list cut
 * short still has an `error` issue whenever one was dropped.
 */
class IssueCap {
  readonly issues: ImportIssue[] = [];
  dropped: DroppedIssues | undefined;
  private readonly codes = new Set<ImportIssueCode>();
  private readonly errorRows = new Set<number>();

  constructor(private readonly max: number) {}

  add(issue: ImportIssue): void {
    if (this.issues.length < this.max || !this.codes.has(issue.code)) {
      this.issues.push(issue);
      this.codes.add(issue.code);
      return;
    }
    const d = (this.dropped ??= { total: 0, byCode: {} });
    d.total++;
    d.byCode[issue.code] = (d.byCode[issue.code] ?? 0) + 1;
    if (issue.severity === "error" && issue.row > 0) this.errorRows.add(issue.row);
  }

  /** The dropped issues, with `errorRows` (sorted) when an error was dropped; undefined when nothing was dropped. */
  finish(): DroppedIssues | undefined {
    const d = this.dropped;
    if (d && this.errorRows.size > 0) d.errorRows = [...this.errorRows].sort((a, b) => a - b);
    return d;
  }
}

export interface ImportDatasetResult {
  columns: ImportedColumn[];
  data: Array<Record<string, unknown>>;
  rowNumbers: number[];
  issues: ImportIssue[];
  warnings: ExcelWarning[];
  meta: ImportMeta;
}

const CSV_NAME = /\.(csv|tsv|txt)$/i;
const CSV_MIME = new Set(["text/csv", "text/plain", "text/tab-separated-values"]);

function checkEnum(name: string, v: unknown, allowed: readonly string[]): void {
  if (v !== undefined && !allowed.includes(v as string)) throw new TypeError(`${name} must be one of ${allowed.map((a) => `'${a}'`).join(", ")}, got ${JSON.stringify(v)}`);
}

function checkCount(name: string, v: unknown, min: number): void {
  if (v !== undefined && (!Number.isInteger(v) || (v as number) < min)) throw new TypeError(`${name} must be an integer of at least ${min}, got ${String(v)}`);
}

function bomEncoding(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return undefined;
}

function isError(v: unknown): v is { error: string } {
  return typeof v === "object" && v !== null && !(v instanceof Date) && "error" in v;
}

/** Rows to read before stopping: the header area plus the rows asked for, plus one to see whether more exist. */
function readCap(options: ImportDatasetOptions): number | undefined {
  const rows = options.preview ?? options.maxRows;
  if (rows === undefined) return undefined;
  const h = options.header ?? "auto";
  const headerArea = h === false ? 0 : typeof h === "number" ? h + 1 : typeof h === "object" ? (h.row === undefined ? DEFAULT_MAX_SCAN : h.row) + h.rows : DEFAULT_MAX_SCAN;
  return headerArea + rows + 1;
}

/**
 * Takes each issue as it occurs, in the order 2.2 listed them, and keeps it
 * subject to the cap. With a mapping (`sources`, from source column key to
 * its key in the rows): `field` becomes the key in the rows, issues on
 * columns the mapping drops go, and a cell with a TYPE issue gets no REQUIRED
 * issue as well (its value didn't convert; it wasn't empty), also when the
 * cap dropped the TYPE issue. Before JSE-58 the whole list was built first
 * and then filtered; now nothing unbounded is built.
 */
function issueSink(cap: IssueCap, sources: Map<string, string> | undefined, rows: number): (issue: ImportIssue, index?: number) => void {
  // Per source column, the data rows whose value failed TYPE (only needed with a mapping).
  const typed = new Map<string, Uint8Array>();
  return (issue, index = -1) => {
    if (sources && issue.column !== undefined) {
      const field = sources.get(issue.column);
      if (field === undefined) return;
      if (index >= 0 && issue.code === "TYPE") {
        let marks = typed.get(issue.column);
        if (!marks) typed.set(issue.column, (marks = new Uint8Array(rows)));
        marks[index] = 1;
      }
      if (index >= 0 && issue.code === "REQUIRED" && typed.get(issue.column)?.[index] === 1) return;
      if (issue.field !== field) issue = { ...issue, field };
    }
    cap.add(issue);
  };
}

export function importDataset(input: string | BinaryInput, options: ImportDatasetOptions = {}): Promise<ImportDatasetResult> {
  return importDatasetImpl(input, options);
}

/**
 * importDataset with the call's maxTotalTextLength budget (JSE-63) given by the caller (the
 * worker client, which charges the copies of the result against it too); otherwise its own.
 * The read and the dataset charge the one budget.
 */
export async function importDatasetImpl(input: string | BinaryInput, options: ImportDatasetOptions = {}, given?: TextBudget): Promise<ImportDatasetResult> {
  const o = options;
  checkEnum("format", o.format, ["auto", "xlsx", "csv"]);
  checkEnum("types", typeof o.types === "string" ? o.types : undefined, ["infer", "none"]);
  checkEnum("errorCells", o.errorCells, ["null", "keep"]);
  checkEnum("dates", o.dates, ["date", "serial"]);
  checkEnum("dateZone", o.dateZone, ["local", "utc"]);
  checkEnum("locale.dateOrder", o.locale?.dateOrder, ["auto", "YMD", "DMY", "MDY"]);
  checkTwoDigitYearPivot("locale.twoDigitYearPivot", o.locale?.twoDigitYearPivot);
  checkCount("maxRows", o.maxRows, 0);
  // Checked here so both formats name the option the caller passed (readCsv's own message says maxWarnings).
  if (o.limits?.maxWarnings !== undefined) checkMaxWarnings("limits.maxWarnings", o.limits.maxWarnings);
  checkCount("preview", o.preview, 0);
  if (o.maxIssues !== Number.POSITIVE_INFINITY) checkCount("maxIssues", o.maxIssues, 1);
  const maxText = o.limits?.maxCellTextLength;
  if (maxText !== undefined && (typeof maxText !== "number" || !(maxText > 0))) throw new TypeError("limits.maxCellTextLength must be a positive number");
  // JSE-73: maxInputBytes, when given, also limits CSV bytes; validated here for both formats, as read does.
  const maxInputBytes = o.limits?.maxInputBytes;
  if (maxInputBytes !== undefined && (typeof maxInputBytes !== "number" || !(maxInputBytes > 0))) throw new TypeError("limits.maxInputBytes must be a positive number");
  // JSE-68: maxColumns also limits CSV records (read checks it for xlsx).
  const maxColumns = o.limits?.maxColumns;
  if (maxColumns !== undefined && (typeof maxColumns !== "number" || !(maxColumns > 0))) throw new TypeError("limits.maxColumns must be a positive number");
  // JSE-63: one budget for the read and the dataset keys, for both formats.
  const maxTotalText = o.limits?.maxTotalTextLength;
  if (maxTotalText !== undefined && (typeof maxTotalText !== "number" || !(maxTotalText > 0))) throw new TypeError("limits.maxTotalTextLength must be a positive number");
  const text = given ?? new TextBudget(maxTotalText ?? DEFAULT_LIMITS.maxTotalTextLength);
  if (typeof o.header === "object" && o.header !== null) {
    checkCount("header.rows", o.header.rows, 1);
    checkCount("header.row", o.header.row, 0);
  } else if (o.header !== undefined && o.header !== "auto" && o.header !== false) checkCount("header", o.header, 0);
  if (o.sheet !== undefined && typeof o.sheet !== "string" && !(Number.isInteger(o.sheet) && o.sheet >= 0)) throw new TypeError("sheet must be a name, a non-negative index or 'first-visible'");
  if (o.mapping !== undefined && !o.schema) throw new TypeError("mapping needs a schema");

  const warnings: ExcelWarning[] = [];
  const warn = (w: ExcelWarning): void => {
    warnings.push(w);
    o.onWarning?.(w);
  };
  const progress = (phase: ImportProgress["phase"], ratio: number): void => o.onProgress?.({ phase, ratio });
  const zone = o.dateZone ?? "local";
  const locale = o.locale ?? {};
  throwIfAborted(o.signal);

  // 1. Format.
  const named = typeof input === "object" && input !== null ? (input as { name?: unknown; type?: unknown }) : {};
  const fileName = o.fileName ?? (typeof named.name === "string" ? named.name : undefined);
  const mimeType = (o.mimeType ?? (typeof named.type === "string" ? named.type : "")).split(";")[0]!.trim().toLowerCase();
  const csvHint = (fileName !== undefined && CSV_NAME.test(fileName)) || CSV_MIME.has(mimeType);
  let bytes: Uint8Array | undefined;
  let format: ImportMeta["format"];
  if (typeof input === "string") format = "csv";
  else {
    // A Blob over a given maxInputBytes is refused before it is read, whatever its format (JSE-73).
    if (maxInputBytes !== undefined) checkBlobSize(input, maxInputBytes);
    bytes = await toBytes(input, "importDataset", "a string, ");
    if (o.format === "csv") format = "csv";
    else if (o.format === "xlsx") format = "xlsx";
    else {
      const detected = await detectFormat(bytes);
      if (detected === "unknown") {
        if (!csvHint) {
          throw new FormatError("UNSUPPORTED_FORMAT", "The file is neither a zip-based workbook nor named or typed as CSV.", { details: { format: "unknown" } });
        }
        format = "csv";
      } else format = detected === "xlsm" || detected === "xltx" || detected === "xltm" ? detected : "xlsx";
    }
  }
  throwIfAborted(o.signal);

  // 2–3. Read the one sheet.
  const cap = readCap(o);
  let sheet: Sheet<CellInput>;
  let truncatedRead = false;
  const meta: Partial<ImportMeta> = { format, ...(fileName !== undefined ? { fileName } : {}) };
  if (format === "csv") {
    const r = await readCsv(typeof input === "string" ? input : bytes!, {
      delimiter: o.delimiter ?? "auto",
      delimiterCandidates: o.delimiterCandidates,
      encoding: o.encoding,
      rejectBinary: o.rejectBinary,
      // Only when given: CSV has no input-size limit by default (the xlsx default is 256 MiB).
      maxInputBytes,
      maxRows: cap,
      maxWarnings: o.limits?.maxWarnings,
      maxCellTextLength: maxText,
      // Only when given: otherwise CSV's own default (1,048,576 fields), not the xlsx one.
      maxColumns,
      // The CSV byte limit stays at its 1 MiB default unless maxCellTextLength asks for more
      // characters than 1 MiB can ever hold; then it follows (at most 3 UTF-8 bytes per code
      // unit), so a field the caller allowed is not refused for its bytes. A byte cap is never
      // loosened otherwise (spreading DEFAULT_READ_LIMITS keeps 1 MiB).
      maxFieldBytes: maxText !== undefined && maxText > DEFAULT_MAX_FIELD_BYTES ? 3 * maxText : undefined,
      signal: o.signal,
      inferTypes: false,
    });
    for (const w of r.warnings) {
      if (w.code === "CSV_ROWS_TRUNCATED") truncatedRead = true;
      warn(w);
    }
    sheet = { name: "CSV", rows: r.rows };
    meta.delimiter = r.delimiter;
    meta.bom = r.bom;
    if (bytes) meta.encoding = o.encoding === "auto" ? r.encoding : (bomEncoding(bytes) ?? (o.encoding ?? "utf-8").toLowerCase());
  } else {
    const sheets = await readSheetNames(bytes!, { limits: o.limits, signal: o.signal });
    const want = o.sheet ?? "first-visible";
    const info =
      want === "first-visible" ? sheets.find((s) => s.state === "visible") : typeof want === "number" ? sheets[want] : sheets.find((s) => s.name === want);
    if (!info) {
      throw new ValidationError("SHEET_NOT_FOUND", want === "first-visible" ? "The workbook has no visible sheet." : `No sheet ${JSON.stringify(want)} in the workbook.`, {
        details: { sheet: want, sheets: sheets.map((s) => s.name) },
      });
    }
    // The dataset uses cell values. Formulas matter only as "this cell has one" and, in the
    // last row, as SUBTOTAL(...) for skipTotals: 'auto'; both are the same for a shared
    // formula's master text as for its shifted copy, so shared formulas are not shifted (JSE-62).
    // The dataset does not use autofilter criteria, so they are not read or counted (JSE-99).
    const { workbook } = await readImpl(bytes!, {
      sheets: [info.index],
      styles: false,
      richText: "plain",
      formulas: true,
      dates: o.dates ?? "date",
      dateZone: zone,
      limits: o.limits,
      signal: o.signal,
      maxRows: cap,
      onProgress: (p) => progress(p.phase === "unzip" ? "unzip" : "parse", p.ratio * 0.9),
      onWarning: (w) => {
        if (w.code === "ROWS_TRUNCATED") truncatedRead = true;
        warn(w);
      },
    }, { sharedFormulaText: "master", autoFilterCriteria: false, text });
    sheet = workbook.sheets[info.index] as Sheet<CellInput>;
    meta.sheet = { name: info.name, index: info.index };
    meta.sheets = sheets;
  }
  throwIfAborted(o.signal);
  progress("dataset", 0.9);

  // 4. Header and dataset. The merge index of header detection and of multi-row titles consults the signal (JSE-53).
  const checkAbort = (): void => throwIfAborted(o.signal);
  const header = o.header ?? "auto";
  let headerRows: number[];
  let detected = false;
  let confidence: "high" | "low" | undefined;
  let join: string | undefined;
  if (header === "auto") {
    const d = detectHeaderImpl(sheet, { range: o.range, locale }, checkAbort);
    headerRows = d.rows;
    detected = true;
    confidence = d.confidence;
  } else if (header === false) headerRows = [];
  else if (typeof header === "number") headerRows = [header];
  else {
    let start = header.row;
    if (start === undefined) {
      const d = detectHeaderImpl(sheet, { range: o.range, locale }, checkAbort);
      start = d.rows[0]!;
      detected = true;
      confidence = d.confidence;
    }
    headerRows = Array.from({ length: header.rows }, (_, i) => start! + i);
    join = header.join;
  }
  // JSE-68: maxCells also bounds the empty fields the dataset pads rows with, for both formats.
  // Checked here, after read has checked it for xlsx, so the order of errors is as in 2.3.
  const maxCells = o.limits?.maxCells;
  if (maxCells !== undefined && (typeof maxCells !== "number" || !(maxCells > 0))) throw new TypeError("limits.maxCells must be a positive number");
  const ds: DetailedDataset = toDatasetDetailed(sheet, {
    headerRow: headerRows.length ? headerRows[0]! : false,
    headerRows: Math.max(1, headerRows.length),
    join,
    range: o.range,
    skipTotals: o.skipTotals ?? "auto",
  }, { maxCells: maxCells ?? DEFAULT_LIMITS.maxCells, text, checkAbort });
  const issueCap = new IssueCap(o.maxIssues ?? DEFAULT_MAX_ISSUES);
  const issues = issueCap.issues;
  const base = { header: { rows: headerRows, detected, ...(confidence ? { confidence } : {}) }, range: ds.range ?? "", totalsRowSkipped: ds.totalsSkipped };

  if (ds.range === undefined || ds.columns.length === 0) {
    issueCap.add({ row: 0, code: "EMPTY", message: "The file has no data.", severity: "warning" });
    progress("dataset", 1);
    return { columns: [], data: [], rowNumbers: [], issues, warnings, meta: { ...(meta as ImportMeta), ...base, truncated: false } };
  }

  let data = ds.data;
  let rowNumbers = ds.rowNumbers;
  let truncated = false;
  if (o.preview !== undefined) {
    if (data.length > o.preview || truncatedRead) truncated = true;
    data = data.slice(0, o.preview);
    rowNumbers = rowNumbers.slice(0, o.preview);
  } else if (o.maxRows !== undefined && (data.length > o.maxRows || truncatedRead)) {
    throw new LimitError("LIMIT_EXCEEDED", `The file has more than maxRows (${o.maxRows}) data rows.`, {
      details: { limit: "maxRows", value: data.length, max: o.maxRows },
    });
  }
  if (data.length === 0) issueCap.add({ row: 0, code: "EMPTY", message: "The file has a header but no data rows.", severity: "warning" });

  // The forced types and the mapping are decided before any issue is reported, so issues on columns
  // the mapping drops are never kept (JSE-58). Both only read the columns. The signal is consulted
  // first, so an abort still wins over a bad types or mapping option, as in 2.2.
  throwIfAborted(o.signal);
  const keyOf = (name: string): string => {
    const byKey = ds.columns.find((c) => c.key === name);
    if (byKey) return byKey.key;
    const byTitle = ds.columns.find((c) => c.title === name);
    if (byTitle) return byTitle.key;
    throw new TypeError(`types: no column with key or title ${JSON.stringify(name)}`);
  };
  const forced = new Map<string, ColumnType>();
  if (typeof o.types === "object" && o.types !== null) for (const name of Object.keys(o.types)) forced.set(keyOf(name), o.types[name]!);
  const mapped = o.schema && o.preview === undefined ? mapColumns(ds.columns, o.schema, o.mapping) : undefined;
  const sources = mapped ? mappingPlan(ds.columns, mapped.mapping, o.schema!).sources : undefined;
  const report = issueSink(issueCap, sources, data.length);

  // Error cells.
  if ((o.errorCells ?? "null") === "null") {
    for (let i = 0; i < data.length; i++) {
      const row = data[i]!;
      for (const c of ds.columns) {
        const v = row[c.key];
        if (!isError(v)) continue;
        row[c.key] = null;
        const ref = `${c.letter}${rowNumbers[i]}`;
        report({ row: rowNumbers[i]!, field: c.key, column: c.key, ref, code: "ERROR_CELL", message: `${ref} holds the error ${excerpt(String(v.error))}; read as empty.`, severity: "warning" });
      }
    }
  }
  throwIfAborted(o.signal);

  // 5. Types (forced by `types` or by schema fields; inferred otherwise).
  if (mapped) {
    for (const [field, spec] of Object.entries(o.schema!.fields)) {
      const col = mapped.mapping[field];
      if (spec.type && col) forced.set(col, spec.type);
    }
  }
  const mode = typeof o.types === "string" ? o.types : "infer";
  const dsLike = { columns: ds.columns, data, rowNumbers };
  const inferred = inferDetailed(dsLike, { locale, dateZone: zone, convertText: mode === "infer", signal: o.signal });
  const plan: Record<string, ColumnType | InferredColumn> = Object.create(null) as Record<string, ColumnType | InferredColumn>;
  const typeOf = new Map<string, ColumnType>();
  for (const inf of inferred) {
    const f = forced.get(inf.key);
    if (f) {
      plan[inf.key] = inf.dateOrder ? { key: inf.key, type: f, dateOrder: inf.dateOrder } : f;
      typeOf.set(inf.key, f);
    } else {
      if (mode === "infer") plan[inf.key] = inf;
      typeOf.set(inf.key, inf.type);
      if (inf.ambiguousDates) {
        report({ row: 0, field: inf.key, column: inf.key, code: "DATE_ORDER_AMBIGUOUS", message: `Column "${excerpt(inf.key)}" looks like dates, but the day/month order can't be told from the data; set locale.dateOrder.`, severity: "warning" });
      }
    }
  }
  const coerced = { data: coerceInto(dsLike, plan, { locale, dateZone: zone, signal: o.signal }, report) };
  const typedColumns = ds.columns.map((c) => ({ key: c.key, title: c.title, letter: c.letter, type: typeOf.get(c.key) ?? "mixed" }));
  progress("dataset", 0.97);

  // 6. Mapping.
  let result: { columns: ImportedColumn[]; data: Array<Record<string, unknown>>; rowNumbers: number[] };
  if (mapped) {
    const { sources: _sources, issues: _none, ...m } = applyMappingDetailed({ columns: typedColumns, data: coerced.data, rowNumbers }, mapped.mapping, o.schema!, report, { signal: o.signal });
    result = m;
    meta.mapping = mapped.mapping;
    meta.unmappedColumns = mapped.unmapped;
  } else result = { columns: typedColumns, data: coerced.data, rowNumbers };
  progress("dataset", 1);
  const droppedIssues = issueCap.finish();
  if (droppedIssues) meta.droppedIssues = droppedIssues;
  return { ...result, issues, warnings, meta: { ...(meta as ImportMeta), ...base, truncated } };
}
