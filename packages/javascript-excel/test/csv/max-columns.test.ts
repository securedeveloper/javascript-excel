// JSE-68: maxColumns for CSV is the number of fields in one record.
import { describe, expect, it } from "vitest";
import { parseCsv, readCsv } from "../../src/csv";
import { importDataset } from "../../src/import";

describe("CSV maxColumns", () => {
  it("defaults to 1,048,576 fields: records far wider than Excel's 16,384 columns still parse", () => {
    const wide = Array.from({ length: 20_000 }, (_, i) => String(i)).join(",");
    expect(parseCsv(wide).rows[0]).toHaveLength(20_000);
    const max = ",".repeat(1_048_575);
    expect(parseCsv(max).rows[0]).toHaveLength(1_048_576);
    expect(() => parseCsv(`${max},`)).toThrow(expect.objectContaining({ details: { limit: "maxColumns", value: 1_048_577, max: 1_048_576, ref: encodeRef(0, 1_048_576) } }));
  });

  it("a record with maxColumns fields parses; one more field is refused while the record is read", () => {
    expect(parseCsv("a,b,c\r\n1,2,3\r\n", { maxColumns: 3 }).rows).toEqual([
      ["a", "b", "c"],
      ["1", "2", "3"],
    ]);
    expect(() => parseCsv("a,b,c\r\n1,2,3,4,5\r\n", { maxColumns: 3 })).toThrow(
      expect.objectContaining({ name: "LimitError", code: "LIMIT_EXCEEDED", details: { limit: "maxColumns", value: 4, max: 3, ref: "D2" } }),
    );
  });

  it("a trailing delimiter is a field", () => {
    expect(() => parseCsv("a,b,", { maxColumns: 2 })).toThrow(expect.objectContaining({ details: expect.objectContaining({ limit: "maxColumns", ref: "C1" }) }));
    expect(() => parseCsv("a,b,\r\n", { maxColumns: 2 })).toThrow(expect.objectContaining({ details: expect.objectContaining({ limit: "maxColumns", ref: "C1" }) }));
    expect(parseCsv("a,", { maxColumns: 2 }).rows).toEqual([["a", ""]]);
  });

  it("quoted fields and blank lines", () => {
    expect(parseCsv('"a,b","c"\r\n\r\n', { maxColumns: 2 }).rows).toEqual([["a,b", "c"], []]);
    expect(() => parseCsv('"a","b","c"', { maxColumns: 2 })).toThrow(expect.objectContaining({ details: expect.objectContaining({ limit: "maxColumns" }) }));
  });

  it("readCsv applies it too, and rows past maxRows are not checked", async () => {
    await expect(readCsv(new TextEncoder().encode("a,b,c"), { maxColumns: 2 })).rejects.toMatchObject({ details: { limit: "maxColumns", max: 2 } });
    expect((await readCsv("a\nb,c,d", { maxRows: 1, maxColumns: 1 })).rows).toEqual([["a"]]);
  });

  it("is validated", () => {
    expect(() => parseCsv("a", { maxColumns: 0 })).toThrow(TypeError);
    expect(() => parseCsv("a", { maxColumns: Number.NaN })).toThrow(TypeError);
  });

  it("importDataset passes limits.maxColumns to CSV", async () => {
    await expect(importDataset("a,b,c\n1,2,3\n", { limits: { maxColumns: 2 } })).rejects.toMatchObject({ name: "LimitError", details: { limit: "maxColumns", value: 3, max: 2, ref: "C1" } });
    await expect(importDataset("a,b,c\n1,2,3\n", { limits: { maxColumns: 3 } })).resolves.toMatchObject({ data: { length: 1 } });
    // A CSV as wide as Excel's sheets imports with the default limits.
    const wide = `${Array.from({ length: 16_384 }, (_, i) => `h${i}`).join(",")}\n${Array.from({ length: 16_384 }, (_, i) => i).join(",")}\n`;
    await expect(importDataset(wide)).resolves.toMatchObject({ data: { length: 1 } });
  });
});

function encodeRef(row: number, col: number): string {
  let s = "";
  for (let c = col + 1; c > 0; c = Math.floor((c - 1) / 26)) s = String.fromCharCode(65 + ((c - 1) % 26)) + s;
  return `${s}${row + 1}`;
}
