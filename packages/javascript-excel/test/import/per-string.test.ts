// JSE-61: importDataset's type inference and conversion work once per distinct cell text, not once
// per cell, and both consult the abort signal every 4,096 cells. Before, one shared string of
// 1,048,576 spaces in 100,000 rows of one column took 106 s with the event loop blocked, and
// AbortSignal.timeout(200) had no effect.
import { describe, expect, it } from "vitest";
import { coerceColumns, importDataset, inferColumnTypes, type ColumnType } from "../../src/import";
import type { ImportLocale } from "../../src/internal/import/header";
import { __importCounters, coerceInto, inferDetailed, type DatasetLike, type ImportIssue, type InferredColumn } from "../../src/internal/import/types";
import { build } from "../read/build";
import { applyMappingDetailed, mapColumns, type ImportSchema } from "../../src/internal/import/mapping";
import * as oracleMapping from "./oracle-mapping-2.6.0";
import * as oracle from "./oracle-types-2.6.0";

const MI = 1_048_576;
// These shapes repeat a 1 Mi string in every row, which maxTotalTextLength (JSE-63) refuses at its
// default; the tests below measure the per-text work, so they turn the budget off.
const NO_TEXT_BUDGET = { maxTotalTextLength: Number.POSITIVE_INFINITY };

/** One shared string `text` as the only cell of `rows` data rows under the header "a". */
function oneSharedString(text: string, rows: number): Promise<Uint8Array> {
  const parts = ['<row r="1"><c r="A1" t="s"><v>0</v></c></row>'];
  for (let r = 2; r <= rows + 1; r++) parts.push(`<row r="${r}"><c r="A${r}" t="s"><v>1</v></c></row>`);
  return build({ sheets: [`<sheetData>${parts.join("")}</sheetData>`], sharedStrings: ["a", text] });
}

function thrown(f: () => unknown): unknown {
  try {
    f();
  } catch (e) {
    return e;
  }
  return undefined;
}

function resetCounters(): void {
  __importCounters.textWork = 0;
  __importCounters.cells = 0;
}

/** A signal whose `aborted` turns true once `__importCounters.cells` reaches `at`. */
function abortAtCell(at: number): { signal: { readonly aborted: boolean }; flippedAt: () => number } {
  return {
    signal: {
      get aborted(): boolean {
        return __importCounters.cells >= at;
      },
    },
    flippedAt: () => at,
  };
}

