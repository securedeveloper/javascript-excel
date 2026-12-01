// JSE-62: shared formulas cost time and memory proportional to the text they
// produce, a master longer than Excel's formula limit is not expanded, and each
// shifted formula counts against maxCellTextLength.
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_SHARED_FORMULA_LENGTH, shiftFormula, shiftWork } from "../../src/internal/read/formula";
import type { Cell, Sheet } from "../../src/model";
import { read } from "../../src/read";
import { build } from "./build";
import { bigSharedMaster, gridFile, gridFormula, masterText } from "./shared-formula-files";

const at = (s: Sheet<Cell>, ref: string): Cell | undefined => {
  const m = /^([A-Z]+)(\d+)$/.exec(ref)!;
  let c = 0;
  for (const ch of m[1]!) c = c * 26 + ch.charCodeAt(0) - 64;
  return s.rows[Number(m[2]) - 1]?.[c - 1];
};

beforeEach(() => {
  shiftWork.compiles = 0;
  shiftWork.compiledChars = 0;
  shiftWork.shifts = 0;
  shiftWork.shiftedChars = 0;
});

describe("a master longer than Excel's formula limit (8,192 characters) is not expanded", () => {
  it("the limit is Excel's", () => {
    expect(MAX_SHARED_FORMULA_LENGTH).toBe(8192);
  });

  for (const children of [10, 100, 1000]) {
    it(`a 1,048,576-character master with ${children} children (2.2.0: 10 → 2.2 s / 314 MB, 100 → 26.7 s / 2.9 GB, 1,000 → out of memory)`, { timeout: 30_000 }, async () => {
      const bytes = await bigSharedMaster(1_048_576, children);
      expect(bytes.length).toBeLessThan(16_000);
      const t0 = performance.now();
      const { workbook, warnings } = await read(bytes);
      const ms = performance.now() - t0;
      const s = workbook.sheets[0]!;
      // The master keeps its own text, as any formula within maxCellTextLength.
      expect(at(s, "A1")!.formula!.length).toBe(1_048_576);
      // Children keep their cached value, without a formula.
      expect(at(s, "A2")).toEqual({ type: "number", value: 2 });
      expect(at(s, `A${children + 1}`)).toEqual({ type: "number", value: children + 1 });
      const unresolved = warnings.filter((w) => w.code === "SHARED_FORMULA_UNRESOLVED");
      expect(unresolved.length).toBe(Math.min(children, 1000));
      expect(unresolved[0]).toMatchObject({ ref: "A2", sheet: "Sheet1", part: "xl/worksheets/sheet1.xml" });
      expect(unresolved[0]!.message).toBe("The shared formula of cell A2 could not be resolved: its master formula in cell A1 has 1048576 characters, more than Excel's limit of 8192; only its cached value was read.");
      // No work on the master's text at all.
      expect(shiftWork).toEqual({ compiles: 0, compiledChars: 0, shifts: 0, shiftedChars: 0 });
      expect(ms).toBeLessThan(5_000);
    });
  }

  it("at 8,192 characters a master is expanded, at 8,193 it is not", async () => {
    for (const [len, expanded] of [
      [8192, true],
      [8193, false],
    ] as const) {
      const { workbook, warnings } = await read(await bigSharedMaster(len, 2));
      const a3 = at(workbook.sheets[0]!, "A3")!;
      if (expanded) {
        expect(a3.formula).toBe(masterText(len).replaceAll("A1", "A3"));
        expect(warnings).toEqual([]);
      } else {
        expect(a3.formula).toBeUndefined();
        expect(warnings.map((w) => w.code)).toEqual(["SHARED_FORMULA_UNRESOLVED", "SHARED_FORMULA_UNRESOLVED"]);
      }
    }
  });

  it("with formulas: false nothing is warned", async () => {
    const { workbook, warnings } = await read(await bigSharedMaster(1_048_576, 10), { formulas: false });
    expect(at(workbook.sheets[0]!, "A1")).toEqual({ type: "number", value: 1 });
    expect(warnings).toEqual([]);
  });
});

