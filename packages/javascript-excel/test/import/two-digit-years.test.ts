// JSE-57: opt-in two-digit years for numeric text dates (locale.twoDigitYearPivot).
import { describe, expect, it } from "vitest";
import { coerceColumns, detectHeader, importDataset, inferColumnTypes, parseDate } from "../../src/import";
import type { CellInput, Sheet } from "../../src/model";
import { toUint8Array } from "../../src/write";

const local = (y: number, m: number, d: number, h = 0, mi = 0, s = 0) => new Date(y, m - 1, d, h, mi, s).getTime();
const ds = (values: Record<string, unknown[]>) => {
  const keys = Object.keys(values);
  const n = Math.max(...keys.map((k) => values[k]!.length));
  return {
    columns: keys.map((key, i) => ({ key, title: key, letter: String.fromCharCode(65 + i) })),
    data: Array.from({ length: n }, (_, r) => Object.fromEntries(keys.map((k) => [k, values[k]![r] ?? null]))),
  };
};
const excel = { twoDigitYearPivot: 30 } as const;

describe("parseDate with twoDigitYearPivot", () => {
  it.each([
    ["31.10.26", "DMY", 30, [2026, 10, 31]],
    ["10/31/26", "MDY", 30, [2026, 10, 31]],
    ["31-10-26", "DMY", 30, [2026, 10, 31]],
    ["1.3.26", "DMY", 30, [2026, 3, 1]],
    ["3/1/26", "MDY", 30, [2026, 3, 1]],
    ["31.12.99", "DMY", 30, [1999, 12, 31]],
    ["01.01.00", "DMY", 30, [2000, 1, 1]],
    // Excel's rule (pivot 30): 00-29 -> 20xx, 30-99 -> 19xx.
    ["01.01.29", "DMY", 30, [2029, 1, 1]],
    ["01.01.30", "DMY", 30, [1930, 1, 1]],
    // A custom pivot.
    ["01.01.49", "DMY", 50, [2049, 1, 1]],
    ["01.01.50", "DMY", 50, [1950, 1, 1]],
    // 0: every two-digit year is 19xx; 100: every one is 20xx.
    ["01.01.00", "DMY", 0, [1900, 1, 1]],
    ["01.01.99", "DMY", 100, [2099, 1, 1]],
    // Four-digit years are unchanged by the option.
    ["15.01.2024", "DMY", 30, [2024, 1, 15]],
    ["01.01.1929", "DMY", 30, [1929, 1, 1]],
    ["2024.01.15", "YMD", 30, [2024, 1, 15]],
  ] as const)("%j %s pivot %i -> %j", (text, order, pivot, [y, m, d]) => {
    expect(parseDate(text, { order, twoDigitYearPivot: pivot })?.getTime()).toBe(local(y, m, d));
  });

  it("keeps the time of day", () => {
    expect(parseDate("31.10.26 13:45", { order: "DMY", twoDigitYearPivot: 30 })?.getTime()).toBe(local(2026, 10, 31, 13, 45));
    expect(parseDate("1.3.26 7:05:09", { order: "DMY", twoDigitYearPivot: 30, zone: "utc" })?.toISOString()).toBe("2026-03-01T07:05:09.000Z");
  });

  it("checks the calendar in the century the pivot gives", () => {
    expect(parseDate("29.02.24", { order: "DMY", twoDigitYearPivot: 30 })?.getTime()).toBe(local(2024, 2, 29));
    expect(parseDate("29.02.00", { order: "DMY", twoDigitYearPivot: 30 })?.getTime()).toBe(local(2000, 2, 29));
    expect(parseDate("29.02.00", { order: "DMY", twoDigitYearPivot: 0 })).toBeUndefined(); // 1900 is not a leap year
  });

  it.each([
    ["31.10.26", { order: "DMY" }], // no pivot: unchanged, not accepted
    ["10/31/26", { order: "MDY" }],
    ["31.10.26", { twoDigitYearPivot: 30 }], // no order
    ["31.02.26", { order: "DMY", twoDigitYearPivot: 30 }],
    ["31.04.26", { order: "DMY", twoDigitYearPivot: 30 }],
    ["13/31/26", { order: "MDY", twoDigitYearPivot: 30 }],
    ["26.10.31", { order: "YMD", twoDigitYearPivot: 30 }], // a two-digit leading year is never accepted
    ["1.3.6", { order: "DMY", twoDigitYearPivot: 30 }], // one-digit year
    ["1.3.026", { order: "DMY", twoDigitYearPivot: 30 }], // three-digit year
    ["31.10/26", { order: "DMY", twoDigitYearPivot: 30 }], // mixed separators
    ["31.10.26 24:00", { order: "DMY", twoDigitYearPivot: 30 }],
    ["31.10.26T10:00", { order: "DMY", twoDigitYearPivot: 30 }],
  ] as const)("%j %j -> undefined", (text, options) => {
    expect(parseDate(text, options as never)).toBeUndefined();
  });

  it("rejects a pivot that is not an integer from 0 to 100", () => {
    for (const p of [-1, 101, 1.5, Number.NaN, Infinity, "30", null]) {
      expect(() => parseDate("1.1.26", { order: "DMY", twoDigitYearPivot: p as never }), String(p)).toThrow(TypeError);
    }
    expect(() => parseDate("1.1.26", { order: "DMY", twoDigitYearPivot: undefined })).not.toThrow();
  });
});