describe("work once per distinct text (JSE-61)", () => {
  it("one 1 Mi-space shared string in 100,000 rows: one full-text operation per pass", { timeout: 60_000 }, async () => {
    const bytes = await oneSharedString(" ".repeat(MI), 100_000);
    resetCounters();
    const t0 = performance.now();
    const r = await importDataset(bytes, { limits: NO_TEXT_BUDGET });
    const ms = performance.now() - t0;
    // Inference and conversion each look at the text once.
    expect(__importCounters.textWork).toBeLessThanOrEqual(2);
    expect(r.columns).toEqual([{ key: "a", title: "a", letter: "A", type: "empty" }]);
    expect(r.data).toHaveLength(100_000);
    expect(r.data.every((row) => row.a === null)).toBe(true);
    // A generous smoke bound only (2.6.0: 106 s); the counter above is the real test.
    expect(ms).toBeLessThan(10_000);
  });

  it.each<[ColumnType, unknown]>([
    ["number", 12],
    ["string", `${" ".repeat(MI / 2)}12${" ".repeat(MI / 2 - 4)}`],
    ["boolean", undefined],
    ["date", undefined],
    ["day", undefined],
  ])("a padded 1 Mi string forced to %s in 10,000 rows: one full-text operation per pass", { timeout: 60_000 }, async (type, value) => {
    const text = `${" ".repeat(MI / 2)}12${" ".repeat(MI / 2 - 4)}`;
    const bytes = await oneSharedString(text, 10_000);
    resetCounters();
    const r = await importDataset(bytes, { types: { a: type }, maxIssues: 10, limits: NO_TEXT_BUDGET });
    expect(__importCounters.textWork).toBeLessThanOrEqual(2);
    expect(r.data[9_999]!.a).toBe(value === undefined ? null : value);
    if (value === undefined) expect(r.meta.droppedIssues).toBeDefined();
  });

  it("types: 'none' with a required field: the mapping's blank check also works once per text", { timeout: 60_000 }, async () => {
    const bytes = await oneSharedString(" ".repeat(MI), 100_000);
    resetCounters();
    const r = await importDataset(bytes, { types: "none", schema: { fields: { a: { required: true } } }, maxIssues: 10, limits: NO_TEXT_BUDGET });
    // Inference once; no conversion ('none'); the required check once.
    expect(__importCounters.textWork).toBeLessThanOrEqual(3);
    expect(r.data).toHaveLength(100_000);
    expect(r.issues[0]).toMatchObject({ row: 2, field: "a", code: "REQUIRED" });
    expect(r.meta.droppedIssues).toBeDefined();
  });

  it("a rich-text object shared by 100,000 rows of a dataset is joined and classified once per pass", () => {
    const rich = { richText: [{ text: " ".repeat(MI / 2) }, { text: "x" }, { text: " ".repeat(MI / 2) }] };
    const ds: DatasetLike = { columns: [{ key: "a", title: "a", letter: "A" }], data: Array.from({ length: 100_000 }, () => ({ a: rich })) };
    resetCounters();
    expect(inferColumnTypes(ds)).toEqual([{ key: "a", type: "string" }]);
    expect(__importCounters.textWork).toBeLessThanOrEqual(2);
    resetCounters();
    const out = coerceColumns(ds, { a: "string" });
    expect(__importCounters.textWork).toBeLessThanOrEqual(2);
    expect(out.data[99_999]!.a).toBe(`${" ".repeat(MI / 2)}x${" ".repeat(MI / 2)}`);
  });

  it("distinct long texts of one length are each worked on once", () => {
    // Longer than V8 hashes in full, all of one length and differing only at the end.
    const texts = Array.from({ length: 300 }, (_, i) => `${"a".repeat(20_000)}${String(i).padStart(4, "0")}`);
    const ds: DatasetLike = { columns: [{ key: "a", title: "a" }], data: [...texts, ...texts].map((a) => ({ a })) };
    resetCounters();
    expect(inferColumnTypes(ds)).toEqual([{ key: "a", type: "string" }]);
    expect(__importCounters.textWork).toBeLessThanOrEqual(600);
  });

  it("the same text gives each column its own result (the cache is per column)", () => {
    const ds: DatasetLike = {
      columns: [{ key: "n", title: "n" }, { key: "s", title: "s" }, { key: "d", title: "d" }, { key: "e", title: "e" }],
      data: [{ n: " 1 ", s: " 1 ", d: " 1 ", e: " 1 " }, { n: "2", s: "2", d: "2", e: "2" }],
    };
    const out = coerceColumns(ds, { n: "number", s: "string", d: { key: "d", type: "date", dateOrder: "DMY" }, e: "boolean" });
    expect(out.data).toEqual([{ n: 1, s: " 1 ", d: null, e: null }, { n: 2, s: "2", d: null, e: null }]);
    expect(out.issues.map((i) => `${i.code} ${i.field} ${i.row}`)).toEqual(["TYPE d 2", "TYPE e 2", "TYPE d 3", "TYPE e 3"]);
  });

  it("a cached date is a new Date in every cell", () => {
    const ds: DatasetLike = { columns: [{ key: "d", title: "d" }], data: [{ d: "2024-01-15" }, { d: "2024-01-15" }, { d: "2024-01-15" }] };
    const out = coerceColumns(ds, { d: "date" }, { dateZone: "utc" });
    const [a, b, c] = out.data.map((r) => r.d as Date);
    expect(a).toEqual(new Date(Date.UTC(2024, 0, 15)));
    expect(a).not.toBe(b);
    expect(b).not.toBe(c);
    a!.setUTCFullYear(1999);
    expect(b!.getUTCFullYear()).toBe(2024);
  });

  it("a Date that also carries rich text is a date to a date column, as in 2.6.0", () => {
    const v = Object.assign(new Date(Date.UTC(2024, 0, 1)), { richText: [{ text: "2023-05-05" }] });
    const ds: DatasetLike = { columns: [{ key: "a", title: "a" }], data: [{ a: v }, { a: v }] };
    for (const type of ["date", "datetime", "day", "string", "number", "mixed"] as const) {
      expect(coerceColumns(ds, { a: type }, { dateZone: "utc" }), type).toStrictEqual(oracle.coerceColumns(ds, { a: type }, { dateZone: "utc" }));
    }
    expect(coerceColumns(ds, { a: "date" }).data[0]!.a).toBe(v);
    expect(inferColumnTypes(ds)).toStrictEqual(oracle.inferColumnTypes(ds));
  });

  it("whitespace-only rich text is text, plain whitespace is empty, as in 2.6.0", () => {
    const ds: DatasetLike = { columns: [{ key: "a", title: "a" }], data: [{ a: "  " }, { a: { richText: [{ text: "  " }] } }, { a: "  " }] };
    expect(inferColumnTypes(ds)).toEqual(oracle.inferColumnTypes(ds));
    expect(coerceColumns(ds, { a: "number" })).toEqual(oracle.coerceColumns(ds, { a: "number" }));
    expect(coerceColumns(ds, { a: "string" })).toEqual(oracle.coerceColumns(ds, { a: "string" }));
  });
});

