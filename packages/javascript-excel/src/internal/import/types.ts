/**
 * Column type inference and coercion for javascript-excel/import
 * (docs/api.md §5.6, "Type rules"). All-or-nothing per column.
 */

import { quoted } from "../excerpt";
import { isoDate } from "../iso-date";
import type { ImportLocale } from "./header";
import { checkTwoDigitYearPivot, dateFromParts, dateParts, parseBoolean, parseDate, parseNumber, type DateOrder } from "./parse";
import { parseIsoDate } from "../csv/infer";
import { ABORT_EVERY } from "../read/sheet";
import type { AbortSignalLike } from "../../signal";

/**
 * A column's type. `'day'` is never inferred: forced (by `types` or a schema
 * field), it converts like `'date'` and then drops the time of day, giving
 * 00:00 of the calendar day in `dateZone`; for ISO text with an offset, the
 * day written (docs/api.md §5.6, "Type rules").
 */
export type ColumnType = "string" | "number" | "boolean" | "date" | "datetime" | "day" | "mixed" | "empty";

export interface DatasetLike {
  columns: ReadonlyArray<{ key: string; title: string; letter?: string | undefined }>;
  data: ReadonlyArray<Record<string, unknown>>;
  /** Spreadsheet row of each data entry, for issues. Default: index + 2 (one header row). */
  rowNumbers?: readonly number[] | undefined;
}

export interface TypeOptions {
  locale?: ImportLocale | undefined;
  dateZone?: "local" | "utc" | undefined;
}

/** @internal The options importDataset adds: its abort signal, consulted every 4,096 cells (JSE-61). */
interface PassOptions extends TypeOptions {
  signal?: AbortSignalLike | undefined;
}

interface DetailedTypeOptions extends PassOptions {
  /** false: text is never converted, so text columns are 'string' ('none' mode). Default true. */
  convertText?: boolean | undefined;
}

export interface InferredColumn {
  key: string;
  type: ColumnType;
  /** For date columns read from numeric text: the order the values are in. */
  dateOrder?: DateOrder | undefined;
}

export type ImportIssueCode = "TYPE" | "REQUIRED" | "MAPPING_MISSING" | "ERROR_CELL" | "EMPTY" | "DATE_ORDER_AMBIGUOUS";

export interface ImportIssue {
  /** Spreadsheet row (1-based); 0 for column- or file-level issues. */
  row: number;
  /** The key the value has in `data` rows: the schema field with a schema, the column key without one. */
  field?: string | undefined;
  /** The source column's key, for cell- and column-level issues. */
  column?: string | undefined;
  ref?: string | undefined;
  code: ImportIssueCode;
  message: string;
  severity: "error" | "warning";
}

export interface CoerceResult {
  data: Array<Record<string, unknown>>;
  issues: ImportIssue[];
}

/**
 * @internal Work counters for tests (JSE-61): `textWork` counts each time a cell text longer than
 * SHORT_TEXT is worked on whole (trimmed, parsed) and each time rich-text runs are joined; `cells`
 * each cell (or distinct text) an inference or conversion pass works on. Not exported by any entry
 * point. Test-only instrumentation: one module-level object shared by every call, never read by
 * the library itself.
 */
export const __importCounters = { textWork: 0, cells: 0 };

/** @internal Throws `signal.reason`, or an AbortError when it has none. */
export function throwIfAborted(signal: AbortSignalLike | undefined): void {
  if (signal?.aborted) throw signal.reason ?? Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
}

/**
 * @internal One inference, conversion or mapping pass: its signal, consulted once per ABORT_EVERY + 1
 * (4,096) cells as the reader does (JSE-52), and the joined text of each rich-text object it met.
 * The joined texts are kept per column (`column()` starts a new one; a row-by-row pass gives each
 * column its own map), so a map holds at most one entry per row of one column, far below V8's
 * 2^24-entry cap on a Map at any `maxCells` a heap can hold.
 */
export class Pass {
  private n = 0;
  private joined = new Map<object, string>();

  constructor(private readonly signal: AbortSignalLike | undefined) {}

