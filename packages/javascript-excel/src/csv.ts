/**
 * javascript-excel/csv: CSV parse and serialize (docs/api.md §5.3).
 *
 * RFC 4180 with the usual real-world extensions: delimiter detection, CRLF,
 * LF and CR newlines, a UTF-8 BOM, and lenient recovery from malformed
 * quoting (warnings) unless `mode: 'strict'`. Pulls in nothing from the xlsx
 * code.
 *
 * @module javascript-excel/csv
 */

import type { BinaryInput, BlobType } from "./binary";
import { CsvError, EnvironmentError, FormatError } from "./errors";
import { byteOffsetOf, decodeAuto, decodeBytes, findBinary, type Decoded } from "./internal/csv/decode";
import { checkBlobSize, inputTooLarge, toBytes } from "./internal/input";
import { CsvParser, DEFAULT_MAX_CELL_TEXT_LENGTH, DEFAULT_MAX_COLUMNS, DEFAULT_MAX_FIELD_BYTES, MAX_WARNINGS, type ParseConfig } from "./internal/csv/parse";
import { serialize, type WriteConfig } from "./internal/csv/write";
import type { CellInput, CellValue, Sheet } from "./model";
import type { AbortSignalLike } from "./signal";
import type { ExcelWarning } from "./warnings";

export type { BinaryInput, BlobLike, BlobType } from "./binary";
export type { DroppedWarnings, ExcelPartKind, ExcelWarning, ExcelWarningCode } from "./warnings";
export { isDataLossWarning } from "./warnings";
export type { AbortSignalLike } from "./signal";
export type {
  Cell,
  CellErrorValue,
  CellInput,
  CellType,
  CellValue,
  ErrorCode,
  RichText,
  RichTextRun,
  Sheet,
  Workbook,
} from "./model";

/** Options for `parseCsv` and `readCsv`. */
export interface CsvParseOptions {
  /** A single character, or `'auto'` (default): picks from `, ; TAB |` (or `delimiterCandidates`) by field-count consistency over the first records. */
  delimiter?: string | undefined;
  /**
   * The delimiters `'auto'` chooses from, in order of preference, e.g. `[';', ',', '\t']`. Default: `, ; TAB |`
   * with the built-in detection. With a list, only those characters are considered: a candidate scores the
   * number of the first 20 records that have as many fields as the first record (0 when it does not split the
   * first record), and the highest score wins; an equal score, or no evidence at all, goes to the earlier candidate.
   * The first record decides: a title line above the header is taken as the header, so later records cannot
   * outvote it. Each entry is one character (one UTF-16 code unit, as for `delimiter`) other than CR, LF and
   * the quote, with no duplicates. Ignored (but still
   * validated) when `delimiter` is a character.
   */
  delimiterCandidates?: readonly string[] | undefined;
  /** Default `'"'`. A quote inside a quoted field is doubled (RFC 4180). */
  quote?: string | undefined;
  /**
   * Default false: every field is a string. true: unquoted fields that are numbers,
   * `TRUE`/`FALSE` (or `true`/`false`) or ISO 8601 dates become numbers, booleans and
   * `Date`s. No locale guessing. Quoted fields always stay strings.
   */
  inferTypes?: boolean | undefined;
  /** Time zone for ISO dates without an offset when `inferTypes` is on. Default `'local'`. */
  dateZone?: "local" | "utc" | undefined;
  /** Default false. A blank line otherwise gives an empty row (`[]`). */
  skipEmptyLines?: boolean | undefined;
  /** `'lenient'` (default): malformed input gives warnings. `'strict'`: throws `CsvError` (`CSV_MALFORMED`). */
  mode?: "lenient" | "strict" | undefined;
  /** Stop after this many rows, with warning `CSV_ROWS_TRUNCATED`. Default unlimited. */
  maxRows?: number | undefined;
  /** Largest field, in UTF-8 bytes; a bigger one throws `LimitError` (`LIMIT_EXCEEDED`). Default 1,048,576 (1 MiB). */
  maxFieldBytes?: number | undefined;
  /**
   * Longest field, in characters (UTF-16 code units, as `string.length` counts them, after
   * unquoting); a longer one throws `LimitError` (`LIMIT_EXCEEDED`, `details.limit`
   * `'maxCellTextLength'`). The same limit as `ReadLimits.maxCellTextLength` for xlsx (added in
   * 2.3). Both this and `maxFieldBytes` apply; with both defaults a field over 1 MiB is reported
   * as `maxFieldBytes`, as before. A positive number; default 1,048,576 (1 Mi).
   */
  maxCellTextLength?: number | undefined;
  /**
   * Fields in one record; a record with more throws `LimitError` (`LIMIT_EXCEEDED`, `details.limit`
   * `'maxColumns'`, `details.value` the field's 1-based position, `details.ref` its cell) while it
   * is read. The same name as `ReadLimits.maxColumns` for xlsx (added in 2.4). A positive number;
   * default 1,048,576, wider than any spreadsheet (Excel: 16,384 columns), so no existing file is
   * refused; set it to the widest file you accept (for example 256) for untrusted input.
   */
  maxColumns?: number | undefined;
  /**
   * Warnings kept before the cap applies (as `ReadLimits.maxWarnings` for `read`). Past it,
   * informational warnings are dropped and counted in one `WARNINGS_TRUNCATED` at the end;
   * data-loss warnings (`isDataLossWarning`) are still kept, up to the first 100 of each code.
   * A positive number; default 1,000.
   */
  maxWarnings?: number | undefined;
  /**
   * Default true. false: every record is parsed and checked (limits, `mode`, warnings) but none
   * is kept, and `rows` is `[]` (added in 2.5). For checking that a file is readable CSV without
   * holding its rows: memory stays at the input and its decoded text, plus one record. `null` is
   * the default.
   */
  keepRows?: boolean | undefined;
}

