// ReadOptions.rawText: the stored <v> text of number and ISO-date cells (JSE-39).
import { describe, expect, it } from "vitest";
import type { Cell, Sheet } from "../../src/model";
import { toDataset } from "../../src/dataset";
import { read, type ReadOptions } from "../../src/read";
import { toUint8Array } from "../../src/write";
import { build, numFmtStyles } from "./build";

const at = (s: Sheet<Cell>, ref: string): Cell | undefined => {
  const m = /^([A-Z]+)(\d+)$/.exec(ref)!;
  let c = 0;
  for (const ch of m[1]!) c = c * 26 + ch.charCodeAt(0) - 64;
  return s.rows[Number(m[2]) - 1]?.[c - 1];
};

// Style 0: General; 1: date (id 14); 2: a plain number format (id 2, "0.00").
const STYLES = numFmtStyles({}, [0, 14, 2]);

const CELLS =
  '<sheetData><row r="1">' +
  '<c r="A1"><v>1234567890123456789</v></c>' +
  '<c r="B1"><v>50.30</v></c>' +
  '<c r="C1"><v>1E-7</v></c>' +
  '<c r="D1"><v>650.09999999999991</v></c>' +
  '<c r="E1"><v>-0</v></c>' +
  '<c r="F1" t="n"><v>0.1</v></c>' +
  '<c r="G1"><v> 42 </v></c>' +
  '<c r="H1"><v>1&#46;50</v></c>' +
  '<c r="I1" t="d"><v>2024-01-15</v></c>' +
  '<c r="J1" t="d"><v>2024-01-15T10:30:00.123456Z</v></c>' +
  '<c r="K1"><f>0.1+0.2</f><v>0.30000000000000004</v></c>' +
  '<c r="L1" s="1"><v>45306.50</v></c>' +
  '<c r="M1" t="b"><v>1</v></c>' +
  '<c r="N1" t="s"><v>0</v></c>' +
  '<c r="O1" t="e"><v>#N/A</v></c>' +
  '<c r="P1" s="2"><v></v></c>' +
  '<c r="Q1" t="str"><f>"a"&amp;"b"</f><v>ab</v></c>' +
  '<c r="R1" t="d"><v>not a date</v></c>' +
  '<c r="S1"><v>abc</v></c>' +
  '<c r="T1" s="2"><v>  </v></c>' +
  '<c r="U1" t="inlineStr"><is><t> 7.0 </t></is></c>' +
  '<c r="V1" s="1"><v>60</v></c>' +
  "</row>" +
  '<row r="2"><c r="A2"><f t="shared" ref="A2:A3" si="0">B2*2</f><v>2.50</v></c><c r="B2"><f>NA()</f><v>7.000</v></c></row>' +
  '<row r="3"><c r="A3"><f t="shared" si="0"/><v>5.0</v></c></row>' +
  "</sheetData>";

const fixture = () => build({ styles: STYLES, sharedStrings: ["text"], sheets: [CELLS] });
const sheet0 = async (o?: ReadOptions) => (await read(await fixture(), { dateZone: "utc", ...o })).workbook.sheets[0]!;

