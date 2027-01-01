/**
 * The criteria of a worksheet's own `<autoFilter>` (ECMA-376 §18.3.2) ->
 * `sheet.autoFilterState` (docs/api.md §3.6). Internal.
 *
 * The accepted form is fixed: per `filterColumn`, one of `filters` (values,
 * blanks, date groups of a year, month or day), `customFilters` (one or two
 * conditions with the six comparison operators), `top10` or `dynamicFilter`
 * with a type from the schema's list; and a `sortState` of single-column
 * conditions inside the range. Anything else inside a `filterColumn` makes
 * that column `{ kind: "other" }`, never a partial list; anything else inside
 * the `sortState` drops the sort. Every value, date group, condition, sort
 * condition and column entry counts one item against maxItems when it is
 * taken, and each value's text counts against maxCellTextLength.
 */

import { LimitError } from "../../errors";
import type { AutoFilterColumn, AutoFilterState } from "../../model";
import type { ReadContext } from "./context";
import { bool, num } from "./styles";
import type { XmlAttrs } from "./xml-reader";

/** Values and date groups kept per column, at most (the length of Excel's own list); past it the column is "other". */
export const MAX_FILTER_VALUES = 10_000;
/** Sort conditions kept, at most (Excel's limit); past it the sort is dropped. */
export const MAX_SORT_CONDITIONS = 64;

const OPERATORS = new Set(["equal", "notEqual", "greaterThan", "greaterThanOrEqual", "lessThan", "lessThanOrEqual"]);

/** ST_DynamicFilterType. */
const DYNAMIC_TYPES = new Set([
  "null", "aboveAverage", "belowAverage",
  "tomorrow", "today", "yesterday",
  "nextWeek", "thisWeek", "lastWeek",
  "nextMonth", "thisMonth", "lastMonth",
  "nextQuarter", "thisQuarter", "lastQuarter",
  "nextYear", "thisYear", "lastYear", "yearToDate",
  "Q1", "Q2", "Q3", "Q4",
  "M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9", "M10", "M11", "M12",
]);

/** The range an autofilter covers, zero-based and inclusive. */
export interface FilterRange {
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}

type Condition = { operator: "equal" | "notEqual" | "greaterThan" | "greaterThanOrEqual" | "lessThan" | "lessThanOrEqual"; value: string };
type DateGroup = { year: number; month?: number; day?: number };

/** The column being read: its entry once a criterion has opened, and how many values it has taken. */
interface OpenColumn {
  col: number;
  entry: AutoFilterColumn | undefined;
  taken: number;
}

/** A non-negative decimal integer as written (no sign, fraction, exponent or spaces); undefined otherwise. */
function uint(v: string | undefined): number | undefined {
  if (v === undefined || v.length === 0 || v.length > 9) return undefined;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 48 || c > 57) return undefined;
  }
  return Number(v);
}

export class AutoFilterReader {
  /** Entries by sheet column. */
  private readonly columns = new Map<number, AutoFilterColumn>();
  /** Sheet columns that had a `filterColumn` already (with or without a criterion). */
  private readonly seen = new Set<number>();
  private cur: OpenColumn | undefined;
  /** undefined: no sortState yet; null: dropped; else the conditions taken. */
  private sort: Array<{ col: number; descending: boolean }> | null | undefined;
  private sortCount = 0;

  /**
   * `keep` false (inspect): everything is checked and counted as when it is
   * kept, but no value, condition or sort entry is held.
   */
  constructor(
    private readonly ctx: ReadContext,
    private readonly range: FilterRange,
    private readonly cell: (ref: string) => [number, number] | undefined,
    private readonly keep: boolean,
  ) {}

  /**
   * A start tag inside the autofilter. `depth`: 0 for a child of
   * `autoFilter`; `top`: the name of the child of `autoFilter` it is in
   * (itself at depth 0).
   */
  open(name: string, a: XmlAttrs, empty: boolean, depth: number, top: string | undefined): void {
    if (depth === 0) {
      if (name === "filterColumn") {
        this.cur = this.beginColumn(a);
        if (empty) this.endColumn();
      } else if (name === "sortState") {
        this.beginSort(a);
      }
      return;
    }
    if (top === "filterColumn") {
      if (this.cur) this.inColumn(name, a, depth);
    } else if (top === "sortState") {
      if (depth === 1 && name === "sortCondition") this.sortCondition(a);
      else this.sort = null;
    }
  }

