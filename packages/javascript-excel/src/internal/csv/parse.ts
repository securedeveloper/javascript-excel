/**
 * CSV parser (RFC 4180, lenient by default). docs/api.md §5.3.
 *
 * A hand-written scanner: one pass over the string, no regular expressions on
 * the hot path, no recursion. The parser works one record at a time, so the
 * async API can stop between records to check an AbortSignal and yield.
 */

import { CsvError, LimitError } from "../../errors";
import type { CellValue } from "../../model";
import type { ExcelWarning, ExcelWarningCode } from "../../warnings";
import { checkMaxWarnings, WarningCap } from "../warning-cap";
import { cellRef } from "./ref";
import { inferValue } from "./infer";

export interface ParseConfig {
  delimiter: string | "auto";
  /** Ordered candidates for `'auto'`; undefined: the built-in `, ; TAB |`. */
  delimiterCandidates: readonly string[] | undefined;
  quote: string;
  inferTypes: boolean;
  skipEmptyLines: boolean;
  strict: boolean;
  maxRows: number;
  maxFieldBytes: number;
  maxCellTextLength: number;
  maxColumns: number;
  dateZone: "local" | "utc";
  maxWarnings: number;
  /** false: records are parsed and checked but not kept (JSE-73); `rows` stays empty. */
  keepRows: boolean;
}

export interface ParseOutput {
  rows: CellValue[][];
  delimiter: string;
  newline: "\r\n" | "\n" | "\r";
  bom: boolean;
  warnings: ExcelWarning[];
}

/** Default `maxFieldBytes`: 1 MiB of UTF-8 per field. */
export const DEFAULT_MAX_FIELD_BYTES = 1_048_576;
/** Default `maxCellTextLength`: 1 Mi UTF-16 code units per field, as `DEFAULT_READ_LIMITS` for xlsx (JSE-58). */
export const DEFAULT_MAX_CELL_TEXT_LENGTH = 1_048_576;
/**
 * Default `maxColumns`: fields in one record (JSE-68). 1 Mi, 64 times Excel's 16,384 columns and
 * beyond any spreadsheet's width, so it refuses no CSV file that 2.3 read; a record that wide is
 * at least 1 MiB of text, so the rows parseCsv returns stay linear in the input.
 */
export const DEFAULT_MAX_COLUMNS = 1_048_576;
/** Default `maxWarnings`: warnings kept per parse before the cap (internal/warning-cap.ts) applies. */
export const MAX_WARNINGS = 1000;

const CANDIDATES = [",", ";", "\t", "|"] as const;
const SNIFF_RECORDS = 20;
const SNIFF_CHARS = 65_536;

const LF = 10;
const CR = 13;

/**
 * @internal Work counter for tests (JSE-81): `maxBuilt` is the most characters built for one quoted
 * field since it was last reset. Not exported by any entry point; never read by the library itself.
 */
export const __csvCounters = { maxBuilt: 0 };

type Newline = "\r\n" | "\n" | "\r";

/** The resumable state of one parse. */
export class CsvParser {
  readonly rows: CellValue[][] = [];
  /** Records read so far, kept or not. */
  private rowCount = 0;
  readonly warnings: ExcelWarning[];
  readonly delimiter: string;
  readonly bom: boolean;
  newline: Newline | undefined;
  done = false;

  private readonly text: string;
  private readonly cfg: ParseConfig;
  private readonly delimCode: number;
  private readonly quoteCode: number;
  private pos: number;
  private line = 1;
  private expectedFields = -1;
  private readonly cap: WarningCap;
  /**
   * A field longer than this many characters is refused by maxFieldBytes or maxCellTextLength (a
   * character is at least one UTF-8 byte), so a quoted field is not built past it (JSE-81).
   */
  private readonly fieldCap: number;
  /** True once the quoted field being read is certain to be refused: its text is counted, not built. */
  private counting = false;
  /** Characters, UTF-8 bytes and the last code unit of the field so far, while counting. */
  private countedChars = 0;
  private countedBytes = 0;
  private countedLast = 0;

