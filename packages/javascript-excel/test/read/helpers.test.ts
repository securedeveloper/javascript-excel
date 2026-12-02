import { describe, expect, it } from "vitest";
import { shiftFormula } from "../../src/internal/read/formula";
import { BUILTIN_NUM_FMTS, isDateFormat } from "../../src/numfmt";
import { canonicalPartName, partKey, resolveTarget } from "../../src/internal/read/opc";
import { fileWidthToChars } from "../../src/internal/read/sheet";
import { charsToFileWidth, pixelsToChars } from "../../src/internal/write/sheet-features";
import { decodeXstring } from "../../src/internal/read/strings";

describe("shared formula shifter (Q6)", () => {
  it.each([
    ["A1*2", 1, 0, "A2*2"],
    ["A1*2", 0, 1, "B1*2"],
    ["$A1+A$1+$A$1", 2, 2, "$A3+C$1+$A$1"],
    ["SUM(A1:B2)", 1, 1, "SUM(B2:C3)"],
    ["SUM($A$1:B2)", 3, 0, "SUM($A$1:B5)"],
    ["Sheet2!A1+'My Sheet'!B2+'It''s'!C3", 1, 0, "Sheet2!A2+'My Sheet'!B3+'It''s'!C4"],
    ["SUM(A:A)+SUM(1:1)", 1, 1, "SUM(B:B)+SUM(2:2)"],
    ["SUM($A:B)+SUM($1:2)", 1, 1, "SUM($A:C)+SUM($1:3)"],
    ['"A1"&A1', 1, 0, '"A1"&A2'],
    ['"say ""A1"""&B1', 1, 0, '"say ""A1"""&B2'],
    ["Table1[@Col]*A1", 1, 0, "Table1[@Col]*A2"],
    ["[1]Sheet1!A1", 1, 0, "[1]Sheet1!A2"],
    ["LOG10(A1)+ATAN2(B1,C1)", 1, 0, "LOG10(A2)+ATAN2(B2,C2)"],
    ["TaxRate*A1", 1, 0, "TaxRate*A2"],
    ["ABCD1+A1", 1, 0, "ABCD1+A2"],
    ["A1+1.5E+3+10", 1, 0, "A2+1.5E+3+10"],
    ["IF(TRUE,A1,#REF!)", 1, 0, "IF(TRUE,A2,#REF!)"],
    ["_xlfn.XLOOKUP(A1,B:B,C:C)", 1, 0, "_xlfn.XLOOKUP(A2,B:B,C:C)"],
    ["AB1!A1", 1, 0, "AB1!A2"],
    ["XFD1+A1048575", 1, 0, "XFD2+A1048576"],
  ])("%s shifted by (%i, %i) = %s", (f, dr, dc, expected) => {
    expect(shiftFormula(f, dr, dc)).toBe(expected);
  });
  it("returns undefined when a reference would leave the sheet", () => {
    expect(shiftFormula("A1048576", 1, 0)).toBeUndefined();
    expect(shiftFormula("XFD1", 0, 1)).toBeUndefined();
    expect(shiftFormula("SUM(A:XFD)", 0, 1)).toBeUndefined();
  });
  it("zero offset returns the text unchanged", () => {
    expect(shiftFormula("whatever(", 0, 0)).toBe("whatever(");
  });
});

describe("date number formats (§3.4.1)", () => {
  it.each([
    [14, true],
    [22, true],
    [45, true],
    [46, false], // [h]:mm:ss
    [47, true],
    [27, true],
    [58, true],
    [0, false],
    [10, false],
    [49, false],
    ["yyyy-mm-dd", true],
    ["d/m/yy h:mm", true],
    ["hh:mm AM/PM", true],
    ["[$-409]mmm d, yyyy", true],
    ['"Day "d', true],
    ['"yyyy"0', false],
    ["\\d0", false],
    ["[h]:mm:ss", false],
    ["[mm]:ss", false],
    ["0.00E+00", false],
    ["General", false],
    ["#,##0.00", false],
    ["[Red]#,##0", false],
    ["0;-0;;@", false],
    ["_(* #,##0_);_(* (#,##0);_(* \"-\"_);_(@_)", false],
  ] as const)("%j -> %s", (fmt, expected) => {
    expect(isDateFormat(fmt)).toBe(expected);
  });
});

