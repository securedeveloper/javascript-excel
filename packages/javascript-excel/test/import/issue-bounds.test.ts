// JSE-58: importDataset's issues stay small however long the cell text is,
// and their number is bounded by maxIssues.
import { describe, expect, it } from "vitest";
import { coerceColumns, importDataset, type ImportIssue } from "../../src/import";
import { DEFAULT_READ_LIMITS } from "../../src/read";
import { build, letters } from "../read/build";

const col = (i: number): string => String.fromCharCode(65 + i);
const totalChars = (issues: ImportIssue[]): number => issues.reduce((n, i) => n + i.message.length, 0);

/** One shared string of `len` characters used as the only cell of `rows` data rows, under the header "date". */
function oneLongString(len: number, rows: number): Promise<Uint8Array> {
  let sd = '<row r="1"><c r="A1" t="s"><v>0</v></c></row>';
  for (let r = 2; r <= rows + 1; r++) sd += `<row r="${r}"><c r="A${r}" t="s"><v>1</v></c></row>`;
  return build({ sheets: [`<sheetData>${sd}</sheetData>`], sharedStrings: ["date", letters(len)] });
}

/** `cols` columns c0..cN, every data cell the same `len`-character shared string. */
function longEverywhere(len: number, cols: number, rows: number): Promise<Uint8Array> {
  let sd = `<row r="1">${Array.from({ length: cols }, (_, i) => `<c r="${col(i)}1" t="s"><v>${i + 1}</v></c>`).join("")}</row>`;
  for (let r = 2; r <= rows + 1; r++) sd += `<row r="${r}">${Array.from({ length: cols }, (_, i) => `<c r="${col(i)}${r}" t="s"><v>0</v></c>`).join("")}</row>`;
  return build({ sheets: [`<sheetData>${sd}</sheetData>`], sharedStrings: [letters(len), ...Array.from({ length: cols }, (_, i) => `c${i}`)] });
}

describe("the measured hostile files (JSE-58)", () => {
  it("a 16,000,000-character shared string is refused by the default maxCellTextLength", async () => {
    const bytes = await oneLongString(16_000_000, 20);
    expect(bytes.length).toBeLessThan(400_000);
    await expect(importDataset(bytes, { types: { date: "date" } })).rejects.toMatchObject({ name: "LimitError", details: { limit: "maxCellTextLength" } });
  });

  it("with the limit raised, 10,000 TYPE issues on that string stay short (2.2.0: 160 billion characters, out of memory)", { timeout: 60_000 }, async () => {
    const bytes = await oneLongString(16_000_000, 10_000);
    // The file repeats one long shared string in every cell, which maxTotalTextLength (JSE-63) refuses at
    // its default; this test is about the issue messages, so the budget is off.
    const r = await importDataset(bytes, { types: { date: "date" }, limits: { maxCellTextLength: 16_000_000, maxTotalTextLength: Number.POSITIVE_INFINITY } });
    expect(r.issues).toHaveLength(10_000);
    for (const i of r.issues) expect(i.message.length).toBeLessThanOrEqual(120);
    expect(r.issues[0]).toMatchObject({ row: 2, field: "date", column: "date", ref: "A2", code: "TYPE", severity: "error" });
    expect(r.issues[0]!.message).toMatch(/^A2: "[a-z]{64}"… \(16000000 characters\) is not a date\.$/);
    expect(totalChars(r.issues)).toBeLessThan(1_200_000);
  });

  it("a 60,000-character string in every column: 20,000 issues of at most 120 characters (2.2.0: 1.2 billion)", { timeout: 60_000 }, async () => {
    const bytes = await longEverywhere(60_000, 20, 1000);
    const types = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`c${i}`, "number" as const]));
    // The file repeats one long shared string in every cell, which maxTotalTextLength (JSE-63) refuses at
    // its default; this test is about the issue messages, so the budget is off.
    const r = await importDataset(bytes, { types, limits: { maxTotalTextLength: Number.POSITIVE_INFINITY } });
    expect(r.issues).toHaveLength(20_000);
    expect(Math.max(...r.issues.map((i) => i.message.length))).toBeLessThanOrEqual(120);
    expect(totalChars(r.issues)).toBeLessThan(2_400_000);
  });

  it("CSV: the same shape gives the same short messages", async () => {
    const big = letters(60_000);
    const csv = `${Array.from({ length: 20 }, (_, i) => `c${i}`).join(",")}\n${Array.from({ length: 50 }, () => Array.from({ length: 20 }, () => big).join(",")).join("\n")}`;
    const types = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`c${i}`, "number" as const]));
    const r = await importDataset(csv, { types });
    expect(r.issues).toHaveLength(1000);
    expect(Math.max(...r.issues.map((i) => i.message.length))).toBeLessThanOrEqual(120);
  });
});

