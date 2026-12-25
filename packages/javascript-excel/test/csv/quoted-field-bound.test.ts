// JSE-81: a quoted field is not built past min(maxFieldBytes, maxCellTextLength) characters before it
// is refused. The refusal itself (class, code, message, details) is the same as before: the text past
// the bound is counted, not built.
import { beforeEach, describe, expect, it } from "vitest";
import { parseCsv } from "../../src/csv";
import { importDataset } from "../../src/import";
import { LimitError } from "../../src/errors";
import { __csvCounters, utf8Length } from "../../src/internal/csv/parse";

/** The error parseCsv throws, or undefined. */
function refusal(text: string, options: Parameters<typeof parseCsv>[1] = {}): (Error & { code?: string; details?: unknown }) | undefined {
  try {
    parseCsv(text, options);
  } catch (e) {
    return e as Error & { code?: string; details?: unknown };
  }
  return undefined;
}

function expectRefused(text: string, options: Parameters<typeof parseCsv>[1], field: string, ref = "A1"): void {
  const max = options?.maxFieldBytes ?? 1_048_576;
  const maxText = options?.maxCellTextLength ?? 1_048_576;
  const bytes = utf8Length(field);
  const e = refusal(text, options);
  expect(e).toBeInstanceOf(LimitError);
  const row = Number(ref.slice(1));
  if (bytes > max) {
    expect(e!.message).toBe(`Field at row ${row} is ${bytes} bytes; maxFieldBytes is ${max}.`);
    expect(e!.details).toEqual({ limit: "maxFieldBytes", value: bytes, max, ref });
  } else {
    expect(field.length).toBeGreaterThan(maxText);
    expect(e!.message).toBe(`Field at row ${row} is ${field.length} characters; maxCellTextLength is ${maxText}.`);
    expect(e!.details).toEqual({ limit: "maxCellTextLength", value: field.length, max: maxText, ref });
  }
}

beforeEach(() => {
  __csvCounters.maxBuilt = 0;
});