  /** Called once per cell (or distinct text) the pass works on. */
  step(): void {
    if ((this.n & ABORT_EVERY) === ABORT_EVERY) throwIfAborted(this.signal);
    this.n++;
    __importCounters.cells++;
  }

  /** Starts a new column: the joined texts of the previous one are dropped. */
  column(): void {
    if (this.joined.size) this.joined = new Map();
  }

  /**
   * A rich-text value's runs joined, once per object per column: a shared string is one object in
   * every cell that uses it. `joined`: the column's own map, for passes that go row by row.
   */
  richText(v: object, joined: Map<object, string> = this.joined): string {
    let t = joined.get(v);
    if (t === undefined) {
      __importCounters.textWork++;
      t = (v as { richText: Array<{ text: string }> }).richText.map((r) => r.text).join("");
      joined.set(v, t);
    }
    return t;
  }
}

/**
 * Texts up to this length are worked on in each cell, as before: the work per cell is small and
 * bounded, and caching them would cost more than it saves on ordinary files (a cache on every text
 * cost 10–20% on a 200,000-row, 10-column CSV). A judgment call, as is HASHED_MAX below.
 */
const SHORT_TEXT = 64;

/**
 * Strings up to this length are Map keys. V8 hashes a string longer than 16,383 characters by its
 * length only, so such strings of one length all collide in a Map: 2,000 distinct ones of 17,000
 * characters took 5 s to insert (measured on Node 26), quadratic in their number.
 */
const HASHED_MAX = 8192;

/**
 * What one column pass worked out for each distinct text longer than SHORT_TEXT, so a text
 * referenced by many cells (a shared string) is worked on once, not once per cell (JSE-61). A
 * cache lives for one column of one pass, so everything that changes a result (locale, zone, the
 * column's type) is fixed while it lives, and it holds at most one entry per distinct text of the
 * column. A text longer than HASHED_MAX keeps one entry per length: the same string in many cells
 * is found by `===`, which compares the same string object in constant time; a different text of
 * the same length replaces the entry, so text that alternates costs what it did before, and no more.
 *
 * Accepted limit: distinct long texts of one length that alternate down a column (A, B, A, B, …)
 * are each worked on in every cell, O(length) per cell as in 2.6.0. Every such cell after a text's
 * first use is a repeat, and repeats are what the maxTotalTextLength budget charges, so at the
 * default limits that work is bounded by the budget (JSE-63).
 */
class TextCache<R> {
  private readonly short = new Map<string, R>();
  private readonly long = new Map<number, { text: string; value: R }>();

  get(text: string, make: (text: string) => R): R {
    if (text.length <= HASHED_MAX) {
      let r = this.short.get(text);
      if (r === undefined) {
        __importCounters.textWork++;
        r = make(text);
        this.short.set(text, r);
      }
      return r;
    }
    const slot = this.long.get(text.length);
    if (slot !== undefined && slot.text === text) return slot.value;
    __importCounters.textWork++;
    const value = make(text);
    this.long.set(text.length, { text, value });
    return value;
  }
}

/**
 * @internal Whether a string is whitespace only (an empty cell), worked out once per distinct text
 * longer than SHORT_TEXT, for the required-field check of a mapping pass (JSE-61).
 */
export class BlankTexts {
  private readonly cache = new TextCache<boolean>();

  is(v: string): boolean {
    return v.length <= SHORT_TEXT ? v.trim() === "" : this.cache.get(v, (t) => t.trim() === "");
  }
}

function isEmpty(v: unknown): boolean {
  return v === null || v === undefined || (typeof v === "string" && v.trim() === "");
}

function hasTime(d: Date, zone: "local" | "utc"): boolean {
  return zone === "utc"
    ? d.getUTCHours() !== 0 || d.getUTCMinutes() !== 0 || d.getUTCSeconds() !== 0 || d.getUTCMilliseconds() !== 0
    : d.getHours() !== 0 || d.getMinutes() !== 0 || d.getSeconds() !== 0 || d.getMilliseconds() !== 0;
}