/** Options for `readCsv`. */
export interface CsvReadOptions extends CsvParseOptions {
  /**
   * Used when the bytes have no BOM. Any label `TextDecoder` accepts. Default `'utf-8'`.
   * `'auto'` (added in 2.5): a UTF-8, UTF-16LE or UTF-16BE BOM still wins; otherwise strict
   * UTF-8, then strict Windows-1252 (its five undefined bytes 0x81, 0x8D, 0x8F, 0x90, 0x9D are
   * not text). Bytes that are neither, or not valid after their BOM, throw `FormatError`
   * (`CSV_INVALID_ENCODING`) in both modes, instead of being replaced. UTF-16 without a BOM is
   * not guessed. The result's `encoding` says which one was used. Windows-1252 input costs three
   * linear passes over the bytes (failed UTF-8 decode, undefined-byte scan, decode).
   */
  encoding?: string | "auto" | undefined;
  /**
   * Default false. true: text containing a control character that text files do not contain
   * throws `FormatError` (`CSV_BINARY_INPUT`) before any record is parsed, with
   * `details: { offset, byteOffset?, codePoint, encoding? }`, never the content (added in 2.5).
   * Refused: U+0000..U+0008, U+000E..U+001A, U+001C..U+001F and U+007F; allowed: TAB, LF,
   * VT, FF, CR and ESC. U+0080..U+009F are refused only in text decoded as Windows-1252, where
   * they come from its undefined bytes. Applies to strings too. `null` is the default. It only
   * answers "does this decode to text?": HTML, script or polyglot content is text and passes.
   */
  rejectBinary?: boolean | undefined;
  /**
   * Largest binary input, in bytes (a BOM included); a bigger one throws `LimitError`
   * (`LIMIT_EXCEEDED`, `details: { limit: 'maxInputBytes', value, max }`), as for `read`. A
   * `Blob` is checked by its `size` before it is read. Does not apply to string input. Default
   * unlimited; as for `read`, any value but `undefined` must be a positive number (`null` is a
   * `TypeError`) (added in 2.5).
   */
  maxInputBytes?: number | undefined;
  /**
   * `ReadLimits.maxTotalTextLength` for CSV (added in 2.7): characters of text taken more than
   * once. `readCsv` takes every field from the text once, so it charges nothing itself; the
   * worker client's `parseCsv` charges each field value of the result it posts that equals
   * one before it, before posting: values are compared by value, so equal fields count as
   * repeats although each is its own string (structured clone copies each once anyway). A positive number or
   * `Infinity`; default 268,435,456 (256 Mi).
   */
  maxTotalTextLength?: number | undefined;
  /** Rejects with `signal.reason` when aborted. */
  signal?: AbortSignalLike | undefined;
}

