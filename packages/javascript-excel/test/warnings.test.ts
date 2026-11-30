/// <reference types="node" />
// Warnings (docs/api.md §7.3): the data-loss classification, the cap that
// never hides a kind of data loss, maxWarnings for CSV, and partKind.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCsv, readCsv } from "../src/csv";
import { importDataset } from "../src/import";
import { read } from "../src/read";
import { DATA_LOSS_PER_CODE, isDataLossWarning, WARNING_DATA_LOSS, type ExcelWarning, type ExcelWarningCode } from "../src/warnings";
import { build, numFmtStyles } from "./read/build";

const codes = (w: Array<{ code: string }>) => w.map((x) => x.code);
const count = (w: ExcelWarning[], code: ExcelWarningCode) => w.filter((x) => x.code === code).length;

// Every code, classified. A new code in ExcelWarningCode fails typecheck here
// (and in src/warnings.ts) until it is classified.
const EXPECTED: Record<ExcelWarningCode, boolean> = {
  UNSUPPORTED_PART: true,
  INVALID_STYLE_INDEX: false,
  INVALID_SHARED_STRING: true,
  CELL_OUT_OF_BOUNDS: true,
  INVALID_CELL_REF: true,
  DUPLICATE_CELL: true,
  INVALID_DATE_SERIAL: false,
  SHARED_FORMULA_UNRESOLVED: true,
  MISSING_PART: true,
  BROKEN_OPTIONAL_PART: true,
  HYPERLINK_RANGE_REDUCED: true,
  SPLIT_PANE_IGNORED: false,
  ROWS_TRUNCATED: true,
  COERCION_FAILED: false,
  NON_FINITE_NUMBER: true,
  HYPERLINK_DROPPED: true,
  CSV_UNTERMINATED_QUOTE: true,
  CSV_STRAY_QUOTE: false,
  CSV_FIELD_COUNT: false,
  CSV_INVALID_ENCODING: true,
  CSV_ROWS_TRUNCATED: true,
  WARNINGS_TRUNCATED: false,
};

describe("data-loss classification", () => {
  it("every code is classified, and isDataLossWarning agrees with the table", () => {
    expect(WARNING_DATA_LOSS).toEqual(EXPECTED);
    for (const [code, loss] of Object.entries(EXPECTED) as Array<[ExcelWarningCode, boolean]>) {
      expect(isDataLossWarning(code)).toBe(loss);
      expect(isDataLossWarning({ code, message: "" })).toBe(loss);
    }
  });

  it("unknown codes and inherited keys are not data loss", () => {
    expect(isDataLossWarning("toString" as ExcelWarningCode)).toBe(false);
    expect(isDataLossWarning("__proto__" as ExcelWarningCode)).toBe(false);
    expect(isDataLossWarning("NOT_A_CODE" as ExcelWarningCode)).toBe(false);
  });

  it("the table in docs/api.md matches the source", () => {
    const doc = readFileSync(new URL("../../../docs/api.md", import.meta.url), "utf8");
    const start = doc.indexOf("| Warning code | Data loss |");
    expect(start).toBeGreaterThan(-1);
    const rows = doc.slice(start).split("\n").slice(2);
    const documented: Record<string, boolean> = {};
    for (const row of rows) {
      if (!row.startsWith("|")) break;
      const [codeCell, lossCell] = row.split("|").slice(1, 3).map((c) => c.trim());
      for (const m of codeCell!.matchAll(/`([A-Z_]+)`/g)) documented[m[1]!] = lossCell === "yes";
    }
    expect(documented).toEqual(EXPECTED);
  });
});

