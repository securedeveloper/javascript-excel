// JSE-54: the 'day' column type. A forced 'day' converts like 'date' and then
// drops the time of day: the value is the calendar day as it reads in
// `dateZone`, a Date at 00:00 of that day in that zone, so toCsv with the same
// dateZone writes YYYY-MM-DD.
import { afterEach, describe, expect, it } from "vitest";
import { toCsv } from "../../src/csv";
import { formatValue } from "../../src/format";
import { coerceColumns, importDataset, inferColumnTypes, type ColumnType } from "../../src/import";
import type { CellInput, Sheet, Workbook } from "../../src/model";
import { toUint8Array } from "../../src/write";

const ds = (values: unknown[]) => ({
  columns: [{ key: "d", title: "d", letter: "A" }],
  data: values.map((d) => ({ d })),
});
const coerce = (values: unknown[], type: ColumnType, options: Parameters<typeof coerceColumns>[2] = {}) => coerceColumns(ds(values), { d: type }, options);
const local = (y: number, m: number, d: number, h = 0, mi = 0, s = 0) => new Date(y, m - 1, d, h, mi, s);
const utc = (y: number, m: number, d: number, h = 0, mi = 0, s = 0) => new Date(Date.UTC(y, m - 1, d, h, mi, s));
/** Writes one value per row under a "reading" header, in `zone`. */
const xlsx = (values: unknown[], zone: "local" | "utc" = "local", extra: Partial<Workbook> = {}) =>
  toUint8Array({ ...extra, sheets: [{ name: "S", rows: [["reading"], ...values.map((v) => [v])] } as Sheet] }, { dateZone: zone });
/** One value per CSV line, without the final line break. */
const csvOf = (values: unknown[], zone: "local" | "utc" = "local") => toCsv(values.map((v) => [v as Date]), { dateZone: zone, newline: "\n" }).trimEnd();

const ORIGINAL_TZ = process.env["TZ"];
afterEach(() => {
  if (ORIGINAL_TZ === undefined) delete process.env["TZ"];
  else process.env["TZ"] = ORIGINAL_TZ;
});
/** Runs `fn` with the process in another time zone (Node applies a TZ change at once). */
function inZone(tz: string, fn: () => Promise<void> | void): Promise<void> | void {
  process.env["TZ"] = tz;
  return fn();
}

