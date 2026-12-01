// JSE-58: maxCellTextLength for CSV fields (UTF-16 code units), alongside maxFieldBytes.
import { describe, expect, it } from "vitest";
import { parseCsv, readCsv } from "../../src/csv";

describe("CSV maxCellTextLength", () => {
  it("defaults to 1 Mi characters, so ordinary input is unchanged", () => {
    const r = parseCsv('a,b\r\n"x, y",2\r\n');
    expect(r.rows).toEqual([
      ["a", "b"],
      ["x, y", "2"],
    ]);
    // A field of 1 Mi ASCII characters is also 1 MiB: maxFieldBytes and the new default agree.
    expect(parseCsv(`${"x".repeat(1_048_576)},1`).rows[0]![0]!).toHaveLength(1_048_576);
  });

  it("a field at the limit is read; one character more is LimitError with the field's length and ref", () => {
    expect(parseCsv("abcde,1\r\n", { maxCellTextLength: 5 }).rows).toEqual([["abcde", "1"]]);
    expect(() => parseCsv("a,1\r\nabcdef,2\r\n", { maxCellTextLength: 5 })).toThrow(
      expect.objectContaining({ name: "LimitError", code: "LIMIT_EXCEEDED", details: { limit: "maxCellTextLength", value: 6, max: 5, ref: "A2" } }),
    );
  });

  it("counts a quoted field's text after unescaping, as it is returned", () => {
    expect(parseCsv('"a""b""c",1', { maxCellTextLength: 5 }).rows[0]).toEqual(['a"b"c', "1"]);
    expect(() => parseCsv('"a""b""cd",1', { maxCellTextLength: 5 })).toThrow(expect.objectContaining({ details: expect.objectContaining({ limit: "maxCellTextLength" }) }));
  });

  it("both limits apply: maxFieldBytes still counts UTF-8 bytes", () => {
    expect(() => parseCsv("ééé", { maxCellTextLength: 3, maxFieldBytes: 5 })).toThrow(expect.objectContaining({ details: expect.objectContaining({ limit: "maxFieldBytes" }) }));
    expect(parseCsv("ééé", { maxCellTextLength: 3, maxFieldBytes: 6 }).rows).toEqual([["ééé"]]);
  });

  it("readCsv takes it too", async () => {
    await expect(readCsv(new TextEncoder().encode("abcdef"), { maxCellTextLength: 5 })).rejects.toMatchObject({ details: { limit: "maxCellTextLength" } });
  });

  it("must be a positive number", () => {
    expect(() => parseCsv("a", { maxCellTextLength: 0 })).toThrow(TypeError);
    expect(() => parseCsv("a", { maxCellTextLength: Number.NaN })).toThrow(TypeError);
  });
});

describe("CSV: maxFieldBytes is checked before maxCellTextLength (review)", () => {
  it("with both defaults, a field of 1 Mi + 1 ASCII characters reports maxFieldBytes", () => {
    expect(() => parseCsv(`${"x".repeat(1_048_577)},1`)).toThrow(
      expect.objectContaining({ details: { limit: "maxFieldBytes", value: 1_048_577, max: 1_048_576, ref: "A1" } }),
    );
  });
});