describe("ReadOptions.rawText", () => {
  it("number cells keep value as a number and add the stored <v> text exactly", async () => {
    const s = await sheet0({ rawText: true });
    const expected: Array<[string, number, string]> = [
      ["A1", 1234567890123456800, "1234567890123456789"],
      ["B1", 50.3, "50.30"],
      ["C1", 1e-7, "1E-7"],
      ["D1", 650.0999999999999, "650.09999999999991"],
      ["E1", -0, "-0"],
      ["F1", 0.1, "0.1"],
      ["G1", 42, " 42 "],
      ["H1", 1.5, "1.50"],
    ];
    for (const [ref, value, text] of expected) {
      expect(at(s, ref), ref).toEqual({ type: "number", value, rawText: text });
    }
    expect(Object.is(at(s, "E1")!.value, -0)).toBe(true);
  });

  it("ISO-date cells (t=\"d\") keep the Date and add the stored text, with dates 'date' and 'serial'", async () => {
    for (const dates of ["date", "serial"] as const) {
      const s = await sheet0({ rawText: true, dates });
      expect(at(s, "I1")).toEqual({ type: "date", value: new Date(Date.UTC(2024, 0, 15)), rawText: "2024-01-15" });
      expect(at(s, "J1")).toEqual({ type: "date", value: new Date(Date.UTC(2024, 0, 15, 10, 30, 0, 123)), rawText: "2024-01-15T10:30:00.123456Z" });
      // Text that is not an ISO date is a string either way; rawText is still set.
      expect(at(s, "R1")).toEqual({ type: "string", value: "not a date", rawText: "not a date" });
    }
  });

  it("date-formatted serials: the text is the stored serial, with dates 'date' and 'serial'", async () => {
    const asDate = await sheet0({ rawText: true });
    expect(at(asDate, "L1")).toEqual({ type: "date", value: new Date(Date.UTC(2024, 0, 15, 12)), rawText: "45306.50", style: { numFmt: 14 } });
    // Serial 60 (the 1900 leap-year bug) stays a number with a warning.
    expect(at(asDate, "V1")).toEqual({ type: "number", value: 60, rawText: "60", style: { numFmt: 14 } });
    const asSerial = await sheet0({ rawText: true, dates: "serial" });
    expect(at(asSerial, "L1")).toEqual({ type: "number", value: 45306.5, rawText: "45306.50", style: { numFmt: 14 } });
  });

  it("formula cells: rawText is the cached <v> text, for plain and shared formulas, with formulas on or off", async () => {
    const s = await sheet0({ rawText: true });
    expect(at(s, "K1")).toEqual({ type: "number", value: 0.30000000000000004, formula: "0.1+0.2", rawText: "0.30000000000000004" });
    expect(at(s, "A2")).toEqual({ type: "number", value: 2.5, formula: "B2*2", rawText: "2.50" });
    expect(at(s, "A3")).toEqual({ type: "number", value: 5, formula: "B3*2", rawText: "5.0" });
    expect(at(s, "B2")).toEqual({ type: "number", value: 7, formula: "NA()", rawText: "7.000" });
    const noFormulas = await sheet0({ rawText: true, formulas: false });
    expect(at(noFormulas, "A3")).toEqual({ type: "number", value: 5, rawText: "5.0" });
    const array = await read(await build({ sheets: ['<sheetData><row r="1"><c r="A1"><f t="array" ref="A1:A2">B1:B2*1</f><v>2.50</v></c></row></sheetData>'] }), { rawText: true });
    expect(array.workbook.sheets[0]!.rows[0]![0]).toEqual({ type: "number", value: 2.5, formula: "B1:B2*1", arrayRef: "A1:A2", rawText: "2.50" });
  });

  it("booleans, strings, errors and empty <v> are unchanged", async () => {
    const on = await sheet0({ rawText: true });
    const off = await sheet0();
    for (const ref of ["M1", "N1", "O1", "P1", "Q1", "T1", "U1"]) {
      expect(at(on, ref), ref).toEqual(at(off, ref));
      expect(at(on, ref) && "rawText" in at(on, ref)!, ref).toBe(false);
    }
    expect(at(on, "M1")).toEqual({ type: "boolean", value: true });
    expect(at(on, "U1")).toEqual({ type: "string", value: " 7.0 " });
    // An empty or blank number <v> has no value, so no text either.
    expect(at(on, "P1")).toEqual({ type: "empty", style: { numFmt: 2 } });
    expect(at(on, "T1")).toEqual({ type: "empty", style: { numFmt: 2 } });
    // The same for an ISO-date cell: its value stays the (empty or blank) string.
    for (const v of ["", "  "]) {
      const blank = await read(await build({ sheets: [`<sheetData><row r="1"><c r="A1" t="d"><v>${v}</v></c></row></sheetData>`] }), { rawText: true });
      const plain = await read(await build({ sheets: [`<sheetData><row r="1"><c r="A1" t="d"><v>${v}</v></c></row></sheetData>`] }));
      expect(blank.workbook.sheets[0]!.rows[0]?.[0]).toEqual(plain.workbook.sheets[0]!.rows[0]?.[0]);
      expect(JSON.stringify(blank.workbook)).not.toContain("rawText");
    }
    // A <v> that is not a finite number was already returned as its text.
    expect(at(on, "S1")).toEqual({ type: "string", value: "abc", rawText: "abc" });
  });

  it("off (default or false): the model is exactly what 2.0.0 returns, with no rawText key", async () => {
    const def = await read(await fixture(), { dateZone: "utc" });
    const off = await read(await fixture(), { dateZone: "utc", rawText: false });
    expect(off).toEqual(def);
    expect(JSON.stringify(def.workbook.sheets[0]!.rows)).not.toContain("rawText");
    // Recorded from javascript-excel 2.0.0 before the option existed.
    expect(JSON.stringify(def)).toMatchInlineSnapshot(`"{"workbook":{"sheets":[{"name":"Sheet1","rows":[[{"type":"number","value":1234567890123456800},{"type":"number","value":50.3},{"type":"number","value":1e-7},{"type":"number","value":650.0999999999999},{"type":"number","value":0},{"type":"number","value":0.1},{"type":"number","value":42},{"type":"number","value":1.5},{"type":"date","value":"2024-01-15T00:00:00.000Z"},{"type":"date","value":"2024-01-15T10:30:00.123Z"},{"type":"number","value":0.30000000000000004,"formula":"0.1+0.2"},{"type":"date","value":"2024-01-15T12:00:00.000Z","style":{"numFmt":14}},{"type":"boolean","value":true},{"type":"string","value":"text"},{"type":"error","value":{"error":"#N/A"}},{"type":"empty","style":{"numFmt":2}},{"type":"string","value":"ab","formula":"\\"a\\"&\\"b\\""},{"type":"string","value":"not a date"},{"type":"string","value":"abc"},{"type":"empty","style":{"numFmt":2}},{"type":"string","value":" 7.0 "},{"type":"number","value":60,"style":{"numFmt":14}}],[{"type":"number","value":2.5,"formula":"B2*2"},{"type":"number","value":7,"formula":"NA()"}],[{"type":"number","value":5,"formula":"B3*2"}]],"dimension":"A1:V3"}]},"warnings":[{"code":"INVALID_DATE_SERIAL","message":"Cell V1 has a date format but 60 is not a valid date serial; it was returned as a number.","part":"xl/worksheets/sheet1.xml","sheet":"Sheet1","ref":"V1"}]}"`);
  });

  it("only rawText differs between on and off", async () => {
    const on = await sheet0({ rawText: true });
    const off = await sheet0();
    const strip = (s: Sheet<Cell>) => s.rows.map((r) => r?.map((c) => (c ? Object.fromEntries(Object.entries(c).filter(([k]) => k !== "rawText")) : c)));
    expect(strip(on)).toEqual(strip(off));
  });

  it("works with maxRows (deferred shared strings) and sheet selection", async () => {
    const bytes = await fixture();
    const capped = (await read(bytes, { dateZone: "utc", rawText: true, maxRows: 1 })).workbook.sheets[0]!;
    expect(at(capped, "A1")?.rawText).toBe("1234567890123456789");
    expect(at(capped, "N1")).toEqual({ type: "string", value: "text" });
    expect(capped.rows.length).toBe(1);
    const picked = (await read(bytes, { rawText: true, sheets: [0], styles: false })).workbook.sheets[0]!;
    expect(at(picked, "B1")?.rawText).toBe("50.30");
  });

  it("toDataset with cells passes rawText through", async () => {
    const s = await sheet0({ rawText: true });
    const sheet: Sheet<Cell> = { name: "S", rows: [[{ type: "string", value: "amount" }], [at(s, "B1")!]] };
    const { data } = toDataset(sheet, { values: "cell" });
    expect(data[0]).toEqual({ amount: { type: "number", value: 50.3, rawText: "50.30" } });
  });

  it("a cell read with rawText writes like one without it (the writer ignores rawText)", async () => {
    const s = await sheet0({ rawText: true });
    const off = await sheet0();
    const opts = { dateZone: "utc" as const };
    const a = await toUint8Array({ properties: { created: new Date(0), modified: new Date(0) }, sheets: [{ name: "S", rows: s.rows }] }, opts);
    const b = await toUint8Array({ properties: { created: new Date(0), modified: new Date(0) }, sheets: [{ name: "S", rows: off.rows }] }, opts);
    expect(a).toEqual(b);
  });

  it("a non-boolean rawText is a TypeError", async () => {
    const bytes = await fixture();
    await expect(read(bytes, { rawText: "yes" as unknown as boolean })).rejects.toThrow(new TypeError("rawText must be a boolean, got string"));
  });

  it("works on files written by the writer", async () => {
    const bytes = await toUint8Array({ sheets: [{ name: "S", rows: [[0.1, 1 / 3, -0, 1e21, new Date(Date.UTC(2024, 0, 15))]] }] }, { dateZone: "utc" });
    const s = (await read(bytes, { dateZone: "utc", rawText: true })).workbook.sheets[0]!;
    expect(s.rows[0]!.map((c) => c?.rawText)).toEqual(["0.1", "0.3333333333333333", "0", "1e+21", "45306"]);
  });
});