  /** An end tag inside the autofilter, at `depth` as for open(). */
  close(name: string, depth: number): void {
    if (depth === 0 && name === "filterColumn") this.endColumn();
  }

  result(): AutoFilterState | undefined {
    if (!this.keep) return undefined;
    const sort = this.sort ?? undefined;
    if (this.columns.size === 0 && !sort?.length) return undefined;
    const columns = [...this.columns.values()].sort((x, y) => x.col - y.col);
    const state: AutoFilterState = { columns };
    if (sort?.length) state.sort = sort;
    return state;
  }

  // ---------------------------------------------------------------- columns

  private beginColumn(a: XmlAttrs): OpenColumn | undefined {
    const id = uint(a.get("colId"));
    // A filterColumn whose colId is missing, not an integer or past the range is ignored entirely.
    if (id === undefined || id > this.range.c1 - this.range.c0) return undefined;
    const col = this.range.c0 + id;
    if (this.seen.has(col)) {
      // A second filterColumn for the same column: the column is "other", and this element is not read.
      const prev = this.columns.get(col);
      if (prev?.kind !== "other") this.setOther(col, prev !== undefined);
      return undefined;
    }
    this.seen.add(col);
    return { col, entry: undefined, taken: 0 };
  }

  private endColumn(): void {
    const cur = this.cur;
    this.cur = undefined;
    if (cur?.entry?.kind === "custom" && cur.taken === 0) this.other(cur);
  }

  private inColumn(name: string, a: XmlAttrs, depth: number): void {
    const cur = this.cur!;
    const e = cur.entry;
    if (e?.kind === "other") return;
    if (depth === 1) {
      if (e !== undefined) return this.other(cur); // a second criterion
      switch (name) {
        case "filters": {
          const cal = a.get("calendarType");
          if (cal !== undefined && cal !== "none" && cal !== "gregorian") return this.other(cur);
          return this.set(cur, { col: cur.col, kind: "values", values: [], blanks: bool(a.get("blank"), false) });
        }
        case "customFilters":
          return this.set(cur, { col: cur.col, kind: "custom", and: bool(a.get("and"), false), conditions: [] });
        case "top10": {
          const value = num(a.get("val"));
          if (value === undefined) return this.other(cur);
          return this.set(cur, { col: cur.col, kind: "top10", top: bool(a.get("top"), true), percent: bool(a.get("percent"), false), value });
        }
        case "dynamicFilter": {
          const type = a.get("type");
          if (type === undefined || !DYNAMIC_TYPES.has(type)) return this.other(cur);
          return this.set(cur, { col: cur.col, kind: "dynamic", type });
        }
        default:
          return this.other(cur); // colorFilter, iconFilter, extLst, anything unknown
      }
    }
    if (depth > 2 || e === undefined) return this.other(cur);
    // depth 2: a child of the criterion. Without keep, values and conditions are counted, not held.
    if (name === "filter" && e.kind === "values") {
      const val = a.get("val");
      if (val === undefined) return this.other(cur);
      if (!this.room(cur)) return;
      this.takeText(val);
      if (this.keep) e.values.push(val);
      return;
    }
    if (name === "dateGroupItem" && e.kind === "values") {
      const d = dateGroup(a);
      if (!d) return this.other(cur);
      if (!this.room(cur)) return;
      this.ctx.charge(1);
      if (this.keep) (e.dates ??= []).push(d);
      return;
    }
    if (name === "customFilter" && e.kind === "custom") {
      if (cur.taken >= 2) return this.other(cur);
      const op = a.get("operator") ?? "equal";
      const val = a.get("val");
      if (!OPERATORS.has(op) || val === undefined) return this.other(cur);
      cur.taken++;
      this.takeText(val);
      if (this.keep) e.conditions.push({ operator: op as Condition["operator"], value: val });
      return;
    }
    this.other(cur);
  }