describe("BUILTIN_NUM_FMTS", () => {
  it("is the §11.2 table, frozen", () => {
    expect(Object.keys(BUILTIN_NUM_FMTS).map(Number)).toEqual([0, 1, 2, 3, 4, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 37, 38, 39, 40, 45, 46, 47, 48, 49]);
    expect(BUILTIN_NUM_FMTS[14]).toBe("mm-dd-yy");
    // Excel's own codes for 37–40 and 47 (checked in Excel for Mac), not the ECMA-376 table's.
    expect([37, 38, 39, 40, 47].map((id) => BUILTIN_NUM_FMTS[id])).toEqual(["#,##0_);(#,##0)", "#,##0_);[Red](#,##0)", "#,##0.00_);(#,##0.00)", "#,##0.00_);[Red](#,##0.00)", "mm:ss.0"]);
    expect(Object.isFrozen(BUILTIN_NUM_FMTS)).toBe(true);
    for (const [id, code] of Object.entries(BUILTIN_NUM_FMTS)) expect(isDateFormat(code), code).toBe(isDateFormat(Number(id)));
  });
});

describe("column widths", () => {
  it("invert the writer's conversion for every width Excel's UI can show (each whole pixel up to 255 characters)", () => {
    for (let px = 5; px <= 255 * 7 + 5; px++) {
      const chars = pixelsToChars(px);
      expect(fileWidthToChars(charsToFileWidth(chars)), `${px}px`).toBe(chars);
    }
    expect(fileWidthToChars(charsToFileWidth(20))).toBe(20);
    expect(fileWidthToChars(8.43 + 0.71)).toBe(8.43);
    expect(fileWidthToChars(0)).toBe(0);
  });
});

describe("ST_Xstring and relationship targets", () => {
  it("decodes _xHHHH_ escapes; _x005F_ escapes a literal", () => {
    expect(decodeXstring("a_x000D_b_x0009_c")).toBe("a\rb\tc");
    expect(decodeXstring("_x005F_x0041_")).toBe("_x0041_");
    expect(decodeXstring("_xZZZZ_ x_y")).toBe("_xZZZZ_ x_y");
  });
  it("resolves relative, absolute and percent-encoded targets", () => {
    expect(resolveTarget("xl/", "worksheets/sheet1.xml")).toBe("xl/worksheets/sheet1.xml");
    expect(resolveTarget("xl/", "/xl/worksheets/sheet1.xml")).toBe("xl/worksheets/sheet1.xml");
    expect(resolveTarget("xl/worksheets/", "../sharedStrings.xml")).toBe("xl/sharedStrings.xml");
    expect(resolveTarget("xl/", "./a/./b/../c.xml")).toBe("xl/a/c.xml");
    expect(resolveTarget("xl/", "My%20Sheet.xml")).toBe("xl/My Sheet.xml");
    expect(resolveTarget("", "../../../etc/passwd")).toBe("etc/passwd");
  });
  it("only literal dot segments and separators structure a target; escapes stay in the name (JSE-72)", () => {
    expect(resolveTarget("xl/drawings/", "%2E%2E/evil.bin")).toBe("xl/drawings/../evil.bin");
    expect(resolveTarget("xl/", "a%2Fb.bin")).toBe("xl/a%2Fb.bin");
    expect(resolveTarget("xl/", "a%5cb.bin")).toBe("xl/a%5Cb.bin");
    expect(resolveTarget("xl/", "%2541.bin")).toBe("xl/%2541.bin");
    expect(resolveTarget("xl/", "%C3%A4%FF.png")).toBe("xl/\u00e4%FF.png");
  });
  it("canonical part names: decoded except %2F, %5C and %25; idempotent; keys compare case-insensitively", () => {
    for (const [raw, canon] of [
      ["xl/media/image%201.png", "xl/media/image 1.png"],
      ["%C3%A4", "\u00e4"],
      ["%41%2f%5c%25", "A%2F%5C%25"],
      ["%2541", "%2541"],
      ["%FF%zz", "%FF%zz"],
    ]) {
      expect(canonicalPartName(raw!)).toBe(canon);
      expect(canonicalPartName(canon!)).toBe(canon);
    }
    expect(partKey("/XL/Media/%41.PNG")).toBe(partKey("xl/media/a.png"));
    expect(partKey("xl/a%2Fb")).not.toBe(partKey("xl/a/b"));
  });
});