/** 00:00 of `d`'s calendar day in `zone`. Setters, not the Date constructor, so years 0–99 stay themselves. An invalid Date is returned as is. */
function startOfDay(d: Date, zone: "local" | "utc"): Date {
  if (Number.isNaN(d.getTime())) return d;
  const out = new Date(d.getTime());
  if (zone === "utc") out.setUTCHours(0, 0, 0, 0);
  else out.setHours(0, 0, 0, 0);
  return out;
}

/**
 * 1899-12-31 in `zone`: Excel's day 0 ("1900-01-00") in the 1900 system. The
 * reader puts time-only cells (serials 0 to <1) there; no stored date has that
 * day, so a Date on it has a time and no day.
 */
function isExcelDayZero(d: Date, zone: "local" | "utc"): boolean {
  return zone === "utc"
    ? d.getUTCFullYear() === 1899 && d.getUTCMonth() === 11 && d.getUTCDate() === 31
    : d.getFullYear() === 1899 && d.getMonth() === 11 && d.getDate() === 31;
}

/**
 * For 'day' (JSE-69): ISO text with an explicit offset or `Z` names its day in
 * its date part, so that day, at 00:00 in `zone`; the offset does not move it.
 * Undefined for anything else, including text the ISO parser refuses (an
 * invalid date, time or offset), which then goes the usual way.
 */
function isoDayAsWritten(text: string, zone: "local" | "utc"): Date | undefined {
  const s = text.trim();
  if (s.length <= 16 || s.charCodeAt(4) !== 45 || parseIsoDate(s, zone) === undefined) return undefined;
  // The parser accepted it, so after the date and the separator there is a time
  // (digits, ':' and '.') and then, at most, an offset: Z, + or - starts it.
  for (let i = 11; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 90 || c === 43 || c === 45) return parseIsoDate(s.slice(0, 10), zone); // Z + -
  }
  return undefined;
}

function textOf(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && "richText" in v) return (v as { richText: Array<{ text: string }> }).richText.map((r) => r.text).join("");
  return undefined;
}

function numberOptions(locale: ImportLocale): { decimal: "." | ","; group: NonNullable<ImportLocale["group"]> } {
  return { decimal: locale.decimal ?? ".", group: locale.group ?? "" };
}

/**
 * The date order of a column of numeric date texts, decided from the data
 * only: undefined when nothing proves an order, or the evidence conflicts.
 * With a two-digit-year pivot, a two-digit year makes the column ambiguous:
 * 31.10.26 may be D.M.YY or YY.MM.DD, so 'auto' never guesses it.
 */
function dateOrderOf(texts: string[], requested: ImportLocale["dateOrder"], pivot: number | undefined, pass: Pass): { order?: DateOrder; ambiguous: boolean } {
  if (requested && requested !== "auto") return { order: requested, ambiguous: false };
  let ymd = 0, dmy = 0, mdy = 0, any = 0, twoDigit = 0;
  for (const t of texts) {
    pass.step();
    const p = dateParts(t, pivot !== undefined);
    if (!p) continue;
    any++;
    if (pivot !== undefined && p.aLen !== 4 && p.cLen === 2) twoDigit++;
    else if (p.aLen === 4) ymd++;
    else if (p.a > 12) dmy++;
    else if (p.b > 12) mdy++;
  }
  if (any === 0) return { ambiguous: false };
  if (twoDigit > 0) return { ambiguous: true };
  if (ymd === any) return { order: "YMD", ambiguous: false };
  if (ymd > 0) return { ambiguous: true };
  if (dmy > 0 && mdy === 0) return { order: "DMY", ambiguous: false };
  if (mdy > 0 && dmy === 0) return { order: "MDY", ambiguous: false };
  return { ambiguous: true };
}

function textToDate(t: string, order: DateOrder | undefined, zone: "local" | "utc", pivot: number | undefined): Date | undefined {
  const s = t.trim();
  if (s.length >= 10 && s.charCodeAt(4) === 45) {
    const iso = parseIsoDate(s, zone);
    if (iso) return iso;
  }
  if (!order) return undefined;
  const p = dateParts(s, pivot !== undefined);
  return p ? dateFromParts(p, order, zone, pivot) : undefined;
}

interface Inference extends InferredColumn {
  ambiguousDates: boolean;
}

