// The type inference and coercion of javascript-excel 2.6.0 (src/internal/import/types.ts at
// e9fd6f2), verbatim apart from the import paths: the oracle the JSE-61 caches are compared with
// (test/import/per-string.test.ts). Not used by the library.

/**
 * Column type inference and coercion for javascript-excel/import
 * (docs/api.md §5.6, "Type rules"). All-or-nothing per column.
 */

import { quoted } from "../../src/internal/excerpt";
import { isoDate } from "../../src/internal/iso-date";
import type { ImportLocale } from "../../src/internal/import/header";
import { checkTwoDigitYearPivot, dateFromParts, dateParts, parseBoolean, parseDate, parseNumber, type DateOrder } from "../../src/internal/import/parse";
import { parseIsoDate } from "../../src/internal/csv/infer";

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

interface DetailedTypeOptions extends TypeOptions {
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
function dateOrderOf(texts: string[], requested: ImportLocale["dateOrder"], pivot: number | undefined): { order?: DateOrder; ambiguous: boolean } {
  if (requested && requested !== "auto") return { order: requested, ambiguous: false };
  let ymd = 0, dmy = 0, mdy = 0, any = 0, twoDigit = 0;
  for (const t of texts) {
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

function inferOne(key: string, values: unknown[], locale: ImportLocale, zone: "local" | "utc", convertText: boolean): Inference {
  const present = values.filter((v) => !isEmpty(v) && !(v && typeof v === "object" && "error" in v));
  if (present.length === 0) return { key, type: "empty", ambiguousDates: false };
  const texts: string[] = [];
  let nums = 0, bools = 0, dates = 0, others = 0, timed = false;
  for (const v of present) {
    const t = textOf(v);
    if (t !== undefined) texts.push(t);
    else if (typeof v === "number") nums++;
    else if (typeof v === "boolean") bools++;
    else if (v instanceof Date) {
      dates++;
      if (hasTime(v, zone)) timed = true;
    } else others++;
  }
  if (others > 0) return { key, type: "mixed", ambiguousDates: false };
  const typedKinds = (nums ? 1 : 0) + (bools ? 1 : 0) + (dates ? 1 : 0);
  if (typedKinds > 1) return { key, type: "mixed", ambiguousDates: false };
  const no = numberOptions(locale);
  // Which types can every text value take?
  const textNumbers = texts.length > 0 && texts.every((t) => parseNumber(t, no) !== undefined);
  const textBools = texts.length > 0 && texts.every((t) => parseBoolean(t) !== undefined);
  const pivot = locale.twoDigitYearPivot;
  const { order, ambiguous } = dateOrderOf(texts, locale.dateOrder, pivot);
  let textDates = false;
  let textTimed = false;
  if (texts.length > 0 && !textNumbers) {
    textDates = texts.every((t) => {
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
    const looksLikeDates = ambiguous && texts.every((t) => dateParts(t, pivot !== undefined) !== undefined || (t.trim().length >= 10 && parseIsoDate(t.trim(), zone)));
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
  return dataset.columns.map(({ key }) => inferOne(key, dataset.data.map((row) => row[key]), locale, zone, convertText));
}

/** Converts one value to `type`; undefined when it can't be. */
function convert(v: unknown, col: InferredColumn, locale: ImportLocale, zone: "local" | "utc"): { ok: true; value: unknown } | { ok: false } {
  if (isEmpty(v)) return { ok: true, value: null };
  // Error cells kept with errorCells: 'keep' pass through whatever the column's type.
  if (col.type !== "string" && typeof v === "object" && v !== null && !(v instanceof Date) && "error" in v) return { ok: true, value: v };
  const t = textOf(v);
  switch (col.type) {
    case "string":
      if (t !== undefined) return { ok: true, value: t };
      if (v instanceof Date) return { ok: true, value: isoDate(v, zone) };
      if (typeof v === "object" && v && "error" in v) return { ok: true, value: (v as { error: string }).error };
      return { ok: true, value: String(v) };
    case "number": {
      if (typeof v === "number") return { ok: true, value: v };
      const n = t === undefined ? undefined : parseNumber(t, numberOptions(locale));
      return n === undefined ? { ok: false } : { ok: true, value: n };
    }
    case "boolean": {
      if (typeof v === "boolean") return { ok: true, value: v };
      const b = t === undefined ? undefined : parseBoolean(t);
      return b === undefined ? { ok: false } : { ok: true, value: b };
    }
    case "date":
    case "datetime":
    case "day": {
      let d: Date | undefined;
      if (v instanceof Date) d = v;
      else if (t !== undefined) {
        // 'day': ISO text with an offset is the day as written, not the day of the instant in dateZone (JSE-69).
        if (col.type === "day") d = isoDayAsWritten(t, zone);
        if (d === undefined) {
          const order = col.dateOrder ?? (locale.dateOrder && locale.dateOrder !== "auto" ? locale.dateOrder : undefined);
          d = order ? textToDate(t, order, zone, locale.twoDigitYearPivot) : parseDate(t, { zone });
        }
      }
      if (d === undefined) return { ok: false };
      if (col.type !== "day") return { ok: true, value: d };
      // A time-only cell (Excel's day 0) has no day. Text such as "1899-12-31" does.
      if (v instanceof Date && isExcelDayZero(v, zone)) return { ok: false };
      return { ok: true, value: startOfDay(d, zone) };
    }
    default:
      return { ok: true, value: v };
  }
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
  options: TypeOptions,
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
    .filter((x): x is { column: DatasetLike["columns"][number]; spec: InferredColumn } => x !== undefined);
  return dataset.data.map((row, i) => {
    const out = Object.create(null) as Record<string, unknown>;
    for (const k of Object.keys(row)) out[k] = row[k];
    for (const { column, spec } of plan) {
      const r = convert(row[column.key], spec, locale, zone);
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
            message: `${column.letter ? `${column.letter}${rowNumber}` : `Row ${rowNumber}`}: ${quoted(String(textOf(row[column.key]) ?? row[column.key]))} is not a ${spec.type}.`,
            severity: "error",
          },
          i,
        );
      }
    }
    return out;
  });
}