  constructor(text: string, cfg: ParseConfig) {
    validateConfig(cfg);
    this.bom = text.charCodeAt(0) === 0xfeff;
    this.text = text;
    this.pos = this.bom ? 1 : 0;
    this.cfg = cfg;
    this.fieldCap = Math.min(cfg.maxFieldBytes, cfg.maxCellTextLength);
    this.cap = new WarningCap(cfg.maxWarnings);
    this.warnings = this.cap.warnings;
    this.delimiter =
      cfg.delimiter !== "auto"
        ? cfg.delimiter
        : cfg.delimiterCandidates === undefined
          ? detectDelimiter(text, this.pos, cfg.quote)
          : detectFromCandidates(text, this.pos, cfg.quote, cfg.delimiterCandidates);
    this.delimCode = this.delimiter.charCodeAt(0);
    this.quoteCode = cfg.quote.charCodeAt(0);
  }

  /** Characters consumed so far (for chunking). */
  get position(): number {
    return this.pos;
  }

  /** Parses records until `pos` passes `untilPos` or the input ends. */
  run(untilPos: number = Number.POSITIVE_INFINITY): void {
    const { text, cfg } = this;
    while (!this.done && this.pos < untilPos) {
      if (this.pos >= text.length) {
        this.finish();
        return;
      }
      const startLine = this.line;
      const fields = this.record();
      if (fields.length === 0 && cfg.skipEmptyLines) continue;
      if (this.rowCount >= cfg.maxRows) {
        this.warn("CSV_ROWS_TRUNCATED", `Stopped after maxRows (${cfg.maxRows}) rows; the rest of the input was not read.`, undefined, false);
        this.finish();
        return;
      }
      const rowIndex = this.rowCount++;
      if (fields.length > 0) {
        if (this.expectedFields === -1) this.expectedFields = fields.length;
        else if (fields.length !== this.expectedFields) {
          this.warn(
            "CSV_FIELD_COUNT",
            `Row ${rowIndex + 1} (line ${startLine}) has ${fields.length} fields; the first row has ${this.expectedFields}.`,
            cellRef(rowIndex, 0),
          );
        }
      }
      if (cfg.keepRows) this.rows.push(cfg.inferTypes ? fields.map((f) => (f.quoted ? f.text : inferValue(f.text, cfg.dateZone))) : fields.map((f) => f.text));
    }
  }

  private finish(): void {
    this.done = true;
    const dropped = this.cap.dropped;
    if (dropped) {
      this.warnings.push({
        code: "WARNINGS_TRUNCATED",
        message: `${dropped.total} more warning(s) were not recorded (limit ${this.cfg.maxWarnings}).`,
        dropped,
      });
    }
  }

  /** Reads one record starting at `pos`. A blank line gives zero fields. */
  private record(): Array<{ text: string; quoted: boolean }> {
    const { text } = this;
    const len = text.length;
    const fields: Array<{ text: string; quoted: boolean }> = [];
    const first = text.charCodeAt(this.pos);
    if (first === LF || first === CR) {
      this.newlineAt(this.pos);
      return fields;
    }
    for (;;) {
      const col = fields.length;
      const row = this.rowCount;
      let value: string;
      let quoted = false;
      if (text.charCodeAt(this.pos) === this.quoteCode) {
        quoted = true;
        value = this.quotedField(row, col);
      } else {
        value = this.plainField(row, col);
      }
      this.checkSize(value, row, col);
      this.checkWidth(col, row);
      fields.push({ text: value, quoted });
      if (this.pos >= len) return fields;
      const c = text.charCodeAt(this.pos);
      if (c === this.delimCode) {
        this.pos++;
        if (this.pos >= len) {
          // Trailing delimiter at end of input: one more empty field.
          this.checkWidth(fields.length, row);
          fields.push({ text: "", quoted: false });
          return fields;
        }
        continue;
      }
      // Newline (the field scanners stop only at delimiter, newline or end).
      this.newlineAt(this.pos);
      return fields;
    }
  }

