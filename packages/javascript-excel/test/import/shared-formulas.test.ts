// JSE-62: importDataset needs cell values, not formula text. It reads shared
// formulas without shifting them for every cell, and still recognises a
// SUBTOTAL totals row, also when that row's formulas are shared.
import { beforeEach, describe, expect, it } from "vitest";
import { toDataset } from "../../src/dataset";
import { importDataset } from "../../src/import";
import { shiftWork } from "../../src/internal/read/formula";
import { read } from "../../src/read";
import { build } from "../read/build";
import { bigSharedMaster, gridFile } from "../read/shared-formula-files";

beforeEach(() => {
  shiftWork.compiles = 0;
  shiftWork.compiledChars = 0;
  shiftWork.shifts = 0;
  shiftWork.shiftedChars = 0;
});

describe("the measured slow files (2.3.0: 1,000 × 100 took 5.4 s and 1.9 GB per import; 10,000 × 90 gave no result in 10 minutes)", () => {
  for (const [rows, cols] of [
    [1000, 100],
    [10_000, 90],
  ] as const) {
    it(`${rows.toLocaleString("en")} × ${cols} cells sharing one 999-character formula, maxCellTextLength 1000`, { timeout: 120_000 }, async () => {
      const bytes = await gridFile(rows, cols);
      const t0 = performance.now();
      const r = await importDataset(bytes, { limits: { maxCellTextLength: 1000 } });
      const ms = performance.now() - t0;
      expect(r.data).toHaveLength(rows);
      expect(r.columns).toHaveLength(cols);
      expect(r.data[0]!["H1"]).toBe(3);
      expect(r.data[rows - 1]![`H${cols}`]).toBe(rows + 1 + cols);
      expect(r.issues).toEqual([]);
      expect(r.warnings).toEqual([]);
      expect(r.meta.totalsRowSkipped).toBe(false);
      // The master is looked at once (to know which cells' references would leave the sheet); no formula is shifted.
      expect(shiftWork).toEqual({ compiles: 1, compiledChars: 999, shifts: 0, shiftedChars: 0 });
      expect(ms).toBeLessThan(rows === 1000 ? 10_000 : 60_000);
    });
  }

  it("a 1,048,576-character master with 1,000 children imports as in 2.3.0: the children keep the master's formula, no warning", { timeout: 30_000 }, async () => {
    const r = await importDataset(await bigSharedMaster(1_048_576, 1000), { header: false });
    expect(r.data).toHaveLength(1001);
    expect(r.data[1]).toEqual({ A: 2 });
    expect(r.warnings).toEqual([]);
    // The master is scanned once (to know which children's references would leave the sheet); nothing is shifted.
    expect(shiftWork).toEqual({ compiles: 1, compiledChars: 1_048_576, shifts: 0, shiftedChars: 0 });
  });
});

describe("a master longer than 8,192 characters: importDataset gives what 2.3.0 gives", () => {
  const header = '<row r="1"><c r="A1" t="inlineStr"><is><t>Amount</t></is></c><c r="B1" t="inlineStr"><is><t>T</t></is></c></row>';
  const long = (prefix: string): string => `${prefix}${"A1+".repeat(2731)}1)`;

  it("a SUBTOTAL totals row whose only formula is a child of the long master is still skipped", async () => {
    expect(long("SUBTOTAL(109,").length).toBe(8208);
    const bytes = await build({
      sheets: [
        `<sheetData>${header}<row r="2"><c r="A2"><v>1</v></c><c r="B2"><f t="shared" ref="B2:B4" si="0">${long("SUBTOTAL(109,")}</f><v>1</v></c></row>` +
          '<row r="3"><c r="A3"><v>2</v></c><c r="B3"><v>2</v></c></row><row r="4"><c r="B4"><f t="shared" si="0"/><v>3</v></c></row></sheetData>',
      ],
    });
    const r = await importDataset(bytes);
    // 2.3.0: totalsRowSkipped true, 2 data rows, range A1:B4, no warning.
    expect(r.meta.totalsRowSkipped).toBe(true);
    expect(r.data.map((d) => ({ ...d }))).toEqual([
      { Amount: 1, T: 1 },
      { Amount: 2, T: 2 },
    ]);
    expect(r.meta.range).toBe("A1:B4");
    expect(r.warnings).toEqual([]);
  });

  it("a child without a cached value still counts its row", async () => {
    const bytes = await build({
      sheets: [`<sheetData>${header}<row r="2"><c r="A2"><v>1</v></c><c r="B2"><f t="shared" ref="B2:B3" si="0">${long("SUM(")}</f><v>1</v></c></row><row r="3"><c r="B3"><f t="shared" si="0"/></c></row></sheetData>`],
    });
    const r = await importDataset(bytes);
    // 2.3.0: range A1:B3, 2 data rows (the second all null), not a totals row, no warning.
    expect(r.meta.range).toBe("A1:B3");
    expect(r.data.map((d) => ({ ...d }))).toEqual([
      { Amount: 1, T: 1 },
      { Amount: null, T: null },
    ]);
    expect(r.meta.totalsRowSkipped).toBe(false);
    expect(r.warnings).toEqual([]);
  });
});

