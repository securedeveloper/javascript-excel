// JSE-99: generated worksheets with random autoFilter children (valid forms, unknown elements, missing,
// out-of-range and duplicate colIds, over-long lists and values, elements in the wrong parent). For each:
// - sheet.autoFilterState, when present, is in the accepted form (checked by `validate` below);
// - everything else in the read result equals the result for the same sheet with the children stripped;
// - inspect accepts or refuses as read does, with the same error.
// AUTOFILTER_FUZZ_CASES sets the count (default 300; the plan's budget of 1,000 is run separately).
import { describe, expect, it } from "vitest";
import { LimitError } from "../../src/errors";
import type { AutoFilterState } from "../../src/model";
import { inspect, read, type ReadLimits } from "../../src/read";
import { build } from "./build";

const CASES = Number(process.env["AUTOFILTER_FUZZ_CASES"] ?? 300);
const SEED = 0x5e99;
const MAX_TEXT = 40;

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type Rnd = () => number;
const int = (rnd: Rnd, n: number) => Math.floor(rnd() * n);
const pick = <T>(rnd: Rnd, xs: readonly T[]): T => xs[int(rnd, xs.length)]!;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const letters = (c: number): string => (c < 26 ? String.fromCharCode(65 + c) : letters(Math.floor(c / 26) - 1) + String.fromCharCode(65 + (c % 26)));

const OPERATORS = ["equal", "notEqual", "greaterThan", "greaterThanOrEqual", "lessThan", "lessThanOrEqual"] as const;
const DYNAMIC = ["null", "aboveAverage", "belowAverage", "tomorrow", "today", "yesterday", "nextWeek", "thisWeek", "lastWeek", "nextMonth", "thisMonth", "lastMonth", "nextQuarter", "thisQuarter", "lastQuarter", "nextYear", "thisYear", "lastYear", "yearToDate", "Q1", "Q2", "Q3", "Q4", "M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9", "M10", "M11", "M12"];

interface Range {
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}

/** One generated sheet: the autoFilter range, its children, and whether a value is past MAX_TEXT. */
interface Gen {
  ref: string;
  range: Range;
  children: string;
  longValue: boolean;
}