/** Result of `parseCsv` and `readCsv`. */
export interface CsvParseResult {
  /** `string[][]` unless `inferTypes`. */
  rows: CellValue[][];
  /** The delimiter used (detected or given). */
  delimiter: string;
  /** The first newline seen; `'\r\n'` when the input has none. */
  newline: "\r\n" | "\n" | "\r";
  /** The input started with a BOM (removed from the data). */
  bom: boolean;
  /**
   * `readCsv` with bytes: the encoding the text was decoded with, by its WHATWG name
   * (`'utf-8'`, `'utf-16le'`, `'utf-16be'`, `'windows-1252'`, …; `'latin1'` gives
   * `'windows-1252'`). Absent for a string and for `parseCsv` (added in 2.5).
   */
  encoding?: string | undefined;
  /** `CSV_UNTERMINATED_QUOTE`, `CSV_STRAY_QUOTE`, `CSV_FIELD_COUNT`, `CSV_INVALID_ENCODING`, `CSV_ROWS_TRUNCATED`, then `WARNINGS_TRUNCATED` if the cap dropped any (see `maxWarnings`). */
  warnings: ExcelWarning[];
}

/** Options for `toCsv` and `toCsvBlob`. */
export interface CsvWriteOptions {
  /** Default `','`. */
  delimiter?: string | undefined;
  /** Default `'\r\n'` (RFC 4180). */
  newline?: "\r\n" | "\n" | undefined;
  /** `'auto'` (default): quote fields containing the delimiter, a quote, CR or LF. `'all'`: quote every field. */
  quote?: "auto" | "all" | undefined;
  /** Prepend a UTF-8 BOM so Excel detects UTF-8. `toCsvBlob` default true, `toCsv` default false. */
  bom?: boolean | undefined;
  /**
   * Formula-injection guard, default true: a string field starting with `=`, `+`, `-`, `@`,
   * TAB or CR gets a leading `'`. Numbers, booleans and dates are never prefixed.
   */
  escapeFormulas?: boolean | undefined;
  /** `'iso'` (default): `YYYY-MM-DD`, or `YYYY-MM-DDTHH:mm:ss` (`.sss` when there are milliseconds). Or a function. */
  dates?: "iso" | ((d: Date) => string) | undefined;
  /** Time zone for `'iso'` dates. Default `'local'`. */
  dateZone?: "local" | "utc" | undefined;
  /** Formula cells: the cached value (default) or the formula text (`'formula'`, which still passes the guard). */
  formulas?: "value" | "formula" | undefined;
}

/** MIME type of `toCsvBlob` output. */
export const CSV_MIME = "text/csv;charset=utf-8";

/** Records between yields in `readCsv` are bounded by this many characters. */
const CHUNK_CHARS = 1_048_576;