  /** Consumes the newline at `i` and records the first style seen. */
  private newlineAt(i: number): void {
    const { text } = this;
    let nl: Newline;
    if (text.charCodeAt(i) === CR) {
      if (text.charCodeAt(i + 1) === LF) {
        nl = "\r\n";
        this.pos = i + 2;
      } else {
        nl = "\r";
        this.pos = i + 1;
      }
    } else {
      nl = "\n";
      this.pos = i + 1;
    }
    this.newline ??= nl;
    this.line++;
  }

  private plainField(row: number, col: number): string {
    const { text, delimCode, quoteCode } = this;
    const len = text.length;
    const start = this.pos;
    let i = start;
    let strayReported = false;
    for (; i < len; i++) {
      const c = text.charCodeAt(i);
      if (c === delimCode || c === LF || c === CR) break;
      if (c === quoteCode && !strayReported) {
        strayReported = true;
        this.warn("CSV_STRAY_QUOTE", `Quote character inside an unquoted field at row ${row + 1}, line ${this.line}; kept as text.`, cellRef(row, col));
      }
    }
    this.pos = i;
    return text.slice(start, i);
  }

  private quotedField(row: number, col: number): string {
    const { text, delimCode, quoteCode } = this;
    const len = text.length;
    const startLine = this.line;
    this.counting = false;
    let i = this.pos + 1; // after the opening quote
    let out = "";
    let chunk = i;
    for (;;) {
      if (i >= len) {
        out = this.addPiece(out, chunk, i);
        this.pos = i;
        this.warn(
          "CSV_UNTERMINATED_QUOTE",
          `Quoted field at row ${row + 1}, line ${startLine} is not closed; it runs to the end of the input.`,
          cellRef(row, col),
        );
        return this.endQuoted(out, row, col);
      }
      const c = text.charCodeAt(i);
      if (c === quoteCode) {
        if (text.charCodeAt(i + 1) === quoteCode) {
          out = this.addPiece(out, chunk, i + 1); // keep one quote
          i += 2;
          chunk = i;
          continue;
        }
        out = this.addPiece(out, chunk, i);
        i++; // closing quote
        const next = i < len ? text.charCodeAt(i) : -1;
        if (next === -1 || next === delimCode || next === LF || next === CR) {
          this.pos = i;
          return this.endQuoted(out, row, col);
        }
        // Text after the closing quote: keep it, like Python's csv module.
        this.warn(
          "CSV_STRAY_QUOTE",
          `Text after the closing quote at row ${row + 1}, line ${this.line}; kept as part of the field.`,
          cellRef(row, col),
        );
        const end = this.plainEnd(i);
        this.pos = end;
        return this.endQuoted(this.addPiece(out, i, end), row, col);
      }
      if (c === LF) this.line++;
      else if (c === CR && text.charCodeAt(i + 1) !== LF) this.line++;
      i++;
    }
  }

  /**
   * Appends `text[start, end)` to the quoted field `out`. Once the field would pass `fieldCap`
   * characters its refusal is certain, so from then on its characters and UTF-8 bytes are counted
   * instead (JSE-81): the checks then run on the counts and give the same error as on the text.
   */
  private addPiece(out: string, start: number, end: number): string {
    if (!this.counting) {
      if (out.length + (end - start) <= this.fieldCap) return out + this.text.slice(start, end);
      this.counting = true;
      this.countedChars = out.length;
      this.countedBytes = utf8Length(out);
      this.countedLast = out.length > 0 ? out.charCodeAt(out.length - 1) : 0;
    }
    if (end > start) {
      const { text } = this;
      // A high surrogate ending the field so far and a low one starting the piece are one pair:
      // 4 bytes, not 3 + 3.
      if ((this.countedLast & 0xfc00) === 0xd800 && (text.charCodeAt(start) & 0xfc00) === 0xdc00) this.countedBytes -= 2;
      this.countedChars += end - start;
      this.countedBytes += utf8Length(text, start, end);
      this.countedLast = text.charCodeAt(end - 1);
    }
    return out;
  }

  /** The end of a quoted field: its text, or, when it was counted, its refusal. */
  private endQuoted(out: string, row: number, col: number): string {
    if (out.length > __csvCounters.maxBuilt) __csvCounters.maxBuilt = out.length;
    if (!this.counting) return out;
    this.counting = false;
    this.checkCounts(this.countedChars, this.countedBytes, row, col);
    // Unreachable: a counted field is longer than fieldCap, so one of the checks refused it.
    throw new Error(`Internal error: field at row ${row + 1} was counted but not refused.`);
  }