interface SeenText {
  /** Whitespace only: an empty cell as a string; still text in a rich-text value. */
  blank: boolean;
  /** Already in the column's list of distinct texts. */
  listed: boolean;
}

const seenText = (t: string): SeenText => ({ blank: t.trim() === "", listed: false });

function inferOne(key: string, data: DatasetLike["data"], locale: ImportLocale, zone: "local" | "utc", convertText: boolean, pass: Pass): Inference {
  // The type rules below depend only on which texts occur, not on how often, so they run over the
  // column's distinct texts (JSE-61).
  const seen = new TextCache<SeenText>();
  const texts: string[] = [];
  const list = (t: string): void => {
    if (t.length <= SHORT_TEXT) {
      texts.push(t);
      return;
    }
    const e = seen.get(t, seenText);
    if (!e.listed) {
      e.listed = true;
      texts.push(t);
    }
  };
  let present = 0;
  let nums = 0, bools = 0, dates = 0, others = 0, timed = false;
  for (let i = 0; i < data.length; i++) {
    pass.step();
    const v = data[i]![key];
    if (v === null || v === undefined) continue;
    if (typeof v === "string") {
      if (v.length <= SHORT_TEXT ? v.trim() === "" : seen.get(v, seenText).blank) continue;
      present++;
      list(v);
    } else if (typeof v === "object" && "error" in v) continue;
    else {
      present++;
      if (typeof v === "object" && "richText" in v) list(pass.richText(v));
      else if (typeof v === "number") nums++;
      else if (typeof v === "boolean") bools++;
      else if (v instanceof Date) {
        dates++;
        if (hasTime(v, zone)) timed = true;
      } else others++;
    }
  }
  if (present === 0) return { key, type: "empty", ambiguousDates: false };
  const every = (f: (t: string) => unknown): boolean =>
    texts.every((t) => {
      pass.step();
      return f(t);
    });
  if (others > 0) return { key, type: "mixed", ambiguousDates: false };
  const typedKinds = (nums ? 1 : 0) + (bools ? 1 : 0) + (dates ? 1 : 0);
  if (typedKinds > 1) return { key, type: "mixed", ambiguousDates: false };
  const no = numberOptions(locale);
  // Which types can every text value take?
  const textNumbers = texts.length > 0 && every((t) => parseNumber(t, no) !== undefined);
  const textBools = texts.length > 0 && every((t) => parseBoolean(t) !== undefined);
  const pivot = locale.twoDigitYearPivot;
  const { order, ambiguous } = dateOrderOf(texts, locale.dateOrder, pivot, pass);
  let textDates = false;
  let textTimed = false;
  if (texts.length > 0 && !textNumbers) {
    textDates = every((t) => {
      const d = textToDate(t, order, zone, pivot);
      if (d && hasTime(d, zone)) textTimed = true;
      return d !== undefined;
    });
  }
  const dateType = (): ColumnType => (timed || textTimed ? "datetime" : "date");
  if (texts.length === 0) {
    return { key, type: nums ? "number" : bools ? "boolean" : dateType(), ambiguousDates: false };
  }
  if (!convertText) return { key, type: typedKinds === 0 ? "string" : "mixed", ambiguousDates: false };
  if ((nums || typedKinds === 0) && textNumbers && !bools && !dates) return { key, type: "number", ambiguousDates: false };
  if ((bools || typedKinds === 0) && textBools && !nums && !dates) return { key, type: "boolean", ambiguousDates: false };
  if ((dates || typedKinds === 0) && textDates && !nums && !bools) return { key, type: dateType(), dateOrder: order, ambiguousDates: false };
  if (typedKinds === 0) {
    // All text: it stays text. Flag a column that would have been dates with a known order.
    const looksLikeDates = ambiguous && every((t) => dateParts(t, pivot !== undefined) !== undefined || (t.trim().length >= 10 && parseIsoDate(t.trim(), zone)));
    return { key, type: "string", ambiguousDates: looksLikeDates };
  }
  return { key, type: "mixed", ambiguousDates: false };
}