  /** Room for one more value or date group in the column; past the cap the column is "other". */
  private room(cur: OpenColumn): boolean {
    if (cur.taken >= MAX_FILTER_VALUES) {
      this.other(cur);
      return false;
    }
    cur.taken++;
    return true;
  }

  /** A value is taken: one item against maxItems, its text against maxCellTextLength (kept as written). */
  private takeText(val: string): void {
    this.ctx.charge(1);
    const max = this.ctx.limits.maxCellTextLength;
    if (val.length > max) {
      throw new LimitError("LIMIT_EXCEEDED", `An autofilter value is longer than maxCellTextLength (${max}) characters.`, {
        details: { limit: "maxCellTextLength", value: max + 1, max },
      });
    }
  }

  /** The column's first criterion: the entry is built, one item. */
  private set(cur: OpenColumn, entry: AutoFilterColumn): void {
    this.ctx.charge(1);
    cur.entry = entry;
    this.columns.set(cur.col, entry);
  }

  private other(cur: OpenColumn): void {
    const had = cur.entry !== undefined;
    cur.entry = this.setOther(cur.col, had);
  }

  /** Makes the column "other"; `had`: it has an entry already (counted when it was built). */
  private setOther(col: number, had: boolean): AutoFilterColumn {
    if (!had) this.ctx.charge(1);
    const entry: AutoFilterColumn = { col, kind: "other" };
    this.columns.set(col, entry);
    return entry;
  }

  // ------------------------------------------------------------------- sort

  private beginSort(a: XmlAttrs): void {
    // A second sortState, or one that sorts left to right, drops the sort.
    if (this.sort !== undefined || bool(a.get("columnSort"), false)) this.sort = null;
    else this.sort = [];
  }

  private sortCondition(a: XmlAttrs): void {
    if (!this.sort) return;
    if (this.sortCount >= MAX_SORT_CONDITIONS) {
      this.sort = null;
      return;
    }
    const by = a.get("sortBy");
    if ((by !== undefined && by !== "value") || a.get("customList") !== undefined) {
      this.sort = null;
      return;
    }
    const col = this.sortColumn(a.get("ref"));
    if (col === undefined) {
      this.sort = null;
      return;
    }
    this.ctx.charge(1);
    this.sortCount++;
    if (this.keep) this.sort.push({ col, descending: bool(a.get("descending"), false) });
  }

  /** The column of a single-column reference inside the range; undefined otherwise. */
  private sortColumn(ref: string | undefined): number | undefined {
    if (ref === undefined) return undefined;
    const bang = ref.lastIndexOf("!");
    const parts = (bang === -1 ? ref : ref.slice(bang + 1)).split(":");
    if (parts.length > 2) return undefined;
    const p = this.cell(parts[0]!);
    const q = parts.length === 2 ? this.cell(parts[1]!) : p;
    if (!p || !q || p[1] !== q[1]) return undefined;
    const { r0, c0, r1, c1 } = this.range;
    const top = Math.min(p[0], q[0]);
    const bottom = Math.max(p[0], q[0]);
    if (p[1] < c0 || p[1] > c1 || top < r0 || bottom > r1) return undefined;
    return p[1];
  }
}

/** A `dateGroupItem` of a year, month or day; undefined for time groupings and anything malformed. */
function dateGroup(a: XmlAttrs): DateGroup | undefined {
  const grouping = a.get("dateTimeGrouping");
  const year = uint(a.get("year"));
  if (year === undefined || year < 1 || year > 9999) return undefined;
  if (grouping === "year") return { year };
  const month = uint(a.get("month"));
  if (month === undefined || month < 1 || month > 12) return undefined;
  if (grouping === "month") return { year, month };
  if (grouping !== "day") return undefined; // hour, minute, second, or unknown
  const day = uint(a.get("day"));
  if (day === undefined || day < 1 || day > 31) return undefined;
  return { year, month, day };
}