describe("coerceColumns with 'day'", () => {
  it("a Date with a time of day becomes 00:00 of its day, in dateZone", () => {
    expect(coerce([local(2026, 10, 31, 8, 15)], "day").data[0]!["d"]).toEqual(local(2026, 10, 31));
    expect(coerce([utc(2026, 10, 31, 8, 15)], "day", { dateZone: "utc" }).data[0]!["d"]).toEqual(utc(2026, 10, 31));
  });

  it("a pure date stays that day (the same value 'date' gives)", () => {
    const d = local(2026, 10, 31);
    expect(coerce([d], "day").data[0]!["d"]).toEqual(d);
    expect(coerce([d], "date").data[0]!["d"]).toEqual(d);
    expect(coerce([utc(2026, 10, 31)], "day", { dateZone: "utc" }).data[0]!["d"]).toEqual(utc(2026, 10, 31));
  });

  it("text with and without a time follows the locale's dateOrder, like 'date'", () => {
    const cases: Array<[string, "DMY" | "MDY" | "YMD"]> = [
      ["31.10.2026 08:15", "DMY"],
      ["31.10.2026", "DMY"],
      ["10/31/2026 08:15:30", "MDY"],
      ["10/31/2026", "MDY"],
      ["2026.10.31 08:15", "YMD"],
      ["2026-10-31", "YMD"],
    ];
    for (const [text, dateOrder] of cases) {
      for (const zone of ["local", "utc"] as const) {
        const r = coerce([text], "day", { locale: { dateOrder }, dateZone: zone });
        expect(r.issues, text).toEqual([]);
        expect(r.data[0]!["d"], `${text} ${zone}`).toEqual(zone === "utc" ? utc(2026, 10, 31) : local(2026, 10, 31));
      }
    }
    // The same text under the other order is another day, or not a date at all.
    expect(coerce(["01.11.2026 08:15"], "day", { locale: { dateOrder: "MDY" } }).data[0]!["d"]).toEqual(local(2026, 1, 11));
    expect(coerce(["31.10.2026 08:15"], "day", { locale: { dateOrder: "MDY" } }).issues.map((i) => i.code)).toEqual(["TYPE"]);
  });

  it("ISO date-time text without an offset reads in dateZone; with an offset, the day is the one written (JSE-69)", () => {
    expect(coerce(["2026-10-31T08:15:00"], "day").data[0]!["d"]).toEqual(local(2026, 10, 31));
    expect(coerce(["2026-10-31T23:30:00"], "day", { dateZone: "utc" }).data[0]!["d"]).toEqual(utc(2026, 10, 31));
    // 23:30 at UTC-05:00 is 04:30 UTC the next day, but the day written is the 31st (2.3.0 gave 2026-11-01).
    expect(coerce(["2026-10-31T23:30:00-05:00"], "day", { dateZone: "utc" }).data[0]!["d"]).toEqual(utc(2026, 10, 31));
  });

  it("values around midnight keep their own day, in both zones", () => {
    for (const zone of ["local", "utc"] as const) {
      const at = zone === "utc" ? utc : local;
      const r = coerce([at(2026, 10, 31, 23, 59, 59), at(2026, 11, 1, 0, 0, 0), at(2026, 11, 1, 0, 0, 1), "31.10.2026 23:59:59", "01.11.2026 00:00"], "day", {
        dateZone: zone,
        locale: { dateOrder: "DMY" },
      });
      expect(r.data.map((row) => row["d"]), zone).toEqual([at(2026, 10, 31), at(2026, 11, 1), at(2026, 11, 1), at(2026, 10, 31), at(2026, 11, 1)]);
    }
    // Milliseconds count as a time of day too.
    expect(coerce([new Date(2026, 9, 31, 23, 59, 59, 999)], "day").data[0]!["d"]).toEqual(local(2026, 10, 31));
  });

  it("a value that is not a date becomes null with a TYPE issue, as for 'date'", () => {
    const r = coerce(["soon", 45000, true, "31.10.2026 08:15"], "day");
    expect(r.data.map((row) => row["d"])).toEqual([null, null, null, null]);
    expect(r.issues.map((i) => [i.code, i.ref, i.severity])).toEqual([
      ["TYPE", "A2", "error"],
      ["TYPE", "A3", "error"],
      ["TYPE", "A4", "error"],
      ["TYPE", "A5", "error"], // no dateOrder given: numeric dates need one
    ]);
    expect(r.issues[0]!.message).toBe('A2: "soon" is not a day.');
    // Long text is quoted as an excerpt, as in every TYPE message (JSE-58).
    const long = coerce(["x".repeat(1000)], "day").issues[0]!.message;
    expect(long).toBe(`A2: "${"x".repeat(64)}"… (1000 characters) is not a day.`);
    expect(coerce([null, "", { error: "#N/A" }], "day").data.map((row) => row["d"])).toEqual([null, null, { error: "#N/A" }]);
  });

  it("'date' is unchanged: it keeps the time of day", () => {
    expect(coerce([local(2026, 10, 31, 8, 15)], "date").data[0]!["d"]).toEqual(local(2026, 10, 31, 8, 15));
    expect(coerce(["31.10.2026 08:15"], "date", { locale: { dateOrder: "DMY" } }).data[0]!["d"]).toEqual(local(2026, 10, 31, 8, 15));
  });

  it("inference never returns 'day'", () => {
    expect(inferColumnTypes(ds([local(2026, 10, 31, 8, 15)]))).toEqual([{ key: "d", type: "datetime" }]);
    expect(inferColumnTypes(ds([local(2026, 10, 31)]))).toEqual([{ key: "d", type: "date" }]);
  });
});