describe("each shifted formula counts against maxCellTextLength", () => {
  const file = (childRef: string) =>
    build({
      sheets: [`<sheetData><row r="1"><c r="A1"><f t="shared" ref="A1:B100000" si="0">A1+B1</f><v>1</v></c></row><row r="${childRef.replace(/^[A-Z]+/, "")}"><c r="${childRef}"><f t="shared" si="0"/><v>2</v></c></row></sheetData>`],
    });

  it("a shifted formula at the limit reads", async () => {
    // A1+B1 (5) shifted to row 10000: A10000+B10000 (13).
    const { workbook } = await read(await file("A10000"), { limits: { maxCellTextLength: 13 } });
    expect(at(workbook.sheets[0]!, "A10000")!.formula).toBe("A10000+B10000");
  });

  it("one character over: the cell keeps its cached value with a warning, nothing is built and the read goes on (2.3.0 read the file)", async () => {
    const { workbook, warnings } = await read(await file("A10000"), { limits: { maxCellTextLength: 12 } });
    expect(at(workbook.sheets[0]!, "A10000")).toEqual({ type: "number", value: 2 });
    expect(at(workbook.sheets[0]!, "A1")!.formula).toBe("A1+B1");
    expect(warnings).toEqual([
      {
        code: "SHARED_FORMULA_UNRESOLVED",
        message: "The shared formula of cell A10000 could not be resolved: shifted, it would have 13 characters, more than maxCellTextLength (12); only its cached value was read.",
        part: "xl/worksheets/sheet1.xml",
        sheet: "Sheet1",
        ref: "A10000",
      },
    ]);
    expect(shiftWork.shiftedChars).toBe(0);
  });

  it("the master's own text is still refused by the limit, as any cell text", async () => {
    await expect(read(await file("A10000"), { limits: { maxCellTextLength: 4 } })).rejects.toMatchObject({
      name: "LimitError",
      details: { limit: "maxCellTextLength", max: 4, ref: "A1" },
    });
  });

  it("with formulas: false the limit does not apply to text that is not built", async () => {
    const { workbook } = await read(await file("A10000"), { limits: { maxCellTextLength: 12 }, formulas: false });
    expect(at(workbook.sheets[0]!, "A10000")).toEqual({ type: "number", value: 2 });
  });
});

describe("the measured slow file: many cells sharing one 999-character formula", () => {
  it("1,000 × 100 cells, maxCellTextLength 1000: each shift costs its own length once (2.3.0: 5.4 s, 1.9 GB RSS per read)", { timeout: 60_000 }, async () => {
    const bytes = await gridFile(1000, 100);
    expect(bytes.length).toBeLessThan(1_000_000);
    const t0 = performance.now();
    const { workbook } = await read(bytes, { limits: { maxCellTextLength: 1000 } });
    const ms = performance.now() - t0;
    const s = workbook.sheets[0]!;
    const f = gridFormula(1000);
    expect(f.length).toBe(999);
    expect(at(s, "A2")!.formula).toBe(f);
    expect(at(s, "B3")!.formula).toBe(f.replaceAll("AA10000", "AB10001").replaceAll("AB10000", "AC10001"));
    expect(at(s, "CV1001")!.formula).toBe(f.replaceAll("AA10000", "DV10999").replaceAll("AB10000", "DW10999"));
    let n = 0;
    for (const row of s.rows) for (const c of row ?? []) if (c?.formula !== undefined) n++;
    expect(n).toBe(100_000);
    // One compile of the master, then 99,999 shifts that build exactly their own text.
    expect(shiftWork.compiles).toBe(1);
    expect(shiftWork.compiledChars).toBe(999);
    expect(shiftWork.shifts).toBe(99_999);
    expect(shiftWork.shiftedChars).toBe(99_999 * 999);
    expect(ms).toBeLessThan(20_000);
  });

  it("10,000 × 90 cells, maxCellTextLength 1000, formulas off: no shared formula work", { timeout: 120_000 }, async () => {
    const bytes = await gridFile(10_000, 90);
    const t0 = performance.now();
    const { workbook } = await read(bytes, { limits: { maxCellTextLength: 1000 }, formulas: false });
    expect(performance.now() - t0).toBeLessThan(30_000);
    expect(at(workbook.sheets[0]!, "CL10001")).toEqual({ type: "number", value: 10_001 + 90 });
    expect(shiftWork).toEqual({ compiles: 0, compiledChars: 0, shifts: 0, shiftedChars: 0 });
  });

  it("10,000 × 90 cells whose shifted copies grow past maxCellTextLength 1000: those cells keep their cached values", { timeout: 120_000 }, async () => {
    // A1+A1+… (999 characters) at A2: the copies in rows 2…10, columns A…Z keep 999 characters
    // (B1+B1+…, A9+A9+…); every other copy gains a digit or a letter per reference (AA1+…, A10+…).
    const bytes = await gridFile(10_000, 90, masterText(999));
    const { workbook, warnings } = await read(bytes, { limits: { maxCellTextLength: 1000 } });
    const s = workbook.sheets[0]!;
    expect(shiftWork.shifts).toBe(9 * 26 - 1);
    expect(shiftWork.shiftedChars).toBe((9 * 26 - 1) * 999);
    expect(at(s, "Z10")!.formula).toBe(shiftFormula(masterText(999), 8, 25));
    expect(at(s, "Z10")!.formula!.length).toBe(999);
    expect(at(s, "AA2")).toEqual({ type: "number", value: 2 + 27 });
    expect(at(s, "A11")).toEqual({ type: "number", value: 11 + 1 });
    const kept = warnings.filter((w) => w.code === "SHARED_FORMULA_UNRESOLVED").length;
    const dropped = warnings.find((w) => w.code === "WARNINGS_TRUNCATED")?.dropped?.byCode.SHARED_FORMULA_UNRESOLVED ?? 0;
    expect(kept + dropped).toBe(900_000 - 1 - (9 * 26 - 1));
  });
});

