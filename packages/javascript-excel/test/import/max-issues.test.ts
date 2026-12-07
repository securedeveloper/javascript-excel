// JSE-67: meta.droppedIssues.errorRows lists the rows whose errors maxIssues dropped.
import { describe, expect, it } from "vitest";
import { importDataset } from "../../src/import";
import { build } from "../read/build";

const csvOf = (header: string, rows: string[]): string => `${header}\n${rows.join("\n")}`;

describe("droppedIssues.errorRows (JSE-67)", () => {
  it("1,201 rows with 1,200 bad and maxIssues 1,000: kept plus dropped error rows cover every bad row", async () => {
    const rows = Array.from({ length: 1201 }, (_, i) => (i === 600 ? "5" : `bad${i}`));
    const r = await importDataset(csvOf("n", rows), { types: { n: "number" }, maxIssues: 1000 });
    const expected = r.rowNumbers.filter((_, i) => i !== 600);
    expect(expected).toHaveLength(1200);
    const dropped = r.meta.droppedIssues!.errorRows!;
    const kept = r.issues.filter((i) => i.severity === "error").map((i) => i.row);
    expect(new Set([...dropped, ...kept])).toEqual(new Set(expected));
    expect(dropped).toEqual([...new Set(dropped)].sort((a, b) => a - b));
    expect(dropped).toHaveLength(200);
    expect(r.meta.droppedIssues!.total).toBe(200);
  });

  it("no droppedIssues when maxIssues is unset, Infinity or not reached", async () => {
    const csv = csvOf("n", ["x", "y", "3"]);
    const base = await importDataset(csv, { types: { n: "number" } });
    expect(base.issues).toHaveLength(2);
    expect("droppedIssues" in base.meta).toBe(false);
    const inf = await importDataset(csv, { types: { n: "number" }, maxIssues: Infinity });
    const big = await importDataset(csv, { types: { n: "number" }, maxIssues: 2 });
    expect(inf).toEqual(base);
    expect(big).toEqual(base);
  });

  it("a row with one kept and one dropped error is listed", async () => {
    const r = await importDataset(csvOf("a,b", ["x,y", "z,w"]), { types: { a: "number", b: "number" }, maxIssues: 1 });
    expect(r.issues.map((i) => [i.row, i.field])).toEqual([[2, "a"]]);
    expect(r.meta.droppedIssues).toEqual({ total: 3, byCode: { TYPE: 3 }, errorRows: [2, 3] });
  });

  it("dropped warnings only give no errorRows", async () => {
    let sd = '<row r="1"><c r="A1" t="inlineStr"><is><t>v</t></is></c></row>';
    for (let r = 2; r <= 11; r++) sd += `<row r="${r}"><c r="A${r}" t="e"><v>#N/A</v></c></row>`;
    const bytes = await build({ sheets: [`<sheetData>${sd}</sheetData>`] });
    const r = await importDataset(bytes, { maxIssues: 2 });
    expect(r.issues.every((i) => i.severity === "warning")).toBe(true);
    expect(r.meta.droppedIssues).toEqual({ total: 8, byCode: { ERROR_CELL: 8 } });
    expect("errorRows" in r.meta.droppedIssues!).toBe(false);
  });

  it("issues on mapping-dropped columns are never counted", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => `junk${i},bad${i}`);
    const r = await importDataset(csvOf("other,qty", rows), {
      types: { other: "number" },
      schema: { fields: { qty: { type: "number", required: true } } },
      maxIssues: 5,
    });
    expect(r.meta.droppedIssues).toEqual({ total: 15, byCode: { TYPE: 15 }, errorRows: Array.from({ length: 15 }, (_, i) => i + 7) });
  });
});

describe("errorCells variants give the same errorRows (JSE-67)", () => {
  it("errorCells keep and null both cover every bad row past the cap", async () => {
    let sd = '<row r="1"><c r="A1" t="inlineStr"><is><t>n</t></is></c><c r="B1" t="inlineStr"><is><t>m</t></is></c></row>';
    for (let r = 2; r <= 21; r++) sd += `<row r="${r}"><c r="A${r}" t="${r % 2 ? "e" : "inlineStr"}">${r % 2 ? "<v>#N/A</v>" : "<is><t>bad</t></is>"}</c><c r="B${r}" t="inlineStr"><is><t>oops</t></is></c></row>`;
    const bytes = await build({ sheets: [`<sheetData>${sd}</sheetData>`] });
    // Error cells sit in an untyped column, so they add only warnings (null) or nothing (keep); the TYPE errors are in m.
    const opts = { types: { m: "number" } as const, maxIssues: 5 };
    const all = Array.from({ length: 20 }, (_, i) => i + 2);
    // Warnings (null mode) use up cap slots, so the kept and dropped sets differ; their union must not.
    for (const errorCells of ["null", "keep"] as const) {
      const r = await importDataset(bytes, { ...opts, errorCells });
      const dropped = r.meta.droppedIssues!.errorRows!;
      const kept = r.issues.filter((i) => i.severity === "error").map((i) => i.row);
      expect(dropped).toEqual([...dropped].sort((x, y) => x - y));
      expect([...new Set([...dropped, ...kept])].sort((x, y) => x - y)).toEqual(all);
    }
  });
});