function generate(rnd: Rnd): Gen {
  const c0 = int(rnd, 6);
  const r0 = int(rnd, 4);
  const range = { r0, c0, r1: r0 + 1 + int(rnd, 8), c1: c0 + int(rnd, 6) };
  const width = range.c1 - range.c0 + 1;
  const ref = `${letters(range.c0)}${range.r0 + 1}:${letters(range.c1)}${range.r1 + 1}`;
  let longValue = false;
  const usedIds: number[] = [];

  const value = (): string => {
    const r = rnd();
    if (r < 0.04) {
      longValue = true;
      return "L".repeat(MAX_TEXT + 1 + int(rnd, 20));
    }
    if (r < 0.1) return "";
    const alphabet = ["a", "B", "7", " ", "&", "<", ">", '"', "'", "_x0041_", "\u00e9", "\u263a", "*", "?"];
    let s = "";
    for (let i = 0, n = 1 + int(rnd, 6); i < n; i++) s += pick(rnd, alphabet);
    return s;
  };
  const colId = (): string => {
    const r = rnd();
    if (r < 0.6) {
      const id = int(rnd, width);
      usedIds.push(id);
      return ` colId="${id}"`;
    }
    if (r < 0.7 && usedIds.length) return ` colId="${pick(rnd, usedIds)}"`; // duplicate
    if (r < 0.75) return "";
    if (r < 0.82) return ` colId="${width + int(rnd, 5)}"`;
    return ` colId="${pick(rnd, ["-1", "0.5", "x", "", "1e0", " 1", "99999999999"])}"`;
  };
  const dateItem = (): string => {
    const r = rnd();
    if (r < 0.3) return `<dateGroupItem year="${1990 + int(rnd, 40)}" dateTimeGrouping="year"/>`;
    if (r < 0.55) return `<dateGroupItem year="${1990 + int(rnd, 40)}" month="${1 + int(rnd, 12)}" dateTimeGrouping="month"/>`;
    if (r < 0.8) return `<dateGroupItem year="${1990 + int(rnd, 40)}" month="${1 + int(rnd, 12)}" day="${1 + int(rnd, 31)}" dateTimeGrouping="day"/>`;
    if (r < 0.9) return `<dateGroupItem year="2024" month="1" day="1" hour="3" dateTimeGrouping="${pick(rnd, ["hour", "minute", "second"])}"/>`;
    return pick(rnd, [`<dateGroupItem year="2024"/>`, `<dateGroupItem month="1" dateTimeGrouping="month"/>`, `<dateGroupItem year="2024" month="13" dateTimeGrouping="month"/>`, `<dateGroupItem year="0" dateTimeGrouping="year"/>`]);
  };
  const misplaced = (): string => pick(rnd, [`<foo/>`, `<foo><filter val="a"/></foo>`, `<filter val="${esc(value())}"/>`, `<customFilter val="1"/>`, `<sortCondition ref="${letters(range.c0)}${range.r0 + 1}"/>`, `<dateGroupItem year="2024" dateTimeGrouping="year"/>`, `<extLst><ext uri="{x}"/></extLst>`]);
  const criterion = (): string => {
    const r = rnd();
    if (r < 0.35) {
      const items: string[] = [];
      if (rnd() < 0.015) {
        for (let i = 0; i < 10_001; i++) items.push(`<filter val="v${i}"/>`);
      } else {
        for (let i = 0, n = int(rnd, 6); i < n; i++) {
          const k = rnd();
          items.push(k < 0.6 ? `<filter val="${esc(value())}"/>` : k < 0.9 ? dateItem() : k < 0.95 ? `<filter/>` : misplaced());
        }
      }
      const blank = rnd() < 0.3 ? ` blank="${pick(rnd, ["1", "0", "true", "false"])}"` : "";
      const cal = rnd() < 0.05 ? ` calendarType="${pick(rnd, ["none", "gregorian", "japan", "hijri"])}"` : "";
      return items.length || rnd() < 0.5 ? `<filters${blank}${cal}>${items.join("")}</filters>` : `<filters${blank}${cal}/>`;
    }
    if (r < 0.55) {
      const conds: string[] = [];
      for (let i = 0, n = int(rnd, 4); i < n; i++) {
        const op = rnd() < 0.9 ? (rnd() < 0.2 ? "" : ` operator="${pick(rnd, OPERATORS)}"`) : ` operator="contains"`;
        const val = rnd() < 0.95 ? ` val="${esc(value())}"` : "";
        conds.push(rnd() < 0.95 ? `<customFilter${op}${val}/>` : misplaced());
      }
      const and = rnd() < 0.5 ? ` and="${pick(rnd, ["1", "0", "true"])}"` : "";
      return `<customFilters${and}>${conds.join("")}</customFilters>`;
    }
    if (r < 0.65) {
      const val = rnd() < 0.9 ? ` val="${pick(rnd, ["10", "5", "2.5", "0", "ten", "-1"])}"` : "";
      const top = rnd() < 0.5 ? ` top="${pick(rnd, ["0", "1"])}"` : "";
      const pct = rnd() < 0.5 ? ` percent="${pick(rnd, ["0", "1"])}"` : "";
      return rnd() < 0.9 ? `<top10${top}${pct}${val}/>` : `<top10${val}>${misplaced()}</top10>`;
    }
    if (r < 0.75) return `<dynamicFilter type="${rnd() < 0.85 ? pick(rnd, DYNAMIC) : pick(rnd, ["nextDecade", "", "today "])}"/>`;
    if (r < 0.82) return pick(rnd, [`<colorFilter dxfId="0"/>`, `<iconFilter iconSet="3Arrows" iconId="1"/>`]);
    if (r < 0.9) return misplaced();
    return `<filterColumn colId="0"><filters><filter val="n"/></filters></filterColumn>`; // nested
  };
  const sortRef = (): string => {
    const r = rnd();
    const c = range.c0 + int(rnd, width);
    if (r < 0.7) return `${letters(c)}${range.r0 + 2}:${letters(c)}${range.r1 + 1}`;
    if (r < 0.8) return `${letters(range.c1 + 1)}${range.r0 + 1}:${letters(range.c1 + 1)}${range.r1 + 1}`;
    if (r < 0.9) return `${letters(range.c0)}${range.r0 + 1}:${letters(range.c1 + 1)}${range.r1 + 1}`;
    return pick(rnd, ["A:A", "", `${letters(c)}${range.r1 + 5}`, "$" + letters(c) + "$" + (range.r0 + 1)]);
  };
  const sortState = (): string => {
    const conds: string[] = [];
    const n = rnd() < 0.03 ? 65 : int(rnd, 5);
    for (let i = 0; i < n; i++) {
      const k = rnd();
      if (k < 0.9) conds.push(`<sortCondition${rnd() < 0.4 ? ` descending="${pick(rnd, ["1", "0", "true"])}"` : ""}${rnd() < 0.05 ? ` sortBy="${pick(rnd, ["value", "cellColor", "icon"])}"` : ""} ref="${sortRef()}"/>`);
      else conds.push(misplaced());
    }
    const cs = rnd() < 0.05 ? ` columnSort="1"` : "";
    return `<sortState${cs} ref="${ref}">${conds.join("")}</sortState>`;
  };

  const parts: string[] = [];
  for (let i = 0, n = int(rnd, 7); i < n; i++) {
    const r = rnd();
    if (r < 0.65) {
      const id = colId();
      const btn = rnd() < 0.2 ? ` hiddenButton="1"` : "";
      const crits: string[] = [];
      const m = rnd() < 0.15 ? 0 : rnd() < 0.85 ? 1 : 2;
      for (let j = 0; j < m; j++) crits.push(criterion());
      parts.push(crits.length ? `<filterColumn${id}${btn}>${crits.join("")}</filterColumn>` : `<filterColumn${id}${btn}/>`);
    } else if (r < 0.85) parts.push(sortState());
    else parts.push(misplaced());
  }
  return { ref, range, children: parts.join(""), longValue };
}