describe("inferColumnTypes and coerceColumns with twoDigitYearPivot", () => {
  it("an explicit DMY or MDY order converts two-digit years; without the pivot the column stays text", () => {
    const d = ds({ dmy: ["31.10.26", "1.3.26", "15.01.2024"], mdy: ["10/31/26", "3/1/99"], dt: ["31.10.26 13:45"] });
    expect(inferColumnTypes(ds({ dmy: ["31.10.26", "1.3.26"] }), { locale: { dateOrder: "DMY" } })).toEqual([{ key: "dmy", type: "string" }]);
    const dmy = inferColumnTypes(ds({ dmy: d.data.map((r) => r["dmy"]) }), { locale: { dateOrder: "DMY", ...excel } });
    expect(dmy).toEqual([{ key: "dmy", type: "date", dateOrder: "DMY" }]);
    const out = coerceColumns(ds({ dmy: ["31.10.26", "1.3.26", "15.01.2024"] }), { dmy: dmy[0]! }, { locale: { dateOrder: "DMY", ...excel } });
    expect(out.issues).toEqual([]);
    expect(out.data.map((r) => (r["dmy"] as Date).getTime())).toEqual([local(2026, 10, 31), local(2026, 3, 1), local(2024, 1, 15)]);
    expect(inferColumnTypes(ds({ mdy: ["10/31/26", "3/1/99"] }), { locale: { dateOrder: "MDY", ...excel } })).toEqual([{ key: "mdy", type: "date", dateOrder: "MDY" }]);
    expect(inferColumnTypes(ds({ dt: ["31.10.26 13:45"] }), { locale: { dateOrder: "DMY", ...excel } })).toEqual([{ key: "dt", type: "datetime", dateOrder: "DMY" }]);
  });

  it("a YMD order does not take two-digit years", () => {
    expect(inferColumnTypes(ds({ d: ["26.10.31"] }), { locale: { dateOrder: "YMD", ...excel } })).toEqual([{ key: "d", type: "string" }]);
  });

  it("an invalid day keeps the column text; a forced date type gives a TYPE issue", () => {
    expect(inferColumnTypes(ds({ d: ["31.10.26", "31.02.26"] }), { locale: { dateOrder: "DMY", ...excel } })).toEqual([{ key: "d", type: "string" }]);
    const out = coerceColumns(ds({ d: ["31.10.26", "31.02.26"] }), { d: "date" }, { locale: { dateOrder: "DMY", ...excel } });
    expect((out.data[0]!["d"] as Date).getTime()).toBe(local(2026, 10, 31));
    expect(out.data[1]!["d"]).toBeNull();
    expect(out.issues.map((i) => [i.code, i.ref])).toEqual([["TYPE", "A3"]]);
  });

  it("a forced date type: without the pivot two-digit years fail as before", () => {
    const out = coerceColumns(ds({ d: ["31.10.26"] }), { d: "date" }, { locale: { dateOrder: "DMY" } });
    expect(out.issues.map((i) => i.code)).toEqual(["TYPE"]);
  });

  it("dateOrder 'auto' does not guess the order of two-digit-year dates", () => {
    // 31.10.26 could be 2026-10-31 (DMY) or 2031-10-26 (YY.MM.DD): the column stays text.
    expect(inferColumnTypes(ds({ d: ["31.10.26", "15.01.25"] }), { locale: excel })).toEqual([{ key: "d", type: "string" }]);
    expect(inferColumnTypes(ds({ d: ["31.10.26", "15.01.2025"] }), { locale: excel })).toEqual([{ key: "d", type: "string" }]);
    // Four-digit years are detected as before.
    expect(inferColumnTypes(ds({ d: ["15/01/2024", "02/03/2024"] }), { locale: excel })).toEqual([{ key: "d", type: "date", dateOrder: "DMY" }]);
  });

  it("numbers stay numbers and dates do not become numbers", () => {
    const locale = { decimal: ",", group: ".", dateOrder: "DMY", ...excel } as const;
    expect(inferColumnTypes(ds({ n: ["1.234", "2.000,5"], d: ["31.10.26", "1.3.26"] }), { locale }).map((c) => c.type)).toEqual(["number", "date"]);
    const en = { decimal: ".", group: ",", dateOrder: "MDY", ...excel } as const;
    expect(inferColumnTypes(ds({ n: ["1.234", "1,234.5"], d: ["10.31.26"] }), { locale: en }).map((c) => c.type)).toEqual(["number", "date"]);
    expect(coerceColumns(ds({ n: ["31.10.26"] }), { n: "number" }, { locale }).issues.map((i) => i.code)).toEqual(["TYPE"]);
  });

  it("rejects an invalid pivot", () => {
    expect(() => inferColumnTypes(ds({ d: ["1.1.26"] }), { locale: { twoDigitYearPivot: 200 } })).toThrow(TypeError);
    expect(() => coerceColumns(ds({ d: ["1.1.26"] }), { d: "date" }, { locale: { twoDigitYearPivot: -5 } })).toThrow(TypeError);
  });
});