describe("abort checks in inference and conversion (JSE-61)", () => {
  const rows = 50_000;
  const ds: DatasetLike = { columns: [{ key: "a", title: "a" }, { key: "b", title: "b" }], data: Array.from({ length: rows }, (_, i) => ({ a: String(i), b: "x" })) };

  it("inferDetailed throws the AbortError within 4,096 cells of the flip", () => {
    for (const at of [1, 4_095, 4_096, 30_000, rows + 7_000]) {
      resetCounters();
      const s = abortAtCell(at);
      expect(thrown(() => inferDetailed(ds, { signal: s.signal }))).toMatchObject({ name: "AbortError" });
      expect(__importCounters.cells - s.flippedAt()!).toBeLessThanOrEqual(4_096);
    }
  });

  it("coerceInto throws the AbortError within 4,096 cells of the flip", () => {
    for (const at of [1, 4_096, 30_000, 2 * rows + 9_000]) {
      resetCounters();
      const s = abortAtCell(at);
      expect(thrown(() => coerceInto(ds, { a: "number", b: "string" }, { signal: s.signal }, () => {}))).toMatchObject({ name: "AbortError" });
      expect(__importCounters.cells - s.flippedAt()!).toBeLessThanOrEqual(4_096);
    }
  });

  it("a signal flipped after k reads of `aborted` stops inference", () => {
    let reads = 0;
    const signal = { get aborted(): boolean { return ++reads > 3; } };
    resetCounters();
    expect(thrown(() => inferDetailed(ds, { signal }))).toMatchObject({ name: "AbortError" });
    expect(__importCounters.cells).toBeLessThanOrEqual(4 * 4_096);
  });

  it("the signal's reason is what is thrown", () => {
    const reason = new Error("stop");
    expect(thrown(() => coerceInto(ds, { a: "number" }, { signal: { aborted: true, reason } }, () => {}))).toBe(reason);
  });

  it("importDataset passes its signal to both passes", async () => {
    const csv = `a,b\n${Array.from({ length: rows }, (_, i) => `${i},x`).join("\n")}`;
    // Where inference ends and the import ends, counted: inference also visits distinct texts, so
    // its count is measured on the same values, not assumed. Conversion is the last pass here.
    resetCounters();
    inferDetailed({ columns: ds.columns, data: Array.from({ length: rows }, (_, i) => ({ a: String(i), b: "x" })) }, { locale: {}, dateZone: "local", convertText: true });
    const inference = __importCounters.cells;
    resetCounters();
    await importDataset(csv);
    const total = __importCounters.cells;
    expect(total - inference).toBeGreaterThan(4 * 4_096 + 5_000);
    // Once in inference, once in conversion (more than 4,096 cells before its end).
    for (const at of [inference - 5_000, inference + 5_000]) {
      resetCounters();
      const s = abortAtCell(at);
      await expect(importDataset(csv, { signal: s.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(__importCounters.cells - s.flippedAt()).toBeLessThanOrEqual(4_096);
    }
  });

  it("the mapping's required check throws the AbortError within 4,096 cells of the flip", () => {
    const schema: ImportSchema = { fields: { x: { aliases: ["a"], required: true }, y: { aliases: ["b"], required: true } } };
    const { mapping } = mapColumns(ds.columns, schema);
    for (const at of [1, 4_096, 30_000, 3 * rows + 5_000]) {
      resetCounters();
      const s = abortAtCell(at);
      expect(thrown(() => applyMappingDetailed(ds, mapping, schema, () => {}, { signal: s.signal }))).toMatchObject({ name: "AbortError" });
      expect(__importCounters.cells - s.flippedAt()).toBeLessThanOrEqual(4_096);
    }
  });

  it("importDataset passes its signal to the mapping", async () => {
    const csv = `a,b\n${Array.from({ length: rows }, (_, i) => `${i},x`).join("\n")}`;
    // types: 'none' with no forced type: inference 2 * rows cells plus its texts, conversion copies
    // 2 * rows; the mapping comes after both.
    resetCounters();
    await importDataset(csv, { types: "none", schema: { fields: { a: { required: true } } } });
    const before = __importCounters.cells;
    resetCounters();
    const s = abortAtCell(before - 10_000); // inside the mapping (2 * rows cells), more than 4,096 before its end
    await expect(importDataset(csv, { types: "none", schema: { fields: { a: { required: true } } }, signal: s.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(__importCounters.cells - s.flippedAt()).toBeLessThanOrEqual(4_096);
  });

  it("the 1 Mi-space reproducer at the default limits is refused by maxTotalTextLength before inference (JSE-63)", { timeout: 60_000 }, async () => {
    const bytes = await oneSharedString(" ".repeat(MI), 100_000);
    resetCounters();
    const t0 = performance.now();
    await expect(importDataset(bytes)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", details: { limit: "maxTotalTextLength", max: 256 * MI } });
    // Refused while reading, at the 258th cell: no cell reached inference.
    expect(__importCounters.cells).toBe(0);
    expect(performance.now() - t0).toBeLessThan(10_000);
  });

  it("the 1 Mi-space reproducer honours a signal that is already aborted at inference", { timeout: 60_000 }, async () => {
    const bytes = await oneSharedString(" ".repeat(MI), 100_000);
    resetCounters();
    const s = abortAtCell(1);
    await expect(importDataset(bytes, { signal: s.signal, limits: NO_TEXT_BUDGET })).rejects.toMatchObject({ name: "AbortError" });
    expect(__importCounters.cells).toBeLessThanOrEqual(4_096);
  });
});

// ---------------------------------------------------------------------------------------------
// Differential: the cached passes against the 2.6.0 code (oracle-types-2.6.0.ts) on seeded data.

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x1_0000_0000;
  };
}

const LOCALES: Record<string, ImportLocale> = {
  en: {},
  at: { decimal: ",", group: ".", dateOrder: "DMY" },
  dmy: { dateOrder: "DMY", twoDigitYearPivot: 30 },
  pivot: { decimal: ",", group: " ", twoDigitYearPivot: 50 },
};

const TEXTS = [
  "", " ", "   ", "\t", "abc", " x ", "1", " 1 ", "12", "1.5", "1,5", "1.234,5", "1,234.5", "1 234,5", "-3", "+4", "007", "1e3",
  "TRUE", "false", " True ", "yes", "2024-01-15", " 2024-01-15 ", "2024-01-15T10:30:00", "2024-01-15T10:30:00Z", "2024-01-15T23:30:00-05:00",
  "2024-02-30", "15/01/2024", "01/15/2024", "05/06/2024", "15.01.2024", "1.3.26", "31.10.26", "1-2-2024 13:45:10", "2024.01.15",
  "26.10.31", "13/13/2024", "0099-03-04", "1899-12-31", "10:30", "N/A", "-", "  12  ",
];
const LONG = [
  // Cached in a Map (65 to 8,192 characters) ...
  `${" ".repeat(100)}12${" ".repeat(10)}`,
  `${" ".repeat(70)}1,5`,
  `${" ".repeat(60)}TRUE${" ".repeat(60)}`,
  `  2024-01-15${" ".repeat(80)}`,
  `${" ".repeat(80)}15/01/2024`,
  "x".repeat(70),
  " ".repeat(200),
  // ... and by length (longer).
  `${" ".repeat(9_000)}12${" ".repeat(9_000)}`,
  `${" ".repeat(20_000)}TRUE`,
  `${" ".repeat(17_000)}2024-01-15${" ".repeat(17_000)}`,
  `${"b".repeat(20_000)}1`,
  `${"b".repeat(20_000)}2`,
  " ".repeat(17_000),
];

/** Rich-text objects shared by many cells, as a shared string is: long and short, blank and not. */
const SHARED_RICH = [
  { richText: [{ text: " ".repeat(100) }, { text: "12" }] },
  { richText: [{ text: LONG[0]! }] },
  { richText: [{ text: "TRUE" }] },
  { richText: [{ text: " ".repeat(17_000) }] },
];

function value(r: () => number, kind: number): unknown {
  const x = r();
  if (kind === 0) {
    // A text column: mostly texts of one shape, so some columns infer a type.
    return TEXTS[Math.floor(x * TEXTS.length)];
  }
  if (x < 0.35) return TEXTS[Math.floor(r() * TEXTS.length)];
  if (x < 0.42) return LONG[Math.floor(r() * LONG.length)];
  if (x < 0.46) return { richText: [{ text: TEXTS[Math.floor(r() * TEXTS.length)]! }, { text: r() < 0.5 ? "" : " " }] };
  // Long rich text, its text equal to a long plain text of the pool (one cache entry for both).
  if (x < 0.48) return { richText: [{ text: LONG[Math.floor(r() * LONG.length)]! }] };
  if (x < 0.5) return SHARED_RICH[Math.floor(r() * SHARED_RICH.length)];
  if (x < 0.58) return Math.round(r() * 2000 - 1000) / 4;
  if (x < 0.63) return r() < 0.5;
  if (x < 0.7) return new Date(Date.UTC(1899 + Math.floor(r() * 200), Math.floor(r() * 12), 1 + Math.floor(r() * 28), r() < 0.5 ? 0 : 13));
  if (x < 0.72) return new Date(Date.UTC(1899, 11, 31, 10, 30));
  if (x < 0.76) return { error: "#N/A" };
  if (x < 0.8) return null;
  if (x < 0.83) return undefined;
  if (x < 0.85) return { other: 1 };
  return TEXTS[Math.floor(r() * TEXTS.length)];
}

/** Columns of one family each: numbers as text, dates as text, a free mix, … so all types get inferred. */
const FAMILIES: string[][] = [
  ["1", " 1 ", "12", "1.5", "-3", "+4", "", "  ", `${" ".repeat(100)}12${" ".repeat(10)}`, " ".repeat(200)],
  ["1,5", "1.234,5", "12", "", "1 234,5"],
  ["TRUE", "false", " True ", "", `${" ".repeat(60)}TRUE${" ".repeat(60)}`],
  ["2024-01-15", " 2024-01-15 ", "2024-01-15T10:30:00", "2024-01-15T23:30:00-05:00", "", `  2024-01-15${" ".repeat(80)}`],
  ["15/01/2024", "05/06/2024", "01/02/2024", "", `${" ".repeat(80)}15/01/2024`],
  ["1.3.26", "31.10.26", "15.01.2024", ""],
  ["01/15/2024", "05/06/2024", ""],
];

function dataset(seed: number): DatasetLike {
  const r = rng(seed);
  const cols = 1 + Math.floor(r() * 4);
  const rows = Math.floor(r() * 24);
  const columns = Array.from({ length: cols }, (_, i) => ({ key: `c${i}`, title: `c${i}`, ...(r() < 0.7 ? { letter: String.fromCharCode(65 + i) } : {}) }));
  const shape = columns.map(() => Math.floor(r() * (FAMILIES.length + 2)));
  const data = Array.from({ length: rows }, () => {
    const row: Record<string, unknown> = {};
    columns.forEach((c, i) => {
      const f = shape[i]!;
      if (f < FAMILIES.length) row[c.key] = r() < 0.9 ? FAMILIES[f]![Math.floor(r() * FAMILIES[f]!.length)] : value(r, 1);
      else row[c.key] = value(r, f - FAMILIES.length);
    });
    return row;
  });
  return { columns, data, ...(r() < 0.5 ? { rowNumbers: data.map((_, i) => 5 + 2 * i) } : {}) };
}

const FORCED: ColumnType[] = ["string", "number", "boolean", "date", "datetime", "day", "mixed", "empty"];

function both(ds: DatasetLike, plan: Record<string, ColumnType | InferredColumn>, opts: { locale: ImportLocale; dateZone: "local" | "utc" }) {
  const got: Array<[ImportIssue, number]> = [];
  const want: Array<[ImportIssue, number]> = [];
  const a = coerceInto(ds, plan, opts, (i, n) => got.push([i, n]));
  const b = oracle.coerceInto(ds, plan, opts, (i, n) => want.push([i, n]));
  return { got: { data: a, issues: got }, want: { data: b, issues: want } };
}

describe("differential against 2.6.0 (JSE-61)", () => {
  it("5,000 seeded datasets × locales × zones: equal types, data and issues", { timeout: 120_000 }, () => {
    let compared = 0;
    for (let seed = 1; seed <= 5_000; seed++) {
      const ds = dataset(seed);
      const r = rng(seed * 7919);
      for (const [name, locale] of Object.entries(LOCALES)) {
        for (const dateZone of ["utc", "local"] as const) {
          const opts = { locale, dateZone };
          const ctx = `seed ${seed} ${name} ${dateZone}`;
          for (const convertText of [true, false]) {
            expect(inferDetailed(ds, { ...opts, convertText }), ctx).toStrictEqual(oracle.inferDetailed(ds, { ...opts, convertText }));
          }
          // The inferred plan, as importDataset builds it.
          const inferred = oracle.inferDetailed(ds, opts);
          const plan = Object.fromEntries(inferred.map((c) => [c.key, c.dateOrder ? { key: c.key, type: c.type, dateOrder: c.dateOrder } : c.type]));
          const x = both(ds, plan, opts);
          expect(x.got, ctx).toStrictEqual(x.want);
          // A forced type on every column.
          const forced = Object.fromEntries(ds.columns.map((c) => [c.key, FORCED[Math.floor(r() * FORCED.length)]!]));
          const y = both(ds, forced, opts);
          expect(y.got, `${ctx} ${JSON.stringify(forced)}`).toStrictEqual(y.want);
          // The required-field check of a mapping, on the unconverted values (types: 'none').
          const schema: ImportSchema = { fields: Object.fromEntries(ds.columns.map((c, i) => [`f${i}`, { aliases: [c.title], required: r() < 0.6 }])) };
          const { mapping } = mapColumns(ds.columns, schema);
          const gotIssues: Array<[ImportIssue, number]> = [];
          const wantIssues: Array<[ImportIssue, number]> = [];
          const { sources: _a, ...gotMapped } = applyMappingDetailed(ds, mapping, schema, (i, n) => gotIssues.push([i, n]));
          const { sources: _b, ...wantMapped } = oracleMapping.applyMappingDetailed(ds, mapping, schema, (i, n) => wantIssues.push([i, n]));
          expect({ ...gotMapped, issues: gotIssues }, `${ctx} mapping`).toStrictEqual({ ...wantMapped, issues: wantIssues });
          compared++;
        }
      }
    }
    expect(compared).toBe(5_000 * 8);
  });
});