export function inferColumnTypes(dataset: DatasetLike, options: TypeOptions = {}): InferredColumn[] {
  return inferDetailed(dataset, options).map(({ key, type, dateOrder }) => (dateOrder ? { key, type, dateOrder } : { key, type }));
}

/** @internal inferColumnTypes plus the ambiguity flag the pipeline reports. */
export function inferDetailed(dataset: DatasetLike, options: DetailedTypeOptions = {}): Inference[] {
  const locale = options.locale ?? {};
  checkTwoDigitYearPivot("locale.twoDigitYearPivot", locale.twoDigitYearPivot);
  const zone = options.dateZone ?? "local";
  const convertText = options.convertText ?? true;
  const pass = new Pass(options.signal);
  return dataset.columns.map(({ key }) => {
    pass.column();
    return inferOne(key, dataset.data, locale, zone, convertText, pass);
  });
}

type Converted = { ok: true; value: unknown } | { ok: false };

const NULL: Converted = { ok: true, value: null };

/** Converts one value to `type`; undefined when it can't be. */
function convert(v: unknown, col: InferredColumn, locale: ImportLocale, zone: "local" | "utc"): Converted {
  if (isEmpty(v)) return NULL;
  // Error cells kept with errorCells: 'keep' pass through whatever the column's type.
  if (col.type !== "string" && typeof v === "object" && v !== null && !(v instanceof Date) && "error" in v) return { ok: true, value: v };
  const t = textOf(v);
  // A Date is a date to a date column even if it also carries text, as in 2.6.0.
  if (t !== undefined && isTextType(col.type) && !(v instanceof Date && isDateType(col.type))) return convertText(t, col, locale, zone);
  switch (col.type) {
    case "string":
      if (v instanceof Date) return { ok: true, value: isoDate(v, zone) };
      if (typeof v === "object" && v && "error" in v) return { ok: true, value: (v as { error: string }).error };
      return { ok: true, value: String(v) };
    case "number":
      return typeof v === "number" ? { ok: true, value: v } : { ok: false };
    case "boolean":
      return typeof v === "boolean" ? { ok: true, value: v } : { ok: false };
    case "date":
    case "datetime":
    case "day": {
      if (!(v instanceof Date)) return { ok: false };
      if (col.type !== "day") return { ok: true, value: v };
      // A time-only cell (Excel's day 0) has no day. Text such as "1899-12-31" does.
      if (isExcelDayZero(v, zone)) return { ok: false };
      return { ok: true, value: startOfDay(v, zone) };
    }
    default:
      return { ok: true, value: v };
  }
}

function isDateType(type: ColumnType): boolean {
  return type === "date" || type === "datetime" || type === "day";
}

/** The types text converts to; any other type keeps the value as it is. */
function isTextType(type: ColumnType): boolean {
  return type === "string" || type === "number" || type === "boolean" || type === "date" || type === "datetime" || type === "day";
}

/** Converts a cell's text (not whitespace only, or rich text) to a text type: depends on `t` and the column only. */
function convertText(t: string, col: InferredColumn, locale: ImportLocale, zone: "local" | "utc"): Converted {
  switch (col.type) {
    case "number": {
      const n = parseNumber(t, numberOptions(locale));
      return n === undefined ? { ok: false } : { ok: true, value: n };
    }
    case "boolean": {
      const b = parseBoolean(t);
      return b === undefined ? { ok: false } : { ok: true, value: b };
    }
    case "date":
    case "datetime":
    case "day": {
      // 'day': ISO text with an offset is the day as written, not the day of the instant in dateZone (JSE-69).
      let d = col.type === "day" ? isoDayAsWritten(t, zone) : undefined;
      if (d === undefined) {
        const order = col.dateOrder ?? (locale.dateOrder && locale.dateOrder !== "auto" ? locale.dateOrder : undefined);
        d = order ? textToDate(t, order, zone, locale.twoDigitYearPivot) : parseDate(t, { zone });
      }
      if (d === undefined) return { ok: false };
      return { ok: true, value: col.type === "day" ? startOfDay(d, zone) : d };
    }
    default:
      return { ok: true, value: t };
  }
}

interface CachedText {
  blank: boolean;
  converted?: Converted;
}

