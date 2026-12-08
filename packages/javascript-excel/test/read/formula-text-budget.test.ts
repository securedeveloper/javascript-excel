// JSE-91: shared formula text counts against ReadLimits.maxTotalTextLength. The master cell's own
// text is free (the file holds it once); every other cell that takes text from the master is
// charged the length of the text it gets: a shifted copy (a new string per cell) or the master's
// text by reference (one string in the workbook, one copy per cell in a worker message or JSON).
// Only `read` with formulas on builds that text: importDataset, inspect and `formulas: false` charge nothing.
import { beforeEach, describe, expect, it } from "vitest";
import { LimitError } from "../../src/errors";
import { importDataset } from "../../src/import";
import { shiftWork } from "../../src/internal/read/formula";
import { inspect, read } from "../../src/read";
import { build } from "./build";

const MI = 1_048_576;

/** A master `f` at A1 with `ref` over the column, and `children` cells A2… that share it (si 0). */
function column(f: string, children: number, extra = ""): Promise<Uint8Array> {
  const rows: string[] = [`<row r="1"><c r="A1"><f t="shared" ref="A1:A${children + 1}" si="0">${f}</f><v>1</v></c></row>`];
  for (let r = 2; r <= children + 1; r++) rows.push(`<row r="${r}"><c r="A${r}"><f t="shared" si="0"/><v>${r}</v></c></row>`);
  return build({ sheets: [`<sheetData>${rows.join("")}${extra}</sheetData>`] });
}

