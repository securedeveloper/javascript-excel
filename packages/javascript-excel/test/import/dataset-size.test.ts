// JSE-68: the dataset importDataset builds pads every data row with a null for
// each column the row has no cell in. Those empty fields are counted against
// maxCells before any row is built, so width times rows cannot exhaust memory.
import { describe, expect, it } from "vitest";
import { encodeCol } from "../../src/address";
import { toDatasetDetailed } from "../../src/dataset";
import { importDataset } from "../../src/import";
import type { CellInput, Sheet } from "../../src/model";

/** A sheet whose header has `cols` titles and whose `rows` data rows have `filled` cells each; counts row reads. */
function countingSheet(cols: number, rows: number, filled: number): { sheet: Sheet; reads: () => number } {
  const header = Array.from({ length: cols }, (_, c) => `h${c}`);
  const data: CellInput[][] = [header];
  for (let r = 0; r < rows; r++) data.push(Array.from({ length: filled }, (_, c) => r * 10 + c));
  let reads = 0;
  const proxied = new Proxy(data, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key) && key !== "0") reads++;
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  // With a dimension, as read gives it, so the range is not found by scanning every row.
  return { sheet: { name: "S", rows: proxied, dimension: `A1:${encodeCol(cols - 1)}${rows + 1}` }, reads: () => reads };
}

describe("dataset size: empty fields counted against maxCells", () => {
  it("refuses at the first row that passes the budget, having read only that many rows and built none", () => {
    const { sheet, reads } = countingSheet(1000, 100_000, 3);
    let err: unknown;
    try {
      toDatasetDetailed(sheet, {}, { maxCells: 10_000 });
    } catch (e) {
      err = e;
    }
    // 997 empty fields per row: the 11th row passes 10,000.
    expect(err).toMatchObject({ name: "LimitError", code: "LIMIT_EXCEEDED", details: { limit: "maxCells", value: 10_967, max: 10_000, rows: 11, columns: 1000 } });
    expect(reads()).toBeLessThanOrEqual(11);
  });

  it("exactly at the budget, the dataset is built and is the same as without one", () => {
    const { sheet } = countingSheet(1000, 10, 3);
    const unbounded = toDatasetDetailed(sheet);
    expect(toDatasetDetailed(sheet, {}, { maxCells: 9_970 })).toEqual(unbounded);
    expect(() => toDatasetDetailed(sheet, {}, { maxCells: 9_969 })).toThrow(expect.objectContaining({ details: expect.objectContaining({ limit: "maxCells", value: 9_970 }) }));
  });

  it("dense rows add no empty fields, however many rows", () => {
    const { sheet } = countingSheet(5, 1000, 5);
    expect(toDatasetDetailed(sheet, {}, { maxCells: 1 }).data).toHaveLength(1000);
  });

  it("empty rows are skipped and not counted; null cells count as empty fields", () => {
    const rows: CellInput[][] = [["a", "b", "c"], [1, null, null], [], [null, null, null], [1, 2, 3]];
    const s: Sheet = { name: "S", rows };
    expect(toDatasetDetailed(s, {}, { maxCells: 2 }).data).toHaveLength(2);
    expect(() => toDatasetDetailed(s, {}, { maxCells: 1 })).toThrow(expect.objectContaining({ details: expect.objectContaining({ limit: "maxCells", value: 2, rows: 1 }) }));
  });

  it("counts within the range read", () => {
    const rows: CellInput[][] = [["a", "b", "c", "d"], [1, 2], [3, 4]];
    const s: Sheet = { name: "S", rows };
    expect(toDatasetDetailed(s, { range: "A1:B3" }, { maxCells: 1 }).data).toHaveLength(2);
    expect(() => toDatasetDetailed(s, {}, { maxCells: 3 })).toThrow(expect.objectContaining({ details: expect.objectContaining({ value: 4 }) }));
  });
});

describe("importDataset counts the dataset's empty fields against limits.maxCells", () => {
  const csv = (cols: number, rows: number) => `${Array.from({ length: cols }, (_, c) => `h${c}`).join(",")}\n${"1,2,3\n".repeat(rows)}`;

  it("CSV: a wide header over short rows is refused under the default limits", { timeout: 60_000 }, async () => {
    const text = csv(16_384, 10_000);
    expect(text.length).toBeLessThan(200_000);
    await expect(importDataset(text)).rejects.toMatchObject({ name: "LimitError", details: { limit: "maxCells", max: 10_000_000, columns: 16_384 } });
  });

  it("CSV and xlsx: the budget follows limits.maxCells", async () => {
    const text = csv(100, 10);
    await expect(importDataset(text, { limits: { maxCells: 970 } })).resolves.toMatchObject({ data: { length: 10 } });
    await expect(importDataset(text, { limits: { maxCells: 969 } })).rejects.toMatchObject({ details: { limit: "maxCells", value: 970, max: 969 } });
  });

  it("ordinary dense CSV is unaffected by a small maxCells (stored cells are not counted for CSV)", async () => {
    const r = await importDataset("a,b\n1,2\n3,4\n5,6\n", { limits: { maxCells: 1 } });
    expect(r.data).toHaveLength(3);
  });

  it("preview counts only the rows it reads", async () => {
    // preview reads the header scan (25 rows) plus 3: 27 data rows of 97 empty fields.
    const r = await importDataset(csv(100, 1000), { preview: 2, limits: { maxCells: 3000 } });
    expect(r.data).toHaveLength(2);
    await expect(importDataset(csv(100, 1000), { limits: { maxCells: 3000 } })).rejects.toMatchObject({ details: { limit: "maxCells" } });
  });
});