describe("importDataset with twoDigitYearPivot", () => {
  const meterCsv = "Zähler;Ablesedatum;Stand\nA1;31.10.26;1.234,5\nA2;1.3.26;2.000\nA3;15.01.2025;12\n";
  const deLocale = { decimal: ",", group: ".", dateOrder: "DMY" } as const;

  it("CSV: a date field with two-digit years converts with the pivot and fails without it", async () => {
    const schema = { fields: { meter: { aliases: ["Zähler"] }, read: { aliases: ["Ablesedatum"], type: "date" as const }, value: { aliases: ["Stand"], type: "number" as const } } };
    const before = await importDataset(meterCsv, { locale: deLocale, schema });
    expect(before.issues.map((i) => [i.code, i.ref])).toEqual([["TYPE", "B2"], ["TYPE", "B3"]]);

    const r = await importDataset(meterCsv, { locale: { ...deLocale, ...excel }, schema });
    expect(r.issues).toEqual([]);
    expect(r.data.map((d) => (d["read"] as Date).getTime())).toEqual([local(2026, 10, 31), local(2026, 3, 1), local(2025, 1, 15)]);
    expect(r.data.map((d) => d["value"])).toEqual([1234.5, 2000, 12]);
  });

  it("CSV: inferred types without a schema", async () => {
    const r = await importDataset("d,n\n10/31/26,1\n3/1/99,2", { locale: { dateOrder: "MDY", ...excel } });
    expect(r.columns.map((c) => c.type)).toEqual(["date", "number"]);
    expect(r.data.map((d) => (d["d"] as Date).getTime())).toEqual([local(2026, 10, 31), local(1999, 3, 1)]);
  });

  it("xlsx text cells convert the same way", async () => {
    const bytes = await toUint8Array({ sheets: [{ name: "S", rows: [["Ablesedatum", "Stand"], ["31.10.26", 1], ["1.3.26 07:30", 2]] }] });
    const r = await importDataset(bytes, { locale: { dateOrder: "DMY", ...excel } });
    expect(r.columns.map((c) => c.type)).toEqual(["datetime", "number"]);
    expect(r.data.map((d) => (d["Ablesedatum"] as Date).getTime())).toEqual([local(2026, 10, 31), local(2026, 3, 1, 7, 30)]);
    const off = await importDataset(bytes, { locale: { dateOrder: "DMY" } });
    expect(off.columns.map((c) => c.type)).toEqual(["string", "number"]);
    expect(off.data[0]!["Ablesedatum"]).toBe("31.10.26");
  });

  it("'auto' with the pivot: the column stays text with one DATE_ORDER_AMBIGUOUS issue", async () => {
    const r = await importDataset("d\n31.10.26\n1.3.26", { locale: excel });
    expect(r.data.map((d) => d["d"])).toEqual(["31.10.26", "1.3.26"]);
    expect(r.issues).toEqual([expect.objectContaining({ code: "DATE_ORDER_AMBIGUOUS", field: "d", row: 0 })]);
    // Without the pivot nothing changes: text, no issue.
    const off = await importDataset("d\n31.10.26\n1.3.26");
    expect(off.data.map((d) => d["d"])).toEqual(["31.10.26", "1.3.26"]);
    expect(off.issues).toEqual([]);
  });

  it("version numbers are not dates: no DATE_ORDER_AMBIGUOUS under 'auto' (review M2)", async () => {
    for (const v of ["10.2.1", "11.12.6", "07-4-5", "1.2.333"]) {
      const r = await importDataset(`Component,Version\nCore,${v}\nUI,10.3.0\nAPI,11.0.2`, { locale: excel });
      expect(r.issues, v).toEqual([]);
      expect(r.columns.map((c) => c.type)).toEqual(["string", "string"]);
    }
    // A real two-digit-year column under 'auto' still gets its one issue.
    const real = await importDataset("Component,Date\nCore,1.3.26\nUI,2.3.26", { locale: excel });
    expect(real.issues).toEqual([expect.objectContaining({ code: "DATE_ORDER_AMBIGUOUS", field: "Date", row: 0 })]);
  });

  it("a forced 'day' field honours the pivot (JSE-54 + JSE-57)", async () => {
    const r = await importDataset("d\n31.10.26 08:15", { types: { d: "day" }, locale: { dateOrder: "DMY", ...excel } });
    expect(r.issues).toEqual([]);
    expect((r.data[0]!["d"] as Date).getTime()).toBe(local(2026, 10, 31));
    const mdy = await importDataset("d\n10/31/26 08:15", { types: { d: "day" }, locale: { dateOrder: "MDY", ...excel }, dateZone: "utc" });
    expect((mdy.data[0]!["d"] as Date).toISOString()).toBe("2026-10-31T00:00:00.000Z");
    const off = await importDataset("d\n31.10.26 08:15", { types: { d: "day" }, locale: { dateOrder: "DMY" } });
    expect(off.issues.map((i) => i.code)).toEqual(["TYPE"]);
  });

  it("validates the pivot", async () => {
    for (const p of [-1, 101, 2.5, "30"]) {
      await expect(importDataset("a\n1", { locale: { twoDigitYearPivot: p as never } }), String(p)).rejects.toThrow(TypeError);
    }
  });
});