describe("importDataset with 'day'", () => {
  it("xlsx date-time and date cells, through a schema field", async () => {
    const bytes = await xlsx([local(2026, 10, 31, 8, 15), local(2026, 11, 1), local(2026, 11, 2, 23, 59, 59)]);
    const schema = { fields: { readingDate: { aliases: ["reading"], type: "day" as const } } };
    const r = await importDataset(bytes, { schema });
    expect(r.issues).toEqual([]);
    expect(r.columns).toEqual([{ key: "readingDate", title: "reading", letter: "A", type: "day", field: "readingDate" }]);
    expect(r.data.map((row) => row["readingDate"])).toEqual([local(2026, 10, 31), local(2026, 11, 1), local(2026, 11, 2)]);
    // The same file with 'date' keeps the times.
    const asDate = await importDataset(bytes, { schema: { fields: { readingDate: { aliases: ["reading"], type: "date" as const } } } });
    expect(asDate.data.map((row) => row["readingDate"])).toEqual([local(2026, 10, 31, 8, 15), local(2026, 11, 1), local(2026, 11, 2, 23, 59, 59)]);
  });

  it("xlsx with dateZone 'utc'", async () => {
    const bytes = await xlsx([utc(2026, 10, 31, 23, 30), utc(2026, 11, 1, 0, 0)], "utc");
    const r = await importDataset(bytes, { types: { reading: "day" }, dateZone: "utc" });
    expect(r.data.map((row) => row["reading"])).toEqual([utc(2026, 10, 31), utc(2026, 11, 1)]);
  });

  it("the 1904 date system and early 1900 dates", async () => {
    const r1904 = await importDataset(await xlsx([local(2026, 10, 31, 8, 15), local(1904, 1, 1, 12, 0)], "local", { date1904: true }), { types: { reading: "day" } });
    expect(r1904.data.map((row) => row["reading"])).toEqual([local(2026, 10, 31), local(1904, 1, 1)]);
    // Before 1900-03-01 Excel's 1900 system uses another epoch (the 1900-02-29 bug).
    const r1900 = await importDataset(await xlsx([local(1900, 2, 28, 18, 0), local(1900, 3, 1, 6, 0)]), { types: { reading: "day" } });
    expect(r1900.data.map((row) => row["reading"])).toEqual([local(1900, 2, 28), local(1900, 3, 1)]);
  });

  it("CSV text with and without a time, day-first, month-first and year-first", async () => {
    const dmy = await importDataset("reading\n31.10.2026 08:15\n01.11.2026\n", { types: { reading: "day" }, locale: { dateOrder: "DMY" } });
    expect(dmy.data.map((row) => row["reading"])).toEqual([local(2026, 10, 31), local(2026, 11, 1)]);
    const mdy = await importDataset("reading\n10/31/2026 08:15\n11/01/2026\n", { types: { reading: "day" }, locale: { dateOrder: "MDY" } });
    expect(mdy.data.map((row) => row["reading"])).toEqual([local(2026, 10, 31), local(2026, 11, 1)]);
    const ymd = await importDataset("reading\n2026-10-31 08:15\n2026-11-01\n", { types: { reading: "day" }, dateZone: "utc" });
    expect(ymd.data.map((row) => row["reading"])).toEqual([utc(2026, 10, 31), utc(2026, 11, 1)]);
    // 'auto' order: the inferred order is used, as for 'date'.
    const auto = await importDataset("reading\n31.10.2026 08:15\n01.11.2026 23:59\n", { types: { reading: "day" } });
    expect(auto.data.map((row) => row["reading"])).toEqual([local(2026, 10, 31), local(2026, 11, 1)]);
    expect(auto.columns[0]!.type).toBe("day");
  });

  it("dates: 'serial' gives numbers, which are not days (as for 'date')", async () => {
    const r = await importDataset(await xlsx([local(2026, 10, 31, 8, 15)]), { dates: "serial", types: { reading: "day" } });
    expect(r.data[0]!["reading"]).toBeNull();
    expect(r.issues.map((i) => i.code)).toEqual(["TYPE"]);
  });
});