describe("ordinary shared formulas read as before", () => {
  it("relative, absolute and mixed references, ranges, other sheets, strings and names", async () => {
    const master = `SUM($A$1:B1)+'My Sheet'!C1*Sheet2!$D1+E$1&"F1 G2"&TaxRate+SUM(H:H)+SUM(2:2)+Table1[@Col]`;
    const { workbook, warnings } = await read(
      await build({
        sheets: [
          `<sheetData><row r="2"><c r="J2"><f t="shared" ref="J2:K4" si="3">${master.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}</f><v>1</v></c><c r="K2"><f t="shared" si="3"/><v>2</v></c></row>` +
            `<row r="4"><c r="K4"><f t="shared" si="3"/><v>3</v></c></row></sheetData>`,
        ],
      }),
    );
    const s = workbook.sheets[0]!;
    expect(at(s, "J2")!.formula).toBe(master);
    expect(at(s, "K2")!.formula).toBe(`SUM($A$1:C1)+'My Sheet'!D1*Sheet2!$D1+F$1&"F1 G2"&TaxRate+SUM(I:I)+SUM(2:2)+Table1[@Col]`);
    expect(at(s, "K4")!.formula).toBe(`SUM($A$1:C3)+'My Sheet'!D3*Sheet2!$D3+F$1&"F1 G2"&TaxRate+SUM(I:I)+SUM(4:4)+Table1[@Col]`);
    expect(warnings).toEqual([]);
  });

  it("at the sheet's edges: the last row and column shift, one further is unresolved", async () => {
    const { workbook, warnings } = await read(
      await build({
        sheets: [
          `<sheetData><row r="1"><c r="A1"><f t="shared" ref="A1:B2" si="0">XFC1048575+A1</f><v>1</v></c><c r="B1"><f t="shared" si="0"/><v>2</v></c></row>` +
            `<row r="2"><c r="A2"><f t="shared" si="0"/><v>3</v></c><c r="C3"><f t="shared" si="0"/><v>4</v></c></row></sheetData>`,
        ],
      }),
    );
    const s = workbook.sheets[0]!;
    expect(at(s, "B1")!.formula).toBe("XFD1048575+B1");
    expect(at(s, "A2")!.formula).toBe("XFC1048576+A2");
    expect(at(s, "C3")).toEqual({ type: "number", value: 4 });
    expect(warnings).toMatchObject([{ code: "SHARED_FORMULA_UNRESOLVED", ref: "C3", message: "The shared formula of cell C3 could not be resolved; only its cached value was read." }]);
  });

  it("a master redefined with the same si replaces the earlier one", async () => {
    const { workbook } = await read(
      await build({
        sheets: [
          `<sheetData><row r="1"><c r="A1"><f t="shared" si="0">A5</f><v>1</v></c><c r="B1"><f t="shared" si="0"/><v>1</v></c></row>` +
            `<row r="2"><c r="A2"><f t="shared" si="0">Z9*2</f><v>1</v></c><c r="B2"><f t="shared" si="0"/><v>1</v></c></row></sheetData>`,
        ],
      }),
    );
    const s = workbook.sheets[0]!;
    expect([at(s, "B1")!.formula, at(s, "B2")!.formula]).toEqual(["B5", "AA9*2"]);
  });
});