function parseConfig(options: CsvParseOptions | undefined): ParseConfig {
  const o = options ?? {};
  return {
    delimiter: o.delimiter ?? "auto",
    delimiterCandidates: o.delimiterCandidates,
    quote: o.quote ?? '"',
    inferTypes: o.inferTypes ?? false,
    skipEmptyLines: o.skipEmptyLines ?? false,
    strict: (o.mode ?? "lenient") === "strict",
    maxRows: o.maxRows ?? Number.POSITIVE_INFINITY,
    maxFieldBytes: o.maxFieldBytes ?? DEFAULT_MAX_FIELD_BYTES,
    maxCellTextLength: o.maxCellTextLength === undefined ? DEFAULT_MAX_CELL_TEXT_LENGTH : o.maxCellTextLength,
    maxColumns: o.maxColumns === undefined ? DEFAULT_MAX_COLUMNS : o.maxColumns,
    dateZone: o.dateZone ?? "local",
    maxWarnings: o.maxWarnings === undefined ? MAX_WARNINGS : o.maxWarnings, // null is rejected, as read does
    keepRows: o.keepRows ?? true,
  };
}

function checkMode(options: CsvParseOptions | undefined): void {
  const mode = options?.mode;
  if (mode !== undefined && mode !== "lenient" && mode !== "strict") throw new TypeError(`mode must be 'lenient' or 'strict'`);
  const zone = options?.dateZone;
  if (zone !== undefined && zone !== "local" && zone !== "utc") throw new TypeError(`dateZone must be 'local' or 'utc'`);
}

function result(p: CsvParser, bom: boolean, extra: ExcelWarning[], encoding?: string): CsvParseResult {
  return {
    rows: p.rows,
    delimiter: p.delimiter,
    newline: p.newline ?? "\r\n",
    bom: bom || p.bom,
    warnings: extra.length ? [...extra, ...p.warnings] : p.warnings,
    ...(encoding === undefined ? {} : { encoding }),
  };
}

/** Parses CSV text synchronously. */
export function parseCsv(text: string, options?: CsvParseOptions): CsvParseResult {
  if (typeof text !== "string") throw new TypeError("parseCsv: text must be a string; use readCsv for bytes");
  checkMode(options);
  const p = new CsvParser(text, parseConfig(options));
  p.run();
  return result(p, false, []);
}

/**
 * Decodes (for bytes) and parses CSV without blocking: it yields to the event
 * loop between chunks of records and honours `signal`.
 */
export async function readCsv(input: string | BinaryInput, options?: CsvReadOptions): Promise<CsvParseResult> {
  checkMode(options);
  const rejectBinary = options?.rejectBinary ?? false;
  if (typeof rejectBinary !== "boolean") throw new TypeError("rejectBinary must be a boolean");
  // As limits.maxInputBytes for read: undefined is the default, anything else must be a positive number.
  const maxInputBytes = options?.maxInputBytes === undefined ? Number.POSITIVE_INFINITY : options.maxInputBytes;
  if (typeof maxInputBytes !== "number" || !(maxInputBytes > 0)) throw new TypeError("maxInputBytes must be a positive number");
  const maxTotalText = options?.maxTotalTextLength;
  if (maxTotalText !== undefined && (typeof maxTotalText !== "number" || !(maxTotalText > 0))) throw new TypeError("maxTotalTextLength must be a positive number");
  const config = parseConfig(options);
  const signal = options?.signal;
  throwIfAborted(signal);
  let text: string;
  let bom = false;
  let decoded: Decoded | undefined;
  const extra: ExcelWarning[] = [];
  if (typeof input === "string") {
    text = input;
  } else {
    checkBlobSize(input, maxInputBytes); // a Blob is checked before it is read into memory
    const bytes = await toBytes(input, "readCsv", "a string, ");
    if (bytes.length > maxInputBytes) throw inputTooLarge(bytes.length, maxInputBytes);
    throwIfAborted(signal);
    const label = options?.encoding ?? "utf-8";
    decoded = label === "auto" ? decodeAuto(bytes) : decodeBytes(bytes, label);
    text = decoded.text;
    bom = decoded.bom;
    if (decoded.invalid) {
      const message = `Input is not valid ${decoded.encoding}; invalid bytes were replaced with U+FFFD.`;
      if (options?.mode === "strict") {
        throw new CsvError("CSV_MALFORMED", message, { details: { warning: "CSV_INVALID_ENCODING", encoding: decoded.encoding } });
      }
      extra.push({ code: "CSV_INVALID_ENCODING", message });
    }
  }
  if (rejectBinary) {
    const c1 = decoded?.canonical === "windows-1252";
    for (let from = 0; from < text.length; from += CHUNK_CHARS) {
      const at = findBinary(text, from, from + CHUNK_CHARS, c1);
      if (at >= 0) throw binaryInput(text, at, decoded);
      if (from + CHUNK_CHARS < text.length) {
        await yieldToEventLoop();
        throwIfAborted(signal);
      }
    }
  }
  const p = new CsvParser(text, config);
  while (!p.done) {
    p.run(p.position + CHUNK_CHARS);
    if (!p.done) {
      await yieldToEventLoop();
      throwIfAborted(signal);
    }
  }
  return result(p, bom, extra, decoded?.canonical);
}