describe("serials: time-only cells, sub-second values and float noise", () => {
  /** One stored serial per row, with a number format, so the reader gives a Date. */
  const serials = (values: number[], numFmt: string, extra: Partial<Workbook> = {}) =>
    toUint8Array({ ...extra, sheets: [{ name: "S", rows: [["reading"], ...values.map((v): CellInput[] => [{ value: v, style: { numFmt } }])] }] });

  for (const zone of ["local", "utc"] as const) {
    const at = zone === "utc" ? utc : local;

    it(`a time-only cell is not a day in the 1900 system (Excel's day 0), dateZone '${zone}'`, async () => {
      const bytes = await serials([0.34375, 46326.34375], "hh:mm");
      const r = await importDataset(bytes, { types: { reading: "day" }, dateZone: zone });
      expect(r.data.map((row) => row["reading"])).toEqual([null, at(2026, 10, 31)]);
      expect(r.issues.map((i) => [i.code, i.ref, i.severity])).toEqual([["TYPE", "A2", "error"]]);
      // 'date' is unchanged: the time-only value stays on 1899-12-31.
      const asDate = await importDataset(bytes, { types: { reading: "date" }, dateZone: zone });
      expect(asDate.issues).toEqual([]);
      expect(asDate.data[0]!["reading"]).toEqual(at(1899, 12, 31, 8, 15));
    });

    it(`the 1904 system can't tell a time-only cell from 1904-01-01, dateZone '${zone}'`, async () => {
      const bytes = await serials([0.34375], "hh:mm", { date1904: true });
      const r = await importDataset(bytes, { types: { reading: "day" }, dateZone: zone });
      expect(r.issues).toEqual([]);
      expect(r.data[0]!["reading"]).toEqual(at(1904, 1, 1));
    });
  }

  it("a Date on 1899-12-31 given to coerceColumns is not a day either; text 1899-12-31 is", () => {
    const r = coerce([local(1899, 12, 31, 8, 15), local(1899, 12, 31), "1899-12-31"], "day");
    expect(r.data.map((row) => row["d"])).toEqual([null, null, local(1899, 12, 31)]);
    expect(r.issues.map((i) => i.code)).toEqual(["TYPE", "TYPE"]);
  });

  it("sub-second times and float noise: the day of the instant the reader builds (milliseconds, rounded)", async () => {
    const bytes = await serials([46326.5 + 0.5 / 86400, 46326 + 8.25 / 24, 46327 - 1e-10, 46327 - 1e-6], "yyyy-mm-dd hh:mm:ss");
    const r = await importDataset(bytes, { types: { reading: "day" }, dateZone: "utc" });
    // 12:00:00.500 and 08:15 (stored as 46326.343749999996) are the 31st; 1e-10 below midnight rounds to 00:00:00.000 of the 1st;
    // 1e-6 of a day (86 ms) below midnight is still the 31st.
    expect(r.data.map((row) => row["reading"])).toEqual([utc(2026, 10, 31), utc(2026, 10, 31), utc(2026, 11, 1), utc(2026, 10, 31)]);
  });

  it("is the day of the instant, not of Excel's display rounding (documented)", async () => {
    const serial = 46326 + 86399.5 / 86400; // 2026-10-31 23:59:59.500
    const r = await importDataset(await serials([serial], "yyyy-mm-dd"), { types: { reading: "day" }, dateZone: "utc" });
    expect(r.data[0]!["reading"]).toEqual(utc(2026, 10, 31));
    // Excel rounds to whole seconds when it displays, and shows the next day.
    expect(formatValue(serial, "yyyy-mm-dd").text).toBe("2026-11-01");
  });

  it("an Invalid Date passes through coerceColumns, as for 'date'", () => {
    const bad = new Date(Number.NaN);
    for (const type of ["day", "date"] as const) {
      const r = coerce([bad], type);
      expect(r.issues, type).toEqual([]);
      expect(r.data[0]!["d"], type).toBe(bad);
    }
  });
});