describe("issue messages quote an excerpt", () => {
  it("short values are quoted in full, as before", async () => {
    const r = await importDataset("n\n1\nabc", { types: { n: "number" } });
    expect(r.issues).toEqual([{ row: 3, field: "n", column: "n", ref: "A3", code: "TYPE", message: 'A3: "abc" is not a number.', severity: "error" }]);
  });

  it("coerceColumns (public) quotes an excerpt too", () => {
    const v = "y".repeat(5000);
    const out = coerceColumns({ columns: [{ key: "n", title: "n", letter: "A" }], data: [{ n: v }] }, { n: "number" });
    expect(out.issues[0]!.message).toBe(`A2: "${"y".repeat(64)}"… (5000 characters) is not a number.`);
  });

  it("DATE_ORDER_AMBIGUOUS quotes an excerpt of a long column key", async () => {
    const title = "t".repeat(10_000);
    const r = await importDataset(`${title}\n01/02/2024\n03/04/2024`);
    const i = r.issues.find((x) => x.code === "DATE_ORDER_AMBIGUOUS")!;
    expect(i.column).toBe(title);
    expect(i.message.length).toBeLessThan(250);
  });
});

describe("maxIssues bounds the list (JSE-58)", () => {
  const bad = (n: number): string => `n\n${Array.from({ length: n }, (_, i) => `x${i}`).join("\n")}`;

  it("default 100,000: an ordinary result has every issue and no droppedIssues", async () => {
    const r = await importDataset(bad(50), { types: { n: "number" } });
    expect(r.issues).toHaveLength(50);
    expect("droppedIssues" in r.meta).toBe(false);
  });

  it("past maxIssues issues are counted in meta.droppedIssues, not kept", async () => {
    const r = await importDataset(bad(50), { types: { n: "number" }, maxIssues: 10 });
    expect(r.issues).toHaveLength(10);
    expect(r.issues.map((i) => i.row)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(r.meta.droppedIssues).toEqual({ total: 40, byCode: { TYPE: 40 }, errorRows: Array.from({ length: 40 }, (_, i) => i + 12) });
  });

  it("past the cap, the first issue of a code not listed yet is still kept, so every kind of issue shows", async () => {
    const csv = "a,b\n1,x\n2,y\n3,z";
    const r = await importDataset(csv, { schema: { fields: { a: {}, b: { type: "number" }, c: { required: true } } }, maxIssues: 1 });
    expect(r.issues.map((i) => i.code)).toEqual(["TYPE", "MAPPING_MISSING"]);
    expect(r.meta.droppedIssues).toEqual({ total: 2, byCode: { TYPE: 2 }, errorRows: [3, 4] });
    expect(r.issues.some((i) => i.severity === "error")).toBe(true);
  });

  it("issues on columns the mapping drops never count, and REQUIRED is still suppressed after a dropped TYPE issue", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => `junk${i},bad${i}`).join("\n");
    const r = await importDataset(`other,qty\n${rows}`, {
      types: { other: "number" },
      schema: { fields: { qty: { type: "number", required: true } } },
      maxIssues: 5,
    });
    expect(r.issues.map((i) => i.code)).toEqual(["TYPE", "TYPE", "TYPE", "TYPE", "TYPE"]);
    expect(r.issues.every((i) => i.field === "qty" && i.column === "qty")).toBe(true);
    expect(r.meta.droppedIssues).toEqual({ total: 15, byCode: { TYPE: 15 }, errorRows: Array.from({ length: 15 }, (_, i) => i + 7) });
  });

  it("must be an integer of at least 1", async () => {
    await expect(importDataset("a\n1", { maxIssues: 0 })).rejects.toThrow(TypeError);
    await expect(importDataset("a\n1", { maxIssues: 1.5 })).rejects.toThrow(TypeError);
  });
});