/** Throws unless `s` is in the accepted form for `range`. */
function validate(s: AutoFilterState, range: Range): void {
  const fail = (m: string): never => {
    throw new Error(`not in the accepted form: ${m}: ${JSON.stringify(s).slice(0, 300)}`);
  };
  const keys = (o: object, allowed: string[], required: string[]) => {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) fail(`unexpected key ${k}`);
    for (const k of required) if (!(k in o)) fail(`missing key ${k}`);
  };
  const str = (v: unknown) => {
    if (typeof v !== "string") fail("value not a string");
    if ((v as string).length > MAX_TEXT) fail("value past maxCellTextLength");
  };
  const posInt = (v: unknown, lo: number, hi: number) => {
    if (!Number.isInteger(v) || (v as number) < lo || (v as number) > hi) fail(`integer ${String(v)} outside ${lo}..${hi}`);
  };
  keys(s, ["columns", "sort"], ["columns"]);
  if (!Array.isArray(s.columns)) fail("columns not an array");
  if (s.columns.length === 0 && !s.sort?.length) fail("present without columns or sort");
  let prev = -1;
  for (const c of s.columns) {
    posInt(c.col, range.c0, range.c1);
    if (c.col <= prev) fail("columns not strictly ascending");
    prev = c.col;
    switch (c.kind) {
      case "values":
        keys(c, ["col", "kind", "values", "blanks", "dates"], ["col", "kind", "values", "blanks"]);
        if (!Array.isArray(c.values) || typeof c.blanks !== "boolean") fail("values form");
        c.values.forEach(str);
        if (c.dates !== undefined) {
          if (!Array.isArray(c.dates) || c.dates.length === 0) fail("dates present but empty");
          for (const d of c.dates) {
            keys(d, ["year", "month", "day"], ["year"]);
            posInt(d.year, 1, 9999);
            if (d.month !== undefined) posInt(d.month, 1, 12);
            if (d.day !== undefined) {
              if (d.month === undefined) fail("day without month");
              posInt(d.day, 1, 31);
            }
          }
        }
        if (c.values.length + (c.dates?.length ?? 0) > 10_000) fail("more than 10,000 values");
        break;
      case "custom":
        keys(c, ["col", "kind", "and", "conditions"], ["col", "kind", "and", "conditions"]);
        if (typeof c.and !== "boolean" || !Array.isArray(c.conditions) || c.conditions.length < 1 || c.conditions.length > 2) fail("custom form");
        for (const k of c.conditions) {
          keys(k, ["operator", "value"], ["operator", "value"]);
          if (!(OPERATORS as readonly string[]).includes(k.operator)) fail("operator");
          str(k.value);
        }
        break;
      case "top10":
        keys(c, ["col", "kind", "top", "percent", "value"], ["col", "kind", "top", "percent", "value"]);
        if (typeof c.top !== "boolean" || typeof c.percent !== "boolean" || !Number.isFinite(c.value)) fail("top10 form");
        break;
      case "dynamic":
        keys(c, ["col", "kind", "type"], ["col", "kind", "type"]);
        if (!DYNAMIC.includes(c.type)) fail("dynamic type");
        break;
      case "other":
        keys(c, ["col", "kind"], ["col", "kind"]);
        break;
      default:
        fail("unknown kind");
    }
  }
  if (s.sort !== undefined) {
    if (!Array.isArray(s.sort) || s.sort.length < 1 || s.sort.length > 64) fail("sort length");
    for (const k of s.sort) {
      keys(k, ["col", "descending"], ["col", "descending"]);
      posInt(k.col, range.c0, range.c1);
      if (typeof k.descending !== "boolean") fail("descending");
    }
  }
}