describe("round trip through toCsv", () => {
  const reading = "reading\n31.10.2026 08:15\n31.10.2026 23:59\n01.11.2026 00:00\n";

  it("dates: 'iso' writes YYYY-MM-DD for a 'day' field, and the time for a 'date' field", async () => {
    for (const zone of ["local", "utc"] as const) {
      const day = await importDataset(reading, { types: { reading: "day" }, locale: { dateOrder: "DMY" }, dateZone: zone });
      expect(csvOf(day.data.map((row) => row["reading"]), zone), zone).toBe("2026-10-31\n2026-10-31\n2026-11-01");
      const date = await importDataset(reading, { types: { reading: "date" }, locale: { dateOrder: "DMY" }, dateZone: zone });
      expect(csvOf(date.data.map((row) => row["reading"]), zone), zone).toBe("2026-10-31T08:15:00\n2026-10-31T23:59:00\n2026-11-01");
    }
  });

  it("xlsx date-time cell to CSV day", async () => {
    const r = await importDataset(await xlsx([local(2026, 10, 31, 8, 15)]), { types: { reading: "day" } });
    expect(csvOf([r.data[0]!["reading"]])).toBe("2026-10-31");
  });

  it("where local midnight does not exist (DST at 00:00), the day is kept at 01:00; 'utc' has no gap (documented)", async () => {
    await inZone("America/Santiago", async () => {
      // Chile skipped 2026-09-06 00:00 local time.
      const r = await importDataset("reading\n06.09.2026 10:00\n", { types: { reading: "day" }, locale: { dateOrder: "DMY" } });
      const d = r.data[0]!["reading"] as Date;
      expect([d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours()]).toEqual([2026, 9, 6, 1]);
      expect(csvOf([d])).toBe("2026-09-06T01:00:00");
      const u = await importDataset("reading\n06.09.2026 10:00\n", { types: { reading: "day" }, locale: { dateOrder: "DMY" }, dateZone: "utc" });
      expect(csvOf([u.data[0]!["reading"]], "utc")).toBe("2026-09-06");
    });
  });

  // Zones far from UTC either side: a day must not move when the process zone does.
  for (const tz of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "Europe/Berlin", "America/New_York"]) {
    it(`holds around midnight in ${tz}, with both dateZone settings`, async () => {
      await inZone(tz, async () => {
        // local: the file's wall-clock day in the process zone.
        const localBytes = await xlsx([local(2026, 10, 31, 23, 59, 59), local(2026, 11, 1, 0, 0, 1)]);
        const l = await importDataset(localBytes, { types: { reading: "day" } });
        expect(l.data.map((row) => row["reading"])).toEqual([local(2026, 10, 31), local(2026, 11, 1)]);
        expect(csvOf(l.data.map((row) => row["reading"]))).toBe("2026-10-31\n2026-11-01");
        const lcsv = await importDataset(reading, { types: { reading: "day" }, locale: { dateOrder: "DMY" } });
        expect(csvOf(lcsv.data.map((row) => row["reading"]))).toBe("2026-10-31\n2026-10-31\n2026-11-01");
        // utc: the same, on UTC fields, whatever the process zone.
        const utcBytes = await xlsx([utc(2026, 10, 31, 23, 59, 59), utc(2026, 11, 1, 0, 0, 1)], "utc");
        const u = await importDataset(utcBytes, { types: { reading: "day" }, dateZone: "utc" });
        expect(u.data.map((row) => row["reading"])).toEqual([utc(2026, 10, 31), utc(2026, 11, 1)]);
        expect(csvOf(u.data.map((row) => row["reading"]), "utc")).toBe("2026-10-31\n2026-11-01");
      });
    });
  }
});