describe("CSV quoted fields are not built past the field limits (JSE-81)", () => {
  it("doubled quotes far past the default limits: same refusal, at most 1 Mi characters built", () => {
    const n = 2_500_000; // escaped quotes, so a field of 2.5 Mi characters
    expectRefused(`"${'""'.repeat(n)}"\n`, {}, '"'.repeat(n));
    expect(__csvCounters.maxBuilt).toBeLessThanOrEqual(1_048_576);
    expect(__csvCounters.maxBuilt).toBeGreaterThan(0);
  });

  it("the bound follows the smaller limit, plus at most one piece", () => {
    const piece = 'ab"'; // one piece: the text up to and including one escaped quote
    const field = piece.repeat(10_000);
    const text = `x,"${'ab""'.repeat(10_000)}"\r\n`;
    for (const options of [{ maxCellTextLength: 1000 }, { maxFieldBytes: 1000 }, { maxFieldBytes: 1_048_576, maxCellTextLength: 1000 }, { maxFieldBytes: 700, maxCellTextLength: 5000 }]) {
      __csvCounters.maxBuilt = 0;
      expectRefused(text, options, field, "B1");
      const cap = Math.min(options.maxFieldBytes ?? 1_048_576, options.maxCellTextLength ?? 1_048_576);
      expect(__csvCounters.maxBuilt).toBeLessThanOrEqual(cap + piece.length);
    }
  });

  it("a field at the limit is still read whole; one character more is refused", () => {
    const at = `"${'a""'.repeat(500)}"`; // 1000 characters
    expect(parseCsv(at, { maxCellTextLength: 1000 }).rows[0]![0]).toBe('a"'.repeat(500));
    expect(__csvCounters.maxBuilt).toBe(1000);
    expectRefused(`"${'a""'.repeat(500)}b"`, { maxCellTextLength: 1000 }, `${'a"'.repeat(500)}b`);
    expectRefused(`"${'a""'.repeat(500)}b"`, { maxFieldBytes: 1000 }, `${'a"'.repeat(500)}b`);
  });

  it("escaped quotes followed by text after the closing quote", () => {
    const field = '"'.repeat(5000) + "x".repeat(5000);
    expectRefused(`"${'""'.repeat(5000)}"${"x".repeat(5000)},2\n`, { maxCellTextLength: 1000 }, field);
    expect(__csvCounters.maxBuilt).toBeLessThanOrEqual(1000);
    // Text after the closing quote alone, past the limit: not built either.
    __csvCounters.maxBuilt = 0;
    expectRefused(`"a"${"y".repeat(5000)}\n`, { maxFieldBytes: 1000 }, `a${"y".repeat(5000)}`);
    expect(__csvCounters.maxBuilt).toBeLessThanOrEqual(1000);
  });

  it("escaped quotes with line breaks inside the field, and an unterminated field", () => {
    expectRefused(`a\n"${'""\n'.repeat(3000)}"\n`, { maxCellTextLength: 1000 }, '"\n'.repeat(3000), "A2");
    expect(__csvCounters.maxBuilt).toBeLessThanOrEqual(1000);
    __csvCounters.maxBuilt = 0;
    expectRefused(`"${'""\r\n'.repeat(3000)}`, { maxFieldBytes: 1000 }, '"\r\n'.repeat(3000));
    expect(__csvCounters.maxBuilt).toBeLessThanOrEqual(1000);
  });

  it("strict mode: the malformed-input error still comes first", () => {
    const unterminated = refusal(`"${'""'.repeat(3000)}`, { maxCellTextLength: 1000, mode: "strict" });
    expect(unterminated).toMatchObject({ name: "CsvError", code: "CSV_MALFORMED", details: { warning: "CSV_UNTERMINATED_QUOTE", ref: "A1", line: 1 } });
    const after = refusal(`"${'""\n'.repeat(3000)}"x\n`, { maxCellTextLength: 1000, mode: "strict" });
    expect(after).toMatchObject({ name: "CsvError", code: "CSV_MALFORMED", details: { warning: "CSV_STRAY_QUOTE", ref: "A1", line: 3001 } });
    // Without a malformed part, strict mode refuses for the size, as before.
    expectRefused(`"${'""'.repeat(3000)}"`, { maxCellTextLength: 1000, mode: "strict" }, '"'.repeat(3000));
  });

  it("counts UTF-8 bytes of the field as utf8Length does, with surrogates split anywhere", () => {
    const pair = "\u{1F600}"; // one surrogate pair, 4 bytes
    const hi = "\uD83D";
    const lo = "\uDE00";
    const cases: Array<[string, string]> = [
      // [input field, field as returned]
      [`"${`é""${pair}""`.repeat(300)}"`, `é"${pair}"`.repeat(300)],
      // a pair split by an escaped quote is two lone surrogates (3 bytes each)
      [`"${`${hi}""${lo}`.repeat(300)}"`, `${hi}"${lo}`.repeat(300)],
      // a pair split by the closing quote: the text after it completes the pair
      [`"${'a""'.repeat(400)}${hi}"${lo}${"€".repeat(200)}`, `${'a"'.repeat(400)}${hi}${lo}${"€".repeat(200)}`],
      // lone surrogates at the end of an unterminated field
      [`"${'€""'.repeat(400)}${hi}`, `${'€"'.repeat(400)}${hi}`],
      [`"${'""'.repeat(400)}${lo}${hi}"`, `${'"'.repeat(400)}${lo}${hi}`],
    ];
    for (const [input, field] of cases) {
      for (const maxFieldBytes of [100, 799, 800, 1201, 1600]) {
        const bytes = utf8Length(field);
        if (bytes <= maxFieldBytes) {
          expect(parseCsv(input, { maxFieldBytes, delimiter: "," }).rows[0]![0]).toBe(field);
        } else {
          expectRefused(input, { maxFieldBytes, delimiter: "," }, field);
        }
      }
    }
  });

  it("utf8Length over a range equals utf8Length of the slice", () => {
    const parts = ["a", "é", "€", "\uD83D", "\uDE00", '"', "\u{1F600}"];
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
      return seed % n;
    };
    for (let k = 0; k < 500; k++) {
      let s = "";
      for (let j = rand(40); j > 0; j--) s += parts[rand(parts.length)];
      const a = rand(s.length + 1);
      const b = a + rand(s.length - a + 1);
      expect(utf8Length(s, a, b)).toBe(utf8Length(s.slice(a, b)));
      expect(utf8Length(s)).toBe(new TextEncoder().encode(s.replace(/[\uD800-\uDFFF]/gu, "\uFFFD")).length);
    }
  });

  it("importDataset at a raised maxCellTextLength: the bound follows it (maxFieldBytes is 3 times it)", async () => {
    const maxCellTextLength = 1_100_000;
    const text = `h\n"${'""'.repeat(1_200_000)}"\n`;
    await expect(importDataset(text, { format: "csv", limits: { maxCellTextLength } })).rejects.toMatchObject({
      name: "LimitError",
      details: { limit: "maxCellTextLength", value: 1_200_000, max: maxCellTextLength, ref: "A2" },
    });
    expect(__csvCounters.maxBuilt).toBeLessThanOrEqual(maxCellTextLength);
  });
});