describe("detectHeader with twoDigitYearPivot", () => {
  const sheet = (rows: CellInput[][]): Sheet => ({ name: "S", rows });
  it("short two-digit-year dates count as values below a header only with the pivot", () => {
    const s = sheet([["Datum", "Notiz"], ["1.3.26", "a"], ["2.3.26", "b"]]);
    expect(detectHeader(s)).toEqual({ rows: [0], confidence: "low" });
    expect(detectHeader(s, { locale: { dateOrder: "DMY", ...excel } })).toEqual({ rows: [0], confidence: "high" });
  });

  it("a short text counts only as a valid DMY/MDY two-digit-year date (review M1)", () => {
    const s = sheet([["Datum", "Notiz"], ["1.3.26", "a"], ["2.3.26", "b"]]);
    // 'auto' and 'YMD' do not read two-digit years, so these stay text for the header too.
    expect(detectHeader(s, { locale: excel })).toEqual({ rows: [0], confidence: "low" });
    expect(detectHeader(s, { locale: { dateOrder: "YMD", ...excel } })).toEqual({ rows: [0], confidence: "low" });
    // Invalid dates (month 13) and one- or three-digit last parts are text.
    for (const v of ["1.13.26", "10.2.1", "1.2.333", "2/47/7"]) {
      expect(detectHeader(sheet([["Datum", "Notiz"], [v, "a"]]), { locale: { dateOrder: "DMY", ...excel } }), v).toEqual({ rows: [0], confidence: "low" });
    }
  });

  it("a version column does not move the header (review M1)", async () => {
    const csv = "Release,10.2.1\nComponent,Version\nCore,10.2.1\nUI,10.3.0";
    const de = { decimal: ",", group: ".", dateOrder: "DMY" } as const;
    const off = await importDataset(csv, { locale: de });
    const on = await importDataset(csv, { locale: { ...de, ...excel } });
    expect(on.meta.header).toEqual(off.meta.header);
    expect(detectHeader(sheet([["c0"], ["-8562-3"], ["2/47/7"]]), { locale: { dateOrder: "DMY", twoDigitYearPivot: 31 } })).toEqual(
      detectHeader(sheet([["c0"], ["-8562-3"], ["2/47/7"]]), { locale: { dateOrder: "DMY" } }),
    );
  });

  it("rejects an invalid pivot", () => {
    expect(() => detectHeader(sheet([["a"]]), { locale: { twoDigitYearPivot: 101 } })).toThrow(TypeError);
    expect(() => detectHeader(sheet([["a"]]), { locale: { twoDigitYearPivot: 1.5 } })).toThrow(TypeError);
  });
});