describe("CSV: the cap never drops a data-loss warning", () => {
  const ragged = "a,b\n" + "1\n".repeat(1500);

  it("an unterminated quote after 1,500 short rows is still reported", () => {
    const w = parseCsv(ragged + '"never closed\nx,y\n').warnings;
    expect(count(w, "CSV_FIELD_COUNT")).toBe(1000);
    expect(count(w, "CSV_UNTERMINATED_QUOTE")).toBe(1);
    expect(codes(w).slice(-2)).toEqual(["CSV_UNTERMINATED_QUOTE", "WARNINGS_TRUNCATED"]);
    expect(w.at(-1)!.dropped).toEqual({ total: 501, dataLoss: 0, byCode: { CSV_FIELD_COUNT: 501 } });
    expect(w.at(-1)!.message).toContain("501");
  });

  it("with maxRows hit as well, CSV_ROWS_TRUNCATED is reported too", async () => {
    const text = ragged + '"never closed\nx,y\n';
    const r = await readCsv(text, { maxRows: 1501 });
    expect(r.rows).toHaveLength(1501);
    expect(codes(r.warnings).slice(-3)).toEqual(["CSV_UNTERMINATED_QUOTE", "CSV_ROWS_TRUNCATED", "WARNINGS_TRUNCATED"]);
    const plain = parseCsv(ragged + "3,4\n".repeat(10), { maxRows: 1505 }).warnings;
    expect(codes(plain).slice(-2)).toEqual(["CSV_ROWS_TRUNCATED", "WARNINGS_TRUNCATED"]);
  });

  it("CSV_INVALID_ENCODING stays first", async () => {
    const bytes = new Uint8Array([0xff, ...new TextEncoder().encode(ragged)]);
    const r = await readCsv(bytes);
    expect(r.warnings[0]!.code).toBe("CSV_INVALID_ENCODING");
    expect(count(r.warnings, "CSV_INVALID_ENCODING")).toBe(1);
  });

  it("under the cap, the warnings are exactly what 2.0.0 returned", () => {
    const w = parseCsv('a,b\n1\n"x\n').warnings;
    expect(w).toEqual([
      { code: "CSV_FIELD_COUNT", message: "Row 2 (line 2) has 1 fields; the first row has 2.", ref: "A2" },
      { code: "CSV_UNTERMINATED_QUOTE", message: "Quoted field at row 3, line 3 is not closed; it runs to the end of the input.", ref: "A3" },
      { code: "CSV_FIELD_COUNT", message: "Row 3 (line 3) has 1 fields; the first row has 2.", ref: "A3" },
    ]);
  });
});

describe("CSV maxWarnings", () => {
  const ragged = "a,b\n" + "1\n".repeat(1500);

  it("lowers and raises the cap", async () => {
    const low = parseCsv(ragged, { maxWarnings: 10 }).warnings;
    expect(low).toHaveLength(11);
    expect(low.at(-1)).toMatchObject({ code: "WARNINGS_TRUNCATED", dropped: { total: 1490, dataLoss: 0 } });
    expect(low.at(-1)!.message).toContain("limit 10");
    expect((await readCsv(ragged, { maxWarnings: 10 })).warnings).toEqual(low);
    const high = parseCsv(ragged, { maxWarnings: 2000 }).warnings;
    expect(high).toHaveLength(1500);
    expect(high.every((w) => w.code === "CSV_FIELD_COUNT")).toBe(true);
    expect(parseCsv(ragged, { maxWarnings: Number.POSITIVE_INFINITY }).warnings).toHaveLength(1500);
    expect(parseCsv(ragged).warnings).toHaveLength(1001);
  });

  it.each([0, -1, Number.NaN, "10", null])("rejects %s with a TypeError, as read does", async (v) => {
    expect(() => parseCsv("a", { maxWarnings: v as number })).toThrow(TypeError);
    await expect(readCsv("a", { maxWarnings: v as number })).rejects.toThrow(TypeError);
    const xlsx = await build({ sheets: ["<sheetData/>"] });
    await expect(read(xlsx, { limits: { maxWarnings: v as number } })).rejects.toThrow(TypeError);
  });

  it("importDataset names limits.maxWarnings in the TypeError for both formats", async () => {
    const xlsx = await build({ sheets: ["<sheetData/>"] });
    await expect(importDataset("a,b\n1,2", { limits: { maxWarnings: 0 } })).rejects.toThrow("limits.maxWarnings must be a positive number");
    await expect(importDataset(xlsx, { limits: { maxWarnings: 0 } })).rejects.toThrow("limits.maxWarnings must be a positive number");
  });

  it("importDataset passes limits.maxWarnings to the CSV reader", async () => {
    const r = await importDataset(ragged, { limits: { maxWarnings: 5 } });
    expect(r.warnings).toHaveLength(6);
    expect(r.warnings.at(-1)!.code).toBe("WARNINGS_TRUNCATED");
    expect((await importDataset(ragged)).warnings).toHaveLength(1001);
  });
});