const cachedText = (t: string): CachedText => ({ blank: t.trim() === "" });

/**
 * `convert`, working on each distinct text of the column once (JSE-61). A date is cached once and
 * copied for each cell, so no two cells share a Date.
 */
function convertCached(v: unknown, col: InferredColumn, locale: ImportLocale, zone: "local" | "utc", cache: TextCache<CachedText>, pass: Pass, joined: Map<object, string>): Converted {
  let r: Converted;
  if (typeof v === "string") {
    if (v.length <= SHORT_TEXT) return convert(v, col, locale, zone);
    const e = cache.get(v, cachedText);
    if (e.blank) return NULL;
    r = e.converted ??= isTextType(col.type) ? convertText(v, col, locale, zone) : { ok: true, value: v };
  } else if (typeof v === "object" && v !== null && !(v instanceof Date) && "richText" in v && !(col.type !== "string" && "error" in v)) {
    // Rich text is never empty, whatever its text; its text converts as the same plain text does.
    const t = pass.richText(v, joined);
    if (!isTextType(col.type)) return { ok: true, value: v };
    if (t.length <= SHORT_TEXT) return convertText(t, col, locale, zone);
    const e = cache.get(t, cachedText);
    r = e.converted ??= convertText(t, col, locale, zone);
  } else return convert(v, col, locale, zone);
  return r.ok && r.value instanceof Date ? { ok: true, value: new Date(r.value.getTime()) } : r;
}

export function coerceColumns(dataset: DatasetLike, types: Record<string, ColumnType | InferredColumn>, options: TypeOptions = {}): CoerceResult {
  const issues: ImportIssue[] = [];
  const data = coerceInto(dataset, types, options, (issue) => issues.push(issue));
  return { data, issues };
}

/**
 * @internal coerceColumns, handing each issue to `onIssue` with the index of
 * its data row instead of collecting them, so importDataset can bound the
 * list while it is built (JSE-58).
 */
export function coerceInto(
  dataset: DatasetLike,
  types: Record<string, ColumnType | InferredColumn>,
  options: PassOptions,
  onIssue: (issue: ImportIssue, index: number) => void,
): Array<Record<string, unknown>> {
  const locale = options.locale ?? {};
  checkTwoDigitYearPivot("locale.twoDigitYearPivot", locale.twoDigitYearPivot);
  const zone = options.dateZone ?? "local";
  const plan = dataset.columns
    .map((c) => {
      const t = Object.hasOwn(types, c.key) ? types[c.key] : undefined;
      if (t === undefined) return undefined;
      return { column: c, spec: typeof t === "string" ? { key: c.key, type: t } : t };
    })
    .filter((x): x is { column: DatasetLike["columns"][number]; spec: InferredColumn } => x !== undefined)
    // One cache per column, for this pass only (JSE-61).
    .map((p) => ({ ...p, cache: new TextCache<CachedText>(), joined: new Map<object, string>() }));
  const pass = new Pass(options.signal);
  return dataset.data.map((row, i) => {
    const out = Object.create(null) as Record<string, unknown>;
    for (const k of Object.keys(row)) {
      pass.step();
      out[k] = row[k];
    }
    for (const { column, spec, cache, joined } of plan) {
      pass.step();
      const v = row[column.key];
      const r = convertCached(v, spec, locale, zone, cache, pass, joined);
      if (r.ok) out[column.key] = r.value;
      else {
        const rowNumber = dataset.rowNumbers?.[i] ?? i + 2;
        out[column.key] = null;
        onIssue(
          {
            row: rowNumber,
            field: column.key,
            column: column.key,
            ...(column.letter ? { ref: `${column.letter}${rowNumber}` } : {}),
            code: "TYPE",
            // An excerpt of the value, never all of it (JSE-58).
            message: `${column.letter ? `${column.letter}${rowNumber}` : `Row ${rowNumber}`}: ${quoted(String(typeof v === "object" && v !== null && "richText" in v ? pass.richText(v, joined) : v))} is not a ${spec.type}.`,
            severity: "error",
          },
          i,
        );
      }
    }
    return out;
  });
}