describe("property: the pivot only changes two-digit-year dates (seeded)", () => {
  // A small linear congruential generator, so failures reproduce.
  let seed = 0x5eed57;
  const rand = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % n; // the high bits: the low bits of an LCG repeat with a short period
  };
  const digits = (len: number) => Array.from({ length: len }, () => String(rand(10))).join("");
  const text = () => {
    const seps = ["/", ".", "-"];
    const sep = seps[rand(3)]!;
    const parts = [digits(1 + rand(4)), digits(1 + rand(4)), digits(1 + rand(4))];
    let t = rand(10) === 0 ? parts.join(seps[rand(3)]!) : parts.join(sep);
    if (rand(4) === 0) t += ` ${rand(26)}:${digits(2)}${rand(2) ? `:${digits(2)}` : ""}`;
    if (rand(20) === 0) t = ` ${t} `;
    return t;
  };

  it("every other text parses as it does without the option, and a two-digit year as its four-digit expansion", () => {
    let converted = 0;
    for (let i = 0; i < 20000; i++) {
      const t = text();
      const order = (["DMY", "MDY", "YMD"] as const)[rand(3)]!;
      const pivot = rand(101);
      const off = parseDate(t, { order, zone: "utc" });
      const on = parseDate(t, { order, zone: "utc", twoDigitYearPivot: pivot });
      const m = /^\s*(\d+)([./-])(\d+)\2(\d{2})(\s.*)?$/.exec(t);
      const iso = parseDate(t, { zone: "utc" }); // ISO 8601 (4588-04-20) is read first, whatever the options
      if (order !== "YMD" && m && !iso) {
        const yy = +m[4]!;
        const expanded = `${m[1]}${m[2]}${m[3]}${m[2]}${yy < pivot ? 2000 + yy : 1900 + yy}${m[5] ?? ""}`;
        expect(on?.getTime(), `${t} ${order} ${pivot}`).toBe(parseDate(expanded, { order, zone: "utc" })?.getTime());
        if (on && !off) converted++;
      } else {
        expect(on?.getTime(), `${t} ${order} ${pivot}`).toBe(off?.getTime());
      }
    }
    expect(converted).toBeGreaterThan(100); // the generator does reach two-digit-year dates
  });
});