  /** Where the text after a closing quote ends: the next delimiter, newline or the end. */
  private plainEnd(start: number): number {
    const { text, delimCode } = this;
    const len = text.length;
    let i = start;
    for (; i < len; i++) {
      const c = text.charCodeAt(i);
      if (c === delimCode || c === LF || c === CR) break;
    }
    return i;
  }

  private checkSize(value: string, row: number, col: number): void {
    // A UTF-16 code unit is at most 3 UTF-8 bytes, so shorter fields need no count.
    this.checkCounts(value.length, value.length * 3 > this.cfg.maxFieldBytes ? utf8Length(value) : 0, row, col);
  }

  /** The two field limits on a field of `chars` code units and `bytes` UTF-8 bytes. */
  private checkCounts(chars: number, bytes: number, row: number, col: number): void {
    const max = this.cfg.maxFieldBytes;
    if (bytes > max) {
      throw new LimitError("LIMIT_EXCEEDED", `Field at row ${row + 1} is ${bytes} bytes; maxFieldBytes is ${max}.`, {
        details: { limit: "maxFieldBytes", value: bytes, max, ref: cellRef(row, col) },
      });
    }
    // Checked after maxFieldBytes, so with both defaults (1 MiB, 1 Mi) a long field is still
    // reported as maxFieldBytes, as before 2.3: it has at least as many bytes as characters.
    const maxText = this.cfg.maxCellTextLength;
    if (chars > maxText) {
      throw new LimitError("LIMIT_EXCEEDED", `Field at row ${row + 1} is ${chars} characters; maxCellTextLength is ${maxText}.`, {
        details: { limit: "maxCellTextLength", value: chars, max: maxText, ref: cellRef(row, col) },
      });
    }
  }

  /**
   * Field `col` (zero-based) of a record, before it is kept: refused past maxColumns (JSE-68). The
   * record read only to find that maxRows was reached is dropped, so it is not checked.
   */
  private checkWidth(col: number, row: number): void {
    const max = this.cfg.maxColumns;
    if (col < max || row >= this.cfg.maxRows) return;
    throw new LimitError("LIMIT_EXCEEDED", `Row ${row + 1} has more than maxColumns (${max}) fields.`, {
      details: { limit: "maxColumns", value: col + 1, max, ref: cellRef(row, col) },
    });
  }

  private warn(code: ExcelWarningCode, message: string, ref: string | undefined, malformed = true): void {
    if (this.cfg.strict && malformed) {
      throw new CsvError("CSV_MALFORMED", message, { details: { warning: code, ...(ref === undefined ? {} : { ref }), line: this.line } });
    }
    this.cap.add(ref === undefined ? { code, message } : { code, message, ref });
  }
}

/**
 * UTF-8 length of `s.slice(start, end)` without encoding it. A lone surrogate counts 3 bytes, as
 * TextEncoder writes it (U+FFFD).
 */