// JSE-69: for ISO text with an explicit offset (or Z), 'day' takes the date part
// as written; the offset does not move it. 2.3.0 placed the instant in dateZone
// first, so local midnight at +01:00 read with dateZone 'utc' became the day
// before. 'date' and 'datetime' keep the instant.
describe("ISO text with an offset: 'day' is the day as written (JSE-69)", () => {
  /** 00:00 of y-m-d in `zone`, with years 0–99 kept (as the parser does). */
  const midnight = (zone: "local" | "utc", y: number, m: number, d: number) => {
    const out = zone === "utc" ? new Date(Date.UTC(2000, m - 1, d)) : new Date(2000, m - 1, d);
    if (zone === "utc") out.setUTCFullYear(y);
    else out.setFullYear(y);
    return out;
  };

  // The four inputs measured on 2.3.0 with dateZone 'utc', and what 2.3.0 gave.
  const measured: Array<[string, string]> = [
    ["2026-10-31T00:00:00+01:00", "2026-10-30"],
    ["2026-10-31T00:30:00+02:00", "2026-10-30"],
    ["2026-10-31 00:00:00+01:00", "2026-10-30"],
    ["2026-10-31T23:30:00-05:00", "2026-11-01"],
  ];

  // Every offset form the ISO parser accepts (§5.3): T or space between date
  // and time; HH:mm with optional :ss and .f, .ff or .fff; Z, ±hh:mm or ±hhmm.
  const forms = [
    "2026-10-31T00:00:00Z",
    "2026-10-31T23:59:59Z",
    "2026-10-31 00:00:00Z",
    "2026-10-31T00:00Z",
    "2026-10-31T00:00:00+01:00",
    "2026-10-31T00:00:00+0100",
    "2026-10-31 00:00:00+0100",
    "2026-10-31T00:00+01:00",
    "2026-10-31 00:30+0200",
    "2026-10-31T23:30:00-05:00",
    "2026-10-31T23:30:00-0500",
    "2026-10-31T00:00:00.5+01:00",
    "2026-10-31T00:00:00.12+05:30",
    "2026-10-31T00:00:00.123+14:00",
    "2026-10-31T23:59:59.999-11:00",
    "2026-10-31T12:00:00+00:00",
    "2026-10-31T00:00:00-00:00",
    "2026-10-31T00:59:59+23:59",
    "2026-10-31T23:00:00-23:59",
    "  2026-10-31T00:00:00+01:00  ",
  ];

  const dsText = (i: number) => [...measured.map(([t]) => t), ...forms][i];

  it("the four measured inputs give the day written with dateZone 'utc' (2.3.0 gave another day)", () => {
    for (const [text, was] of measured) {
      const r = coerce([text], "day", { dateZone: "utc" });
      expect(r.issues, text).toEqual([]);
      expect(r.data[0]!["d"], text).toEqual(utc(2026, 10, 31));
      expect((r.data[0]!["d"] as Date).toISOString().slice(0, 10), text).not.toBe(was);
    }
  });

  for (const tz of ["UTC", "Pacific/Kiritimati", "Pacific/Pago_Pago", "Europe/Berlin", "America/New_York", "America/Santiago", "Europe/Vienna"]) {
    it(`every accepted offset form gives 00:00 of the written day in dateZone, process zone ${tz}`, () => {
      inZone(tz, () => {
        for (const zone of ["local", "utc"] as const) {
          const r = coerce([...measured.map(([t]) => t), ...forms], "day", { dateZone: zone });
          expect(r.issues, `${tz} ${zone}`).toEqual([]);
          for (const [i, row] of r.data.entries()) {
            expect(row["d"], `${tz} ${zone} ${String(dsText(i))}`).toEqual(midnight(zone, 2026, 10, 31));
          }
        }
      });
    });
  }

  it("the written day holds with a forced dateOrder, as a schema field and in a mixed column", async () => {
    for (const dateOrder of ["DMY", "MDY", "YMD", "auto"] as const) {
      const r = coerce(["2026-10-31T00:00:00+01:00", "2026-10-31T23:30:00-05:00"], "day", { dateZone: "utc", locale: { dateOrder } });
      expect(r.data.map((row) => row["d"]), dateOrder).toEqual([utc(2026, 10, 31), utc(2026, 10, 31)]);
    }
    // Text with and without an offset, and numeric text, in one column.
    const mixed = coerce(["2026-10-31T00:00:00+01:00", "2026-10-31T23:30:00", "31.10.2026 23:30", "2026-11-01T23:30:00-05:00"], "day", {
      dateZone: "utc",
      locale: { dateOrder: "DMY" },
    });
    expect(mixed.data.map((row) => row["d"])).toEqual([utc(2026, 10, 31), utc(2026, 10, 31), utc(2026, 10, 31), utc(2026, 11, 1)]);
    const schema = { fields: { readingDate: { aliases: ["reading"], type: "day" as const } } };
    const viaSchema = await importDataset("reading\n2026-10-31T00:00:00+01:00\n", { schema, dateZone: "utc" });
    expect(viaSchema.data[0]!["readingDate"]).toEqual(utc(2026, 10, 31));
  });

  it("leap days, month and year ends, and years 0–99 keep their written day", () => {
    for (const zone of ["local", "utc"] as const) {
      const r = coerce(["2028-02-29T00:00:00+05:00", "2026-12-31T23:30:00-05:00", "2027-01-01T00:00:00+01:00", "0099-12-31T23:00:00-05:00", "0050-01-01T00:00:00+14:00"], "day", {
        dateZone: zone,
      });
      expect(r.issues, zone).toEqual([]);
      expect(r.data.map((row) => row["d"]), zone).toEqual([
        midnight(zone, 2028, 2, 29),
        midnight(zone, 2026, 12, 31),
        midnight(zone, 2027, 1, 1),
        midnight(zone, 99, 12, 31),
        midnight(zone, 50, 1, 1),
      ]);
    }
  });

  it("an invalid date part, time or offset is still refused with a TYPE issue, as for 'date'", () => {
    const bad = [
      "2026-02-30T00:00:00+01:00",
      "2027-02-29T00:00:00Z",
      "2026-13-01T00:00:00+01:00",
      "2026-10-31T24:00:00+01:00",
      "2026-10-31T00:60:00Z",
      "2026-10-31T00:00:00+24:00",
      "2026-10-31T00:00:00+01:60",
    ];
    for (const type of ["day", "date", "datetime"] as const) {
      for (const zone of ["local", "utc"] as const) {
        const r = coerce(bad, type, { dateZone: zone });
        expect(r.data.map((row) => row["d"]), `${type} ${zone}`).toEqual(bad.map(() => null));
        expect(r.issues.map((i) => i.code), `${type} ${zone}`).toEqual(bad.map(() => "TYPE"));
      }
    }
  });

  it("forms the parser does not accept stay refused, for 'day' as for 'date' (unchanged)", () => {
    // ±hh alone, lower-case t or z, four fraction digits, a space before the offset, an offset without a time.
    const notAccepted = ["2026-10-31T00:00:00+01", "2026-10-31t00:00:00+01:00", "2026-10-31T00:00:00z", "2026-10-31T00:00:00.1234+01:00", "2026-10-31T00:00:00 +01:00", "2026-10-31+01:00", "2026-10-31T00Z"];
    for (const type of ["day", "date"] as const) {
      const r = coerce(notAccepted, type, { dateZone: "utc" });
      expect(r.data.map((row) => row["d"]), type).toEqual(notAccepted.map(() => null));
      expect(r.issues.map((i) => i.code), type).toEqual(notAccepted.map(() => "TYPE"));
    }
  });

  it("'date' and 'datetime' keep the instant for the same inputs (pinned)", () => {
    const instants = [utc(2026, 10, 30, 23, 0), utc(2026, 10, 30, 22, 30), utc(2026, 10, 30, 23, 0), utc(2026, 11, 1, 4, 30)];
    for (const type of ["date", "datetime"] as const) {
      for (const zone of ["local", "utc"] as const) {
        const r = coerce(measured.map(([t]) => t), type, { dateZone: zone });
        expect(r.issues, `${type} ${zone}`).toEqual([]);
        expect(r.data.map((row) => row["d"]), `${type} ${zone}`).toEqual(instants);
      }
    }
    expect(coerce(["2026-10-31T00:00:00.123+14:00"], "date").data[0]!["d"]).toEqual(new Date(Date.UTC(2026, 9, 30, 10, 0, 0, 123)));
  });

  it("text without an offset still reads in dateZone (unchanged)", () => {
    inZone("Pacific/Kiritimati", () => {
      expect(coerce(["2026-10-31T23:30:00", "2026-10-31 00:00"], "day").data.map((row) => row["d"])).toEqual([local(2026, 10, 31), local(2026, 10, 31)]);
      expect(coerce(["2026-10-31T23:30:00"], "day", { dateZone: "utc" }).data[0]!["d"]).toEqual(utc(2026, 10, 31));
    });
  });

  it("a Date object has no written day: it keeps 2.3.0's rule, its day in dateZone", () => {
    // The instant of 2026-10-31T00:00:00+01:00, handed over as a Date.
    const instant = new Date(Date.UTC(2026, 9, 30, 23, 0));
    expect(coerce([instant], "day", { dateZone: "utc" }).data[0]!["d"]).toEqual(utc(2026, 10, 30));
    inZone("Europe/Berlin", () => {
      expect(coerce([instant], "day").data[0]!["d"]).toEqual(local(2026, 10, 31));
    });
  });

  for (const tz of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "Europe/Berlin", "America/New_York", "America/Santiago", "Europe/Vienna"]) {
    it(`CSV fields and xlsx text cells with offsets, both dateZone settings, process zone ${tz}`, async () => {
      await inZone(tz, async () => {
        const texts = [...measured.map(([t]) => t), "2026-10-31T00:00:00Z", "2026-10-31T00:00:00.123+0530"];
        const csv = `reading\n${texts.join("\n")}\n`;
        const xlsxText = await xlsx(texts);
        for (const zone of ["local", "utc"] as const) {
          for (const [source, input] of [["csv", csv], ["xlsx", xlsxText]] as const) {
            const r = await importDataset(input, { types: { reading: "day" }, dateZone: zone });
            expect(r.issues, `${source} ${zone}`).toEqual([]);
            expect(r.columns[0]!.type).toBe("day");
            expect(r.data.map((row) => row["reading"]), `${source} ${zone}`).toEqual(texts.map(() => midnight(zone, 2026, 10, 31)));
            // Round trip: toCsv with the same dateZone writes the written day.
            expect(csvOf(r.data.map((row) => row["reading"]), zone), `${source} ${zone}`).toBe(texts.map(() => "2026-10-31").join("\n"));
            // 'date' and 'datetime' keep the instants.
            for (const type of ["date", "datetime"] as const) {
              const d = await importDataset(input, { types: { reading: type }, dateZone: zone });
              expect(
                d.data.map((row) => (row["reading"] as Date).toISOString()),
                `${source} ${zone} ${type}`,
              ).toEqual(["2026-10-30T23:00:00.000Z", "2026-10-30T22:30:00.000Z", "2026-10-30T23:00:00.000Z", "2026-11-01T04:30:00.000Z", "2026-10-31T00:00:00.000Z", "2026-10-30T18:30:00.123Z"]);
            }
          }
        }
      });
    });
  }

  it("dates: 'serial' and the time-only refusal are unchanged", async () => {
    const r = await importDataset(await xlsx([utc(2026, 10, 31, 8, 15)], "utc"), { dates: "serial", types: { reading: "day" }, dateZone: "utc" });
    expect(r.data[0]!["reading"]).toBeNull();
    expect(r.issues.map((i) => i.code)).toEqual(["TYPE"]);
    expect(coerce([utc(1899, 12, 31, 8, 15)], "day", { dateZone: "utc" }).issues.map((i) => i.code)).toEqual(["TYPE"]);
  });
});