describe("xlsx: the cap never drops a data-loss warning", () => {
  const dates = (n: number) => Array.from({ length: n }, (_, i) => `<c r="A${i + 1}" s="1"><v>-3</v></c>`);
  const rowsOf = (cells: string[]) => cells.map((c) => `<row>${c}</row>`).join("");
  const styles = numFmtStyles({}, [0, 14]);

  it("informational warnings are capped; data-loss warnings after the cap are kept", async () => {
    const bytes = await build({
      styles,
      sheets: [`<sheetData>${rowsOf(dates(1500))}<row><c r="1A"><v>1</v></c></row></sheetData>`, "<sheetData/>"],
      override: { "xl/worksheets/sheet2.xml": null },
    });
    const seen: ExcelWarning[] = [];
    const r = await read(bytes, { onWarning: (w) => seen.push(w) });
    expect(count(r.warnings, "INVALID_DATE_SERIAL")).toBe(1000);
    expect(codes(r.warnings).slice(1000)).toEqual(["WARNINGS_TRUNCATED", "INVALID_CELL_REF", "MISSING_PART"]);
    expect(r.warnings[1000]!.message).toBe("More than maxWarnings (1000) warnings; later ones were dropped.");
    expect(r.warnings[1000]!.dropped).toEqual({ total: 500, dataLoss: 0, byCode: { INVALID_DATE_SERIAL: 500 } });
    expect(seen).toEqual(r.warnings);
  });

  it("an unsupported part found after the cap is still reported (comments on sheet 2)", async () => {
    const bytes = await build({
      styles,
      sheets: [`<sheetData>${rowsOf(dates(1200))}</sheetData>`, "<sheetData/>"],
      sheetRels: { 1: [["rC", "comments", "../comments1.xml"]] },
    });
    const r = await read(bytes);
    expect(codes(r.warnings).slice(1000)).toEqual(["WARNINGS_TRUNCATED", "UNSUPPORTED_PART"]);
    expect(r.warnings[1001]).toMatchObject({ partKind: "comments", part: "xl/comments1.xml" });
    expect(r.warnings[1000]!.dropped).toEqual({ total: 200, dataLoss: 0, byCode: { INVALID_DATE_SERIAL: 200 } });
  });

  it("past the cap, WARNINGS_TRUNCATED stays at the first drop and data-loss warnings may follow it", async () => {
    // 2.0.0 returned 11 warnings here (10, then WARNINGS_TRUNCATED); now all 50 cell warnings are kept.
    const bytes = await build({ sheets: [`<sheetData><row r="1">${'<c r="1A"/>'.repeat(50)}</row></sheetData>`] });
    const r = await read(bytes, { limits: { maxWarnings: 10 } });
    expect(r.warnings).toHaveLength(50);
    expect(count(r.warnings, "WARNINGS_TRUNCATED")).toBe(0);
    const mixed = await build({ styles, sheets: [`<sheetData>${rowsOf(dates(20))}<row>${'<c r="1A"/>'.repeat(50)}</row></sheetData>`] });
    const m = await read(mixed, { limits: { maxWarnings: 10 } });
    expect(codes(m.warnings)).toEqual([...Array(10).fill("INVALID_DATE_SERIAL"), "WARNINGS_TRUNCATED", ...Array(50).fill("INVALID_CELL_REF")]);
  });

  it("maxWarnings still caps informational warnings", async () => {
    const bytes = await build({ styles, sheets: [`<sheetData>${rowsOf(dates(50))}</sheetData>`] });
    const r = await read(bytes, { limits: { maxWarnings: 10 } });
    expect(r.warnings).toHaveLength(11);
    expect(r.warnings.at(-1)).toMatchObject({ code: "WARNINGS_TRUNCATED", dropped: { total: 40, dataLoss: 0 } });
  });

  it("a hostile file with 100,000 data-loss warnings of one code: bounded, the first ones kept, counts reported", { timeout: 60_000 }, async () => {
    const bad = Array.from({ length: 100_000 }, () => '<c r="1A"><v>1</v></c>').join("");
    const bytes = await build({ styles, sheets: [`<sheetData>${rowsOf(dates(5))}<row>${bad}</row></sheetData>`, "<sheetData/>"], override: { "xl/worksheets/sheet2.xml": null } });
    const t0 = performance.now();
    const r = await read(bytes);
    const ms = performance.now() - t0;
    expect(r.warnings).toHaveLength(1002);
    expect(count(r.warnings, "INVALID_CELL_REF")).toBe(995);
    expect(r.warnings[1000]).toMatchObject({ code: "WARNINGS_TRUNCATED", dropped: { total: 99_005, dataLoss: 99_005, byCode: { INVALID_CELL_REF: 99_005 } } });
    expect(r.warnings[1001]!.code).toBe("MISSING_PART");
    expect(ms).toBeLessThan(20_000);

    const small = await read(bytes, { limits: { maxWarnings: 10 } });
    expect(count(small.warnings, "INVALID_CELL_REF")).toBe(DATA_LOSS_PER_CODE);
    expect(small.warnings).toHaveLength(5 + DATA_LOSS_PER_CODE + 2);
    // Past the cap, INVALID_CELL_REF is still kept until 100 of it are; the first drop adds WARNINGS_TRUNCATED there.
    expect(codes(small.warnings)).toEqual([...Array(5).fill("INVALID_DATE_SERIAL"), ...Array(DATA_LOSS_PER_CODE).fill("INVALID_CELL_REF"), "WARNINGS_TRUNCATED", "MISSING_PART"]);
    expect(small.warnings[5 + DATA_LOSS_PER_CODE]!.dropped).toEqual({ total: 100_000 - DATA_LOSS_PER_CODE, dataLoss: 100_000 - DATA_LOSS_PER_CODE, byCode: { INVALID_CELL_REF: 100_000 - DATA_LOSS_PER_CODE } });
    // Kept in file order: the first ones of the code.
    expect(small.warnings.filter((w) => w.code === "INVALID_CELL_REF").map((w) => w.message)).toEqual(Array(DATA_LOSS_PER_CODE).fill('Cell reference "1A" is not valid; the cell was skipped.'));
    expect(small.warnings.at(-1)!.code).toBe("MISSING_PART");
  });

  it("importDataset (xlsx) keeps them too", async () => {
    const bytes = await build({ styles, sheets: [`<sheetData>${rowsOf(dates(1500))}<row><c r="1A"><v>1</v></c></row></sheetData>`] });
    const r = await importDataset(bytes, { header: false });
    expect(codes(r.warnings).slice(1000)).toEqual(["WARNINGS_TRUNCATED", "INVALID_CELL_REF"]);
  });
});