describe("limits.maxCellTextLength reaches the CSV parser through importDataset", () => {
  it("a longer CSV field is LimitError", async () => {
    await expect(importDataset("a\nabcdef", { limits: { maxCellTextLength: 5 } })).rejects.toMatchObject({ details: { limit: "maxCellTextLength", max: 5 } });
  });

  it("raising it above 1 Mi lets a longer field through (maxFieldBytes follows it)", async () => {
    const big = letters(1_500_000);
    await expect(importDataset(`a\n${big}`)).rejects.toMatchObject({ name: "LimitError" });
    const r = await importDataset(`a\n${big}`, { limits: { maxCellTextLength: 2_000_000 } });
    expect((r.data[0]!["a"] as string).length).toBe(1_500_000);
  });
});

describe("review fixes", () => {
  it("500,000 TYPE issues: 2.2.0 threw RangeError (call stack); now 100,000 are kept and the rest counted", { timeout: 120_000 }, async () => {
    const csv = `n\n${"x\n".repeat(500_000)}`;
    const r = await importDataset(csv, { types: { n: "number" } });
    expect(r.issues).toHaveLength(100_000);
    expect(r.meta.droppedIssues).toMatchObject({ total: 400_000, byCode: { TYPE: 400_000 } });
    expect(r.meta.droppedIssues!.errorRows).toHaveLength(400_000);
  });

  it("maxIssues: Infinity means no cap", async () => {
    const r = await importDataset(`n\n${"x\n".repeat(30)}`, { types: { n: "number" }, maxIssues: Number.POSITIVE_INFINITY });
    expect(r.issues).toHaveLength(30);
  });

  it("an abort raised in onProgress at 'dataset' wins over a bad types or mapping option, as in 2.2.0", async () => {
    for (const bad of [{ types: { nope: "number" as const } }, { schema: { fields: { a: {} } }, mapping: { a: "nope" } }]) {
      const ac = new AbortController();
      const reason = new Error("stop");
      const p = importDataset("a\n1", {
        ...bad,
        signal: ac.signal,
        onProgress: (e) => {
          if (e.phase === "dataset") ac.abort(reason);
        },
      });
      await expect(p).rejects.toBe(reason);
    }
  });

  it("CSV through importDataset: spreading DEFAULT_READ_LIMITS keeps the 1 MiB field-byte limit", async () => {
    const big = letters(1_048_577);
    await expect(importDataset(`a\n${big}`, { limits: { ...DEFAULT_READ_LIMITS } })).rejects.toMatchObject({ details: { limit: "maxFieldBytes", max: 1_048_576 } });
    await expect(importDataset(`a\n${big}`, { limits: { maxCellTextLength: 1_048_576 } })).rejects.toMatchObject({ details: { limit: "maxFieldBytes", max: 1_048_576 } });
  });

  it("CSV through importDataset: a lower maxCellTextLength never raises the byte limit", async () => {
    await expect(importDataset(`a\n${"é".repeat(600_000)}`, { limits: { maxCellTextLength: 700_000 } })).rejects.toMatchObject({ details: { limit: "maxFieldBytes", max: 1_048_576 } });
  });
});