export function utf8Length(s: string, start: number = 0, end: number = s.length): number {
  let n = 0;
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < end && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

function validateConfig(cfg: ParseConfig): void {
  if (cfg.delimiter !== "auto") checkSeparator("delimiter", cfg.delimiter);
  checkSeparator("quote", cfg.quote);
  if (cfg.delimiter === cfg.quote) throw new TypeError("delimiter and quote must differ");
  if (cfg.delimiterCandidates !== undefined) checkCandidates(cfg.delimiterCandidates, cfg.quote);
  if (!(cfg.maxRows >= 0)) throw new TypeError("maxRows must be a non-negative number");
  if (!(cfg.maxFieldBytes > 0)) throw new TypeError("maxFieldBytes must be a positive number");
  if (!(cfg.maxCellTextLength > 0)) throw new TypeError("maxCellTextLength must be a positive number");
  if (!(cfg.maxColumns > 0)) throw new TypeError("maxColumns must be a positive number");
  checkMaxWarnings("maxWarnings", cfg.maxWarnings);
  if (typeof cfg.keepRows !== "boolean") throw new TypeError("keepRows must be a boolean");
}

/** A delimiter or quote: exactly one UTF-16 code unit, not CR or LF. */
export function checkSeparator(name: string, value: unknown): void {
  if (typeof value !== "string" || value.length !== 1 || value === "\r" || value === "\n") {
    throw new TypeError(`${name} must be a single character other than CR or LF, got ${JSON.stringify(value)}`);
  }
}

/**
 * `delimiterCandidates`: a non-empty array of distinct single characters,
 * none of them CR, LF or the quote.
 */
function checkCandidates(list: unknown, quote: string): void {
  if (!Array.isArray(list) || list.length === 0) {
    throw new TypeError(`delimiterCandidates must be a non-empty array of single characters, got ${JSON.stringify(list)}`);
  }
  const seen = new Set<string>();
  // An index loop, not forEach: a hole in a sparse array must be rejected too.
  for (let i = 0; i < list.length; i++) {
    const d: unknown = list[i];
    checkSeparator(`delimiterCandidates[${i}]`, d);
    const c = d as string;
    if (c === quote) throw new TypeError(`delimiterCandidates[${i}] must differ from the quote character`);
    if (seen.has(c)) throw new TypeError(`delimiterCandidates has a duplicate: ${JSON.stringify(c)}`);
    seen.add(c);
  }
}

/**
 * Picks the delimiter from caller-given candidates. A candidate scores the
 * number of sampled records that have as many fields as the first record,
 * or 0 when it does not split the first record. The highest score wins;
 * equal scores (including all 0, or no records) go to the earlier candidate.
 */
export function detectFromCandidates(text: string, start: number, quote: string, candidates: readonly string[]): string {
  const sample = text.slice(start, start + SNIFF_CHARS);
  let best = candidates[0]!;
  let bestScore = 0;
  for (const d of candidates) {
    const counts = sniffCounts(sample, d, quote.charCodeAt(0));
    const width = counts[0] ?? 0;
    let score = 0;
    if (width > 1) for (const n of counts) if (n === width) score++;
    if (score > bestScore) {
      best = d;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Picks the delimiter from `, ; TAB |` by field-count consistency over the
 * first records: the candidate whose most common field count (> 1) covers the
 * most records wins; ties go to the earlier candidate. Falls back to ','.
 */
export function detectDelimiter(text: string, start: number, quote: string): string {
  const sample = text.slice(start, start + SNIFF_CHARS);
  let best: string = ",";
  let bestScore = 0;
  for (const d of CANDIDATES) {
    const counts = sniffCounts(sample, d, quote.charCodeAt(0));
    const freq = new Map<number, number>();
    for (const n of counts) if (n > 1) freq.set(n, (freq.get(n) ?? 0) + 1);
    let score = 0;
    for (const v of freq.values()) if (v > score) score = v;
    if (score > bestScore) {
      best = d;
      bestScore = score;
    }
  }
  return best;
}

/** Field counts of the first records, quote-aware. Blank lines are skipped. */
function sniffCounts(sample: string, delim: string, quoteCode: number): number[] {
  const delimCode = delim.charCodeAt(0);
  const counts: number[] = [];
  let fields = 1;
  let inQuotes = false;
  let empty = true;
  for (let i = 0; i < sample.length && counts.length < SNIFF_RECORDS; i++) {
    const c = sample.charCodeAt(i);
    if (inQuotes) {
      if (c === quoteCode) {
        if (sample.charCodeAt(i + 1) === quoteCode) i++;
        else inQuotes = false;
      }
      continue;
    }
    if (c === quoteCode) {
      inQuotes = true;
      empty = false;
    } else if (c === delimCode) {
      fields++;
      empty = false;
    } else if (c === LF || c === CR) {
      if (!empty) counts.push(fields);
      if (c === CR && sample.charCodeAt(i + 1) === LF) i++;
      fields = 1;
      empty = true;
    } else empty = false;
  }
  if (!empty && counts.length < SNIFF_RECORDS) counts.push(fields);
  return counts;
}