const BODY = (rows: number) => {
  const out: string[] = [];
  for (let r = 1; r <= rows; r++) out.push(`<row r="${r}"${r % 4 === 0 ? ' hidden="1"' : ""}><c r="A${r}" t="inlineStr"><is><t>r${r}</t></is></c><c r="C${r}"><v>${r}</v></c></row>`);
  return `<sheetData>${out.join("")}</sheetData>`;
};
const AFTER = `<mergeCells count="1"><mergeCell ref="H1:I1"/></mergeCells>`;

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };
async function outcome(p: Promise<unknown>): Promise<Outcome> {
  try {
    return { ok: true, value: await p };
  } catch (error) {
    return { ok: false, error };
  }
}
const errorShape = (e: unknown) => (e instanceof LimitError ? { name: e.name, code: e.code, details: e.details } : e);

describe("autofilter criteria: generated worksheets (JSE-99)", () => {
  it(`${CASES} generated autoFilters (seed ${SEED}): accepted form, everything else as without the children, inspect as read`, async () => {
    const rnd = prng(SEED);
    const tally = { withState: 0, other: 0, sorted: 0, refusedText: 0, refusedItems: 0 };
    for (let i = 0; i < CASES; i++) {
      const g = generate(rnd);
      const limits: Partial<ReadLimits> = { maxCellTextLength: MAX_TEXT, ...(rnd() < 0.15 ? { maxItems: 3 + int(rnd, 20) } : {}) };
      const body = BODY(10);
      const withChildren = await build({ sheets: [`${body}<autoFilter ref="${g.ref}">${g.children}</autoFilter>${AFTER}`] });
      const stripped = await build({ sheets: [`${body}<autoFilter ref="${g.ref}"/>${AFTER}`] });
      const ctx = `case ${i}: <autoFilter ref="${g.ref}">${g.children.slice(0, 400)}`;

      const got = await outcome(read(withChildren, { limits }));
      const bare = await read(stripped, { limits }); // the stripped sheet is always within these limits
      const ins = await outcome(inspect(withChildren, { limits }));
      expect(ins.ok, ctx).toBe(got.ok);
      if (!got.ok) {
        const e = got.error;
        expect(e, ctx).toBeInstanceOf(LimitError);
        const limit = (e as LimitError).details?.["limit"];
        if (limit === "maxCellTextLength") {
          expect(g.longValue, ctx).toBe(true);
          tally.refusedText++;
        } else {
          expect(limit, ctx).toBe("maxItems");
          expect(limits.maxItems, ctx).toBeDefined();
          tally.refusedItems++;
        }
        expect(errorShape(ins.ok ? undefined : ins.error), ctx).toEqual(errorShape(e));
        continue;
      }
      const result = got.value as Awaited<ReturnType<typeof read>>;
      const sheet = result.workbook.sheets[0]!;
      const { autoFilterState, ...rest } = sheet;
      if ("autoFilterState" in sheet) {
        expect(autoFilterState, ctx).toBeDefined();
        validate(autoFilterState!, g.range);
        tally.withState++;
        if (autoFilterState!.columns.some((c) => c.kind === "other")) tally.other++;
        if (autoFilterState!.sort) tally.sorted++;
      }
      expect({ ...result, workbook: { ...result.workbook, sheets: [rest] } }, ctx).toEqual(bare);
    }
    // The generator reaches every outcome (at the default count).
    if (CASES >= 300) {
      expect(tally.withState).toBeGreaterThan(CASES / 4);
      expect(tally.other).toBeGreaterThan(10);
      expect(tally.sorted).toBeGreaterThan(5);
      expect(tally.refusedText).toBeGreaterThan(0);
      expect(tally.refusedItems).toBeGreaterThan(0);
    }
  }, 120_000);
});