describe("property: building blocks (seeded, review M1 and L2)", () => {
  let seed = 0x57a11;
  const rand = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % n;
  };
  const pick = <T>(a: readonly T[]): T => a[rand(a.length)]!;
  const digits = (len: number) => Array.from({ length: len }, () => String(rand(10))).join("");
  const cell = (): CellInput => {
    const k = rand(10);
    if (k < 5) {
      const t = [digits(1 + rand(4)), digits(1 + rand(4)), digits(1 + rand(4))].join(pick(["/", ".", "-"]));
      return rand(5) === 0 ? `${t} ${rand(24)}:${digits(2)}` : t;
    }
    if (k === 5) return pick(["Name", "Version", "Datum", "x", "1.234", "-8562-3", "TRUE", "2024-01-15", ""]);
    if (k === 6) return rand(1000);
    if (k === 7) return null;
    return digits(1 + rand(6));
  };
  const rowsOf = () => Array.from({ length: 1 + rand(7) }, () => Array.from({ length: 1 + rand(3) }, cell));
  const orders = ["DMY", "MDY", "YMD", "auto", undefined] as const;
  /** The text a DMY/MDY two-digit-year date would have with its four-digit year. */
  const expand = (v: CellInput, order: (typeof orders)[number], pivot: number): CellInput => {
    if (typeof v !== "string" || (order !== "DMY" && order !== "MDY")) return v;
    if (parseDate(v, { zone: "utc" })) return v; // ISO 8601
    const m = /^\s*(\d+)([./-])(\d+)\2(\d{2})(\s.*)?$/.exec(v);
    if (!m || !parseDate(v, { order, zone: "utc", twoDigitYearPivot: pivot })) return v;
    const yy = +m[4]!;
    return `${m[1]}${m[2]}${m[3]}${m[2]}${yy < pivot ? 2000 + yy : 1900 + yy}${m[5] ?? ""}`;
  };

  it("detectHeader with the pivot equals detectHeader on the rows with two-digit-year dates expanded", () => {
    for (let i = 0; i < 5000; i++) {
      const rows = rowsOf();
      const order = pick(orders);
      const pivot = rand(101);
      const base = { decimal: pick([".", ","] as const), group: pick(["", "."] as const), ...(order ? { dateOrder: order } : {}) };
      if (base.decimal === base.group) continue;
      const expanded = rows.map((r) => r.map((v) => expand(v, order, pivot)));
      const s = { name: "S", rows };
      expect(detectHeader(s, { locale: { ...base, twoDigitYearPivot: pivot } }), JSON.stringify({ rows, base, pivot })).toEqual(
        detectHeader({ name: "S", rows: expanded }, { locale: base }),
      );
    }
  });

  it("with the option unset, inferColumnTypes, coerceColumns and detectHeader equal their results without the member", () => {
    for (let i = 0; i < 3000; i++) {
      const rows = rowsOf();
      const order = pick(orders);
      const base = order ? { dateOrder: order } : {};
      const width = Math.max(...rows.map((r) => r.length));
      const keys = Array.from({ length: width }, (_, c) => `c${c}`);
      const d = { columns: keys.map((key) => ({ key, title: key })), data: rows.map((r) => Object.fromEntries(keys.map((k, c) => [k, r[c] ?? null]))) };
      const unset = { ...base, twoDigitYearPivot: undefined };
      const zone = pick(["local", "utc"] as const);
      const ctx = JSON.stringify({ rows, base });
      expect(inferColumnTypes(d, { locale: unset, dateZone: zone }), ctx).toEqual(inferColumnTypes(d, { locale: base, dateZone: zone }));
      const forced = Object.fromEntries(keys.map((k) => [k, pick(["date", "datetime", "number", "string"] as const)]));
      expect(coerceColumns(d, forced, { locale: unset, dateZone: zone }), ctx).toEqual(coerceColumns(d, forced, { locale: base, dateZone: zone }));
      expect(detectHeader({ name: "S", rows }, { locale: unset }), ctx).toEqual(detectHeader({ name: "S", rows }, { locale: base }));
    }
  });
});