function binaryInput(text: string, offset: number, decoded: Decoded | undefined): FormatError {
  const codePoint = text.charCodeAt(offset);
  const byteOffset = decoded === undefined ? undefined : byteOffsetOf(decoded, offset);
  const hex = codePoint.toString(16).toUpperCase().padStart(4, "0");
  return new FormatError("CSV_BINARY_INPUT", `The input is not text: control character U+${hex} at character ${offset}${byteOffset === undefined ? "" : ` (byte ${byteOffset})`}.`, {
    details: { offset, ...(byteOffset === undefined ? {} : { byteOffset }), codePoint, ...(decoded === undefined ? {} : { encoding: decoded.canonical }) },
  });
}

/** Serializes a sheet (A1 to its last used cell) or an array of rows to CSV text. */
export function toCsv(source: Sheet | CellInput[][], options?: CsvWriteOptions): string {
  const text = serialize(source, writeConfig(options));
  return options?.bom === true ? `\uFEFF${text}` : text;
}

/** Like `toCsv`, as a `Blob` of type `text/csv;charset=utf-8`, with a BOM unless `bom: false`. */
export function toCsvBlob(source: Sheet | CellInput[][], options?: CsvWriteOptions): BlobType {
  const Ctor = (globalThis as unknown as { Blob?: new (parts: string[], options: { type: string }) => BlobType }).Blob;
  if (typeof Ctor !== "function") {
    throw new EnvironmentError("ENVIRONMENT_UNSUPPORTED", "Blob is not available in this runtime; use toCsv instead.", { details: { api: "Blob" } });
  }
  const text = serialize(source, writeConfig(options));
  return new Ctor([options?.bom === false ? text : `\uFEFF${text}`], { type: CSV_MIME });
}

function writeConfig(options: CsvWriteOptions | undefined): WriteConfig {
  const o = options ?? {};
  const quote = o.quote ?? "auto";
  if (quote !== "auto" && quote !== "all") throw new TypeError(`quote must be 'auto' or 'all'`);
  return {
    delimiter: o.delimiter ?? ",",
    newline: o.newline ?? "\r\n",
    quoteAll: quote === "all",
    escapeFormulas: o.escapeFormulas ?? true,
    dates: o.dates ?? "iso",
    dateZone: o.dateZone ?? "local",
    formulas: o.formulas ?? "value",
  };
}

function throwIfAborted(signal: AbortSignalLike | undefined): void {
  if (signal?.aborted) throw signal.reason ?? abortError();
}

function abortError(): Error {
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function yieldToEventLoop(): Promise<void> {
  const st = (globalThis as unknown as { setTimeout?: (fn: () => void, ms: number) => unknown }).setTimeout;
  return new Promise((resolve) => {
    if (typeof st === "function") st(resolve, 0);
    else void Promise.resolve().then(resolve);
  });
}