/** `first+C1+C1+…` of about `len` characters: every term after the first is a relative or an absolute reference. */
function longFormula(len: number, term: string): string {
  return `B1${`+${term}`.repeat(Math.floor((len - 2) / (term.length + 1)))}`;
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

const at = (max: number) => ({ limits: { maxTotalTextLength: max } });

/** Passes at `charge` and refuses at `charge - 1` with value `charge`. */
async function exactCharge(bytes: Uint8Array, charge: number): Promise<void> {
  await expect(read(bytes, at(charge))).resolves.toBeDefined();
  const err = await rejection(read(bytes, at(charge - 1)));
  expect(err).toBeInstanceOf(LimitError);
  expect(err).toMatchObject({ code: "LIMIT_EXCEEDED", details: { limit: "maxTotalTextLength", value: charge, max: charge - 1 } });
  expect((err as Error).message).toContain("shared formula");
}

function formulas(result: Awaited<ReturnType<typeof read>>): Array<string | undefined> {
  const out: Array<string | undefined> = [];
  for (const row of result.workbook.sheets[0]!.rows) for (const c of row ?? []) if (c) out.push(c.formula);
  return out;
}

beforeEach(() => {
  shiftWork.compiles = 0;
  shiftWork.compiledChars = 0;
  shiftWork.shifts = 0;
  shiftWork.shiftedChars = 0;
});

describe("maxTotalTextLength: shared formula text (JSE-91)", () => {
  it("charges every shifted copy its own length; the master's text is free", async () => {
    // B1+C1 at A1; A2…A9 get B2+C2 … B9+C9 (5 characters each), A10 and A11 get B10+C10, B11+C11 (7 each).
    const bytes = await column("B1+C1", 10);
    const r = await read(bytes, at(8 * 5 + 2 * 7));
    expect(formulas(r)).toEqual(["B1+C1", "B2+C2", "B3+C3", "B4+C4", "B5+C5", "B6+C6", "B7+C7", "B8+C8", "B9+C9", "B10+C10", "B11+C11"]);
    await exactCharge(bytes, 8 * 5 + 2 * 7);
  });

  it("charges the master's text taken by reference (no relative references) once per cell that shares it", async () => {
    const bytes = await column("$B$1+$C$1", 7);
    expect(formulas(await read(bytes))).toEqual(Array.from({ length: 8 }, () => "$B$1+$C$1"));
    await exactCharge(bytes, 7 * 9);
  });

  it("a master nobody shares, plain formulas and array formulas are not charged", async () => {
    const sheet = `<sheetData><row r="1"><c r="A1"><f t="shared" ref="A1:A1" si="0">B1+C1</f><v>1</v></c><c r="B1"><f>SUM(C1:D1)</f><v>1</v></c><c r="C1"><f>SUM(C1:D1)</f><v>1</v></c><c r="D1"><f t="array" ref="D1:D2">C1:C2*2</f><v>1</v></c></row></sheetData>`;
    const r = await read(await build({ sheets: [sheet] }), at(1));
    expect(formulas(r)).toEqual(["B1+C1", "SUM(C1:D1)", "SUM(C1:D1)", "C1:C2*2"]);
  });

  it("a master defined again under the same si is free again; its cells are charged the new text", async () => {
    const sheet = `<sheetData>
      <row r="1"><c r="A1"><f t="shared" ref="A1:A2" si="0">B1</f><v>1</v></c></row>
      <row r="2"><c r="A2"><f t="shared" si="0"/><v>1</v></c></row>
      <row r="3"><c r="A3"><f t="shared" ref="A3:A5" si="0">$B$1*100</f><v>1</v></c></row>
      <row r="4"><c r="A4"><f t="shared" si="0"/><v>1</v></c></row>
      <row r="5"><c r="A5"><f t="shared" si="0"/><v>1</v></c></row>
    </sheetData>`;
    const bytes = await build({ sheets: [sheet] });
    expect(formulas(await read(bytes))).toEqual(["B1", "B2", "$B$1*100", "$B$1*100", "$B$1*100"]);
    await exactCharge(bytes, 2 + 2 * 8);
  });

  it("a cell that gets no formula text is not charged (no master, an over-long master, a reference shifted off the sheet)", async () => {
    const long = longFormula(8300, "C1");
    const sheet = `<sheetData>
      <row r="1"><c r="A1"><f t="shared" si="7"/><v>1</v></c><c r="B1"><f t="shared" ref="B1:B2" si="1">${long}</f><v>1</v></c><c r="C1"><f t="shared" ref="C1:C2" si="2">XFD1048576</f><v>1</v></c></row>
      <row r="2"><c r="B2"><f t="shared" si="1"/><v>1</v></c><c r="C2"><f t="shared" si="2"/><v>1</v></c></row>
    </sheetData>`;
    const r = await read(await build({ sheets: [sheet] }), at(1));
    expect(formulas(r)).toEqual([undefined, long, "XFD1048576", undefined, undefined]);
    expect(r.warnings.filter((w) => w.code === "SHARED_FORMULA_UNRESOLVED")).toHaveLength(3);
  });

  it("a sharing cell written twice is charged for both, and one at the master's own position is charged too", async () => {
    const sheet = `<sheetData>
      <row r="1"><c r="A1"><f t="shared" ref="A1:A2" si="0">B1+C1</f><v>1</v></c><c r="A1"><f t="shared" si="0"/><v>1</v></c></row>
      <row r="2"><c r="A2"><f t="shared" si="0"/><v>1</v></c><c r="A2"><f t="shared" si="0"/><v>1</v></c></row>
    </sheetData>`;
    const bytes = await build({ sheets: [sheet] });
    expect(formulas(await read(bytes))).toEqual(["B1+C1", "B2+C2"]);
    await exactCharge(bytes, 3 * 5);
  });

  it("is one budget with the shared strings taken again", async () => {
    // Shared string 0 (10 characters) in B1…B4: 3 repeats = 30. Formula copies A2…A4: 3 x 5 = 15.
    const rows: string[] = [];
    for (let r = 1; r <= 4; r++) rows.push(`<row r="${r}"><c r="A${r}"><f t="shared" ${r === 1 ? 'ref="A1:A4" ' : ""}si="0">${r === 1 ? "C1+D1" : ""}</f><v>1</v></c><c r="B${r}" t="s"><v>0</v></c></row>`);
    const bytes = await build({ sheets: [`<sheetData>${rows.join("")}</sheetData>`], sharedStrings: ["0123456789"] });
    await expect(read(bytes, at(45))).resolves.toBeDefined();
    await expect(read(bytes, at(44))).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", details: { limit: "maxTotalTextLength", max: 44 } });
  });

  it("charges nothing where no formula text is built: formulas off, importDataset, inspect", async () => {
    for (const f of ["B1+C1", "$B$1+$C$1"]) {
      const bytes = await column(f, 50);
      const off = await read(bytes, { formulas: false, ...at(1) });
      expect(formulas(off).every((x) => x === undefined)).toBe(true);
      expect((await importDataset(bytes, { header: false, ...at(1) })).data).toHaveLength(51);
      await expect(inspect(bytes, at(1))).resolves.toBeDefined();
    }
  });

  it("Infinity turns the charge off", async () => {
    await expect(read(await column("B1+C1", 50), at(Number.POSITIVE_INFINITY))).resolves.toBeDefined();
  });
});

describe("maxTotalTextLength: the measured files are refused at the defaults (JSE-91)", () => {
  const limit = { code: "LIMIT_EXCEEDED", details: { limit: "maxTotalTextLength", max: 256 * MI } };

  it("shifted copies: an 8,189-character master shared by 40,000 cells stops near the budget", { timeout: 120_000 }, async () => {
    // 2.7.0 read this to the end: 10,000 cells built 160 M characters, 40,000 would build 660 M.
    const bytes = await column(longFormula(8189, "C1"), 40_000);
    const err = await rejection(read(bytes));
    expect(err).toBeInstanceOf(LimitError);
    expect(err).toMatchObject(limit);
    const value = (err as LimitError).details!.value as number;
    // At most one cell's text past the budget (a copy here has under 20,000 characters), and no copy is built after the refusal.
    expect(value).toBeLessThanOrEqual(256 * MI + 20_000);
    expect(shiftWork.shiftedChars).toBeLessThanOrEqual(value);
    await expect(importDataset(bytes, { header: false })).resolves.toMatchObject({ data: { length: 40_001 } });
    await expect(inspect(bytes)).resolves.toBeDefined();
    await expect(read(bytes, { formulas: false })).resolves.toBeDefined();
  });

  it("the master by reference: 8,188 characters without relative references shared by 40,000 cells", { timeout: 120_000 }, async () => {
    // One string in the workbook, but 327 M characters once a worker message or JSON carries it per cell.
    const bytes = await column(longFormula(8189, "$C$1"), 40_000);
    const err = await rejection(read(bytes));
    expect(err).toMatchObject(limit);
    expect((err as LimitError).details!.value as number).toBeLessThanOrEqual(256 * MI + 8188);
    await expect(importDataset(bytes, { header: false })).resolves.toMatchObject({ data: { length: 40_001 } });
  });

  it("a filled-down column of the usual size is far from the budget (100,000 cells of 22 to 42 characters)", { timeout: 120_000 }, async () => {
    const bytes = await column("IF(B1>0,C1*D1,$E$1)+F1", 100_000);
    const r = await read(bytes);
    let chars = 0;
    for (const f of formulas(r)) chars += f!.length;
    expect(chars).toBeLessThan(4 * MI);
    // The same file one character under what it charges is refused: the count is exact.
    await expect(read(bytes, at(chars - 22 - 1))).rejects.toMatchObject({ details: { limit: "maxTotalTextLength", value: chars - 22 } });
  });
});