describe("skipTotals: 'auto' still recognises a SUBTOTAL totals row", () => {
  // Masters for si 7, 8 and 9 sit in row 1 far to the right, outside the range read.
  const masters =
    '<c r="X1"><f t="shared" si="9">SUBTOTAL(9,A1)+A1</f><v>0</v></c><c r="Y1"><f t="shared" si="8">AVERAGE(X1)</f><v>0</v></c><c r="Z1"><f t="shared" si="7">SUBTOTAL(9,Y1)</f><v>0</v></c>';
  const file = (totals: string) =>
    build({
      sheets: [
        `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1" t="inlineStr"><is><t>Qty</t></is></c><c r="C1" t="inlineStr"><is><t>Price</t></is></c>${masters}</row>` +
          '<row r="2"><c r="A2" t="inlineStr"><is><t>a</t></is></c><c r="B2"><v>1</v></c><c r="C2"><v>10</v></c></row>' +
          '<row r="3"><c r="A3" t="inlineStr"><is><t>b</t></is></c><c r="B3"><v>2</v></c><c r="C3"><v>20</v></c></row>' +
          `<row r="4"><c r="A4" t="inlineStr"><is><t>Total</t></is></c>${totals}</row></sheetData>`,
      ],
    });
  const cases: Array<[string, string, boolean]> = [
    ["plain formulas", '<c r="B4"><f>SUBTOTAL(109,B2:B3)</f><v>3</v></c><c r="C4"><f>SUBTOTAL(109,C2:C3)</f><v>30</v></c>', true],
    ["a shared formula: master and child", '<c r="B4"><f t="shared" ref="B4:C4" si="0">SUBTOTAL(109,B2:B3)</f><v>3</v></c><c r="C4"><f t="shared" si="0"/><v>30</v></c>', true],
    ["shared children whose master is elsewhere", '<c r="B4"><f t="shared" si="7"/><v>3</v></c><c r="C4"><f t="shared" si="7"/><v>30</v></c>', true],
    ["a shared formula that is not SUBTOTAL", '<c r="B4"><f t="shared" ref="B4:C4" si="0">SUM(B2:B3)</f><v>3</v></c><c r="C4"><f t="shared" si="0"/><v>30</v></c>', false],
    ["SUBTOTAL next to a shared child that is not", '<c r="B4"><f>SUBTOTAL(109,B2:B3)</f><v>3</v></c><c r="C4"><f t="shared" si="8"/><v>30</v></c>', false],
    ["SUBTOTAL next to a shared child whose references would leave the sheet (no formula, a warning)", '<c r="B4"><f>SUBTOTAL(109,B2:B3)</f><v>3</v></c><c r="C4"><f t="shared" si="9"/><v>30</v></c>', true],
    ["only such a shared child: no formula left, not a totals row", '<c r="C4"><f t="shared" si="9"/><v>30</v></c>', false],
  ];

  for (const [name, totals, skipped] of cases) {
    it(name, async () => {
      const bytes = await file(totals);
      const r = await importDataset(bytes, { range: "A1:C4" });
      expect(r.meta.totalsRowSkipped).toBe(skipped);
      expect(r.data).toHaveLength(skipped ? 2 : 3);
      // The same as toDataset on the full read with formulas.
      const full = await read(bytes);
      const s = full.workbook.sheets[0]!;
      expect(r.data.map((d) => ({ ...d }))).toEqual(toDataset(s, { range: "A1:C4" }).data.map((d) => ({ ...d })));
      expect(r.warnings).toEqual(full.warnings);
    });
  }
});

describe("a formula with no cached value still makes its cell count, as before", () => {
  it("shared children without <v> keep the row and the header detection unchanged", async () => {
    const bytes = await build({
      sheets: [
        '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>n</t></is></c><c r="B1" t="inlineStr"><is><t>double</t></is></c></row>' +
          '<row r="2"><c r="A2"><v>1</v></c><c r="B2"><f t="shared" ref="B2:B4" si="0">A2*2</f></c></row>' +
          '<row r="3"><c r="B3"><f t="shared" si="0"/></c></row><row r="4"><c r="B4"><f t="shared" si="0"/></c></row></sheetData>',
      ],
    });
    const r = await importDataset(bytes);
    const full = await read(bytes);
    expect(r.data).toEqual(toDataset(full.workbook.sheets[0]!).data);
    expect(r.data).toHaveLength(3);
    expect(r.meta.header.rows).toEqual([0]);
  });
});