describe("partKind", () => {
  const sheet = '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>';

  it("MISSING_PART names the kind: styles, theme, sharedStrings, worksheet", async () => {
    const r = await read(
      await build({
        sheets: [sheet, "<sheetData/>"],
        workbookRels: [
          ["rX1", "styles", "missing-styles.xml"],
          ["rX2", "theme", "theme/missing.xml"],
          ["rX3", "sharedStrings", "missing-sst.xml"],
        ],
        override: { "xl/worksheets/sheet2.xml": null },
      }),
    );
    expect(r.warnings.filter((w) => w.code === "MISSING_PART").map((w) => [w.partKind, w.part, w.sheet])).toEqual([
      ["styles", "xl/missing-styles.xml", undefined],
      ["theme", "xl/theme/missing.xml", undefined],
      ["sharedStrings", "xl/missing-sst.xml", undefined],
      ["worksheet", undefined, "Sheet2"],
    ]);
  });

  it("BROKEN_OPTIONAL_PART names the kind: theme, coreProperties, extendedProperties, customProperties", async () => {
    const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const r = await read(
      await build({
        sheets: [sheet],
        workbookRels: [["rX2", "theme", "theme/theme1.xml"]],
        parts: {
          "xl/theme/theme1.xml": "<a:theme><broken>",
          "docProps/core.xml": "<cp:coreProperties><broken>",
          "docProps/app.xml": "<Properties><broken>",
          "docProps/custom.xml": "<Properties><broken>",
        },
        override: {
          "_rels/.rels":
            `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
            `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/>` +
            `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
            `<Relationship Id="rId3" Type="${REL}/extended-properties" Target="docProps/app.xml"/>` +
            `<Relationship Id="rId4" Type="${REL}/custom-properties" Target="docProps/custom.xml"/>` +
            `</Relationships>`,
        },
      }),
    );
    // A broken core.xml is reported twice, as in 2.0.0: both core-properties relationship spellings match it.
    const kinds = new Set(r.warnings.filter((w) => w.code === "BROKEN_OPTIONAL_PART").map((w) => `${w.partKind} ${w.part}`));
    expect([...kinds].map((k) => k.split(" "))).toEqual([
      ["theme", "xl/theme/theme1.xml"],
      ["coreProperties", "docProps/core.xml"],
      ["extendedProperties", "docProps/app.xml"],
      ["customProperties", "docProps/custom.xml"],
    ]);
  });

  it("UNSUPPORTED_PART names the relationship kind", async () => {
    const r = await read(
      await build({
        sheets: [sheet, "<sheetData/>"],
        workbookRels: [["rX3", "vbaProject", "vbaProject.bin"]],
        sheetRels: { 0: [["rD", "drawing", "../drawings/drawing1.xml"]], 1: [["rD", "drawing", "../drawings/drawing2.xml"], ["rC", "comments", "../comments1.xml"]] },
      }),
    );
    expect(r.warnings.filter((w) => w.code === "UNSUPPORTED_PART").map((w) => w.partKind)).toEqual(["vbaProject", "drawing", "comments"]);
  });

  it("other warnings carry no partKind", async () => {
    const r = await read(await build({ sheets: ['<sheetData><row><c r="1A"/></row></sheetData>'] }));
    expect(r.warnings).toEqual([{ code: "INVALID_CELL_REF", message: 'Cell reference "1A" is not valid; the cell was skipped.', part: "xl/worksheets/sheet1.xml", sheet: "Sheet1" }]);
  });
});
