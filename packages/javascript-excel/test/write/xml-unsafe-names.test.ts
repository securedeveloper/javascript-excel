// Sheet names and custom property names that XML 1.0 cannot store (JSE-100).
// The writer drops such characters from plain XML attributes, so a name holding one would reach the file as
// another name: empty, equal to another sheet's, or no longer the sheet a built-in defined name points at.
// They are refused before any byte is written; every name the file can hold writes as before.
import { describe, expect, it } from "vitest";
import {
  fromDataset,
  fromDatasets,
  isExcelError,
  sanitizeSheetName,
  toBlob,
  toUint8Array,
  validateSheetName,
  ValidationError,
  type Workbook,
} from "../../src/index";
import { openZip } from "../../src/internal/zip/read";

const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
async function parts(wb: Workbook): Promise<Map<string, string>> {
  const zip = openZip(await toUint8Array(wb));
  const out = new Map<string, string>();
  for (const e of zip.entries) out.set(e.name, dec(await zip.read(e)));
  return out;
}
async function errorOf(p: Promise<unknown> | (() => unknown)): Promise<unknown> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    return e;
  }
  return "no error";
}
const label = (c: string): string => `U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;

/** Every C0 control except TAB, LF and CR, then U+FFFE, U+FFFF and lone surrogates at both ends of their ranges. */
const C0 = Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)).filter((c) => !"\t\n\r".includes(c));
const REFUSED: Array<[string, string]> = [
  ...C0.map((c): [string, string] => [label(c), c]),
  ["U+FFFE", "\uFFFE"],
  ["U+FFFF", "\uFFFF"],
  ["lone high U+D800", "\uD800"],
  ["lone high U+DBFF", "\uDBFF"],
  ["lone low U+DC00", "\uDC00"],
  ["lone low U+DFFF", "\uDFFF"],
];
/** Characters XML 1.0 carries: they keep working. */
const KEPT: Array<[string, string]> = [
  ["TAB", "\t"],
  ["LF", "\n"],
  ["CR", "\r"],
  ["U+007F", "\u007F"],
  ["U+0080", "\u0080"],
  ["U+0085", "\u0085"],
  ["U+009F", "\u009F"],
  ["U+D7FF", "\uD7FF"],
  ["U+E000", "\uE000"],
  ["U+FFFD", "\uFFFD"],
  ["U+200B", "\u200B"],
  ["U+FEFF", "\uFEFF"],
  ["surrogate pair U+1F600", "😀"],
  ["surrogate pair U+10000", "\uD800\uDC00"],
  ["surrogate pair U+10FFFF", "\uDBFF\uDFFF"],
];
/** The character alone, and at the start, middle and end of a name. */
const positions = (c: string): string[] => [c, `${c}A`, `A${c}B`, `A${c}`];

describe("validateSheetName: characters XML cannot store (JSE-100)", () => {
  it.each(REFUSED)("%s is a forbidden character in every position", (_l, c) => {
    expect(positions(c).map(validateSheetName)).toEqual(["forbidden-char", "forbidden-char", "forbidden-char", "forbidden-char"]);
  });

  it.each(KEPT)("%s stays valid in every position", (_l, c) => {
    expect(positions(c).map(validateSheetName)).toEqual([null, null, null, null]);
  });

  it("a low surrogate before a high one is two lone surrogates", () => {
    expect(validateSheetName("\uDC00\uD800")).toBe("forbidden-char");
    expect(validateSheetName("A\uDE00\uD83D")).toBe("forbidden-char");
  });

  it("the length check comes first: 32 code points with a control character are too long", () => {
    expect(validateSheetName(`${"x".repeat(31)}\u0001`)).toBe("too-long");
    expect(validateSheetName(`${"x".repeat(30)}\u0001`)).toBe("forbidden-char");
  });

  it("gives the same answer however often it is called", () => {
    const names = ["A\u0001", "A", "\uD800", "A\u0001B\u0002", "x\uFFFF", "ok"];
    const expected = ["forbidden-char", null, "forbidden-char", "forbidden-char", "forbidden-char", null];
    for (let i = 0; i < 1000; i++) expect(names.map(validateSheetName)).toEqual(expected);
  });
});

describe("sanitizeSheetName: characters XML cannot store (JSE-100)", () => {
  it.each(REFUSED)("%s becomes '_' in every position", (_l, c) => {
    expect(positions(c).map(sanitizeSheetName)).toEqual(["_", "_A", "A_B", "A_"]);
  });

  it.each(KEPT)("%s is kept", (_l, c) => {
    expect(positions(c).map(sanitizeSheetName)).toEqual(positions(c));
  });

  it("replaces before the cut to 31 code points, so the result is valid and never longer", () => {
    expect(sanitizeSheetName(`${"x".repeat(30)}\uD800y`)).toBe(`${"x".repeat(30)}_`);
    expect(sanitizeSheetName(`${"x".repeat(30)}\u0001\u0002`)).toBe(`${"x".repeat(30)}_`);
    expect(sanitizeSheetName("\u0001".repeat(40))).toBe("_".repeat(31));
    expect(sanitizeSheetName("'\u0001'")).toBe("_");
    expect(sanitizeSheetName("\uDC00\uD800")).toBe("__");
    expect(sanitizeSheetName("a/\u0001:b")).toBe("a___b");
  });

  it("its result always passes validateSheetName, every time", () => {
    const inputs = [...REFUSED, ...KEPT].flatMap(([, c]) => positions(c));
    for (let i = 0; i < 3; i++) for (const name of inputs) expect(validateSheetName(sanitizeSheetName(name))).toBeNull();
  });
});

describe("the writer refuses such sheet names before writing (JSE-100)", () => {
  async function refusal(wb: Workbook, index: number, sheet: string, c: string): Promise<void> {
    for (const write of [() => toUint8Array(wb), () => toBlob(wb)]) {
      const err = await errorOf(write);
      expect(err).toBeInstanceOf(ValidationError);
      expect(isExcelError(err) && err.code).toBe("INVALID_SHEET_NAME");
      expect((err as ValidationError).details).toEqual({ sheet, index, problem: "forbidden-char" });
      expect((err as Error).message).toBe(
        `Sheet ${index + 1} name ${JSON.stringify(sheet)} contains a character that cannot be stored in the file (${label(c)}).`,
      );
    }
  }

  it.each(REFUSED)("%s in a sheet name, in every position", async (_l, c) => {
    for (const name of positions(c)) await refusal({ sheets: [{ name, rows: [[1]] }] }, 0, name, c);
  });

  it("a name that would equal another sheet's in the file", async () => {
    await refusal({ sheets: [{ name: "A\u0001", rows: [[1]] }, { name: "A", rows: [[2]] }] }, 0, "A\u0001", "\u0001");
    await refusal({ sheets: [{ name: "A", rows: [[1]] }, { name: "A\u0001", rows: [[2]] }] }, 1, "A\u0001", "\u0001");
    await refusal({ sheets: [{ name: "a", rows: [[1]] }, { name: "A\uFFFF", rows: [[2]] }] }, 1, "A\uFFFF", "\uFFFF");
  });

  it("a name that would be empty in the file", async () => {
    for (const name of ["\u0001", "\uFFFE", "\uD800", "\u0000\u001F"]) await refusal({ sheets: [{ name, rows: [[1]] }] }, 0, name, name[0]!);
  });

  it("a sheet with a print area or an autofilter, whose built-in name would point at another name", async () => {
    await refusal({ sheets: [{ name: "A\u0001", rows: [[1]], print: { printArea: "A1:B2" } }] }, 0, "A\u0001", "\u0001");
    await refusal({ sheets: [{ name: "A\u0001", rows: [[1]], print: { printTitles: { rows: "1:1" } } }] }, 0, "A\u0001", "\u0001");
    await refusal({ sheets: [{ name: "A\u0001", rows: [["h"], [1]], autoFilter: "A1:A2" }] }, 0, "A\u0001", "\u0001");
  });

  it("the message for \\ / ? * [ ] : is unchanged, also when the name holds both kinds", async () => {
    for (const name of ["a/b", "a/\u0001"]) {
      const err = await errorOf(toUint8Array({ sheets: [{ name, rows: [] }] }));
      expect((err as Error).message).toBe(`Sheet 1 name ${JSON.stringify(name)} contains one of \\ / ? * [ ] :.`);
      expect((err as ValidationError).details).toEqual({ sheet: name, index: 0, problem: "forbidden-char" });
    }
  });

  it("the same workbook is refused every time", async () => {
    const wb: Workbook = { sheets: [{ name: "S", rows: [[1]] }, { name: "T\u0002", rows: [[1]] }] };
    for (let i = 0; i < 20; i++) expect(await errorOf(toUint8Array(wb))).toMatchObject({ code: "INVALID_SHEET_NAME", details: { index: 1 } });
  });
});

describe("fromDataset and fromDatasets refuse such sheet names (JSE-100)", () => {
  it.each(REFUSED)("%s", async (_l, c) => {
    const name = `A${c}`;
    for (const f of [() => fromDataset({ data: [] }, { name }), () => fromDatasets([{ data: [] }], { name })]) {
      const err = await errorOf(f);
      expect(err).toBeInstanceOf(ValidationError);
      expect(err).toMatchObject({ code: "INVALID_SHEET_NAME", details: { sheet: name, problem: "forbidden-char" } });
    }
  });

  it.each(KEPT)("%s is accepted", (_l, c) => {
    expect(fromDataset({ data: [] }, { name: `A${c}` }).name).toBe(`A${c}`);
    expect(fromDatasets([{ data: [] }], { name: `A${c}` }).name).toBe(`A${c}`);
  });
});

describe("custom property names XML cannot store (JSE-100)", () => {
  const wb = (custom: Array<{ name: string; value: string | number | boolean }>): Workbook => ({
    properties: { created: new Date(0), modified: new Date(0), custom },
    sheets: [{ name: "S", rows: [[1]] }],
  });

  it.each(REFUSED)("%s in a property name, in every position", async (_l, c) => {
    for (const name of positions(c)) {
      const err = await errorOf(toUint8Array(wb([{ name: "first", value: 1 }, { name, value: 2 }])));
      expect(err).toBeInstanceOf(ValidationError);
      expect(err).toMatchObject({ code: "INVALID_PROPERTY", details: { index: 1 } });
      expect((err as ValidationError).details).toEqual({ index: 1 });
      expect((err as Error).message).toBe(`Custom property names must not contain a character that cannot be stored in the file (${label(c)}).`);
    }
  });

  it("before the duplicate check: names that would collide, or be empty, in the file", async () => {
    expect(await errorOf(toUint8Array(wb([{ name: "k\u0001", value: 1 }, { name: "k", value: 2 }])))).toMatchObject({
      code: "INVALID_PROPERTY",
      details: { index: 0 },
    });
    expect(await errorOf(toUint8Array(wb([{ name: "k\uD800", value: 1 }, { name: "K", value: 2 }])))).toMatchObject({
      code: "INVALID_PROPERTY",
      details: { index: 0 },
    });
    expect(await errorOf(toUint8Array(wb([{ name: "\u0001", value: 1 }])))).toMatchObject({ code: "INVALID_PROPERTY", details: { index: 0 } });
  });

  it("names with characters XML carries write as before; values still drop the others", async () => {
    const p = await parts(wb([{ name: "k\t", value: 1 }, { name: "k\u007F", value: "v\u0001" }, { name: "😀", value: true }]));
    expect(p.get("docProps/custom.xml")).toBe(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
        '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
        '<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="k&#9;"><vt:i4>1</vt:i4></property>' +
        '<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="3" name="k\u007F"><vt:lpwstr>v</vt:lpwstr></property>' +
        '<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="4" name="😀"><vt:bool>true</vt:bool></property>' +
        "</Properties>",
    );
  });
});

describe("valid unusual sheet names write the same bytes as before (JSE-100)", () => {
  /** The three built-in names of one sheet, given the sheet name as the defined name text holds it. */
  const builtins = (q: string): string =>
    "<definedNames>" +
    `<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">${q}!$A$1:$A$2</definedName>` +
    `<definedName name="_xlnm.Print_Area" localSheetId="0">${q}!$A$1:$B$2</definedName>` +
    `<definedName name="_xlnm.Print_Titles" localSheetId="0">${q}!$1:$1</definedName>` +
    "</definedNames>";
  // Expected strings taken from 2.7.4's output.
  const cases: Array<[string, string, string]> = [
    ["A\t", "A&#9;", "'A\t'"],
    ["A\nB", "A&#10;B", "'A\nB'"],
    ["A\rB", "A&#13;B", "'A_x000D_B'"],
    ["A\u007F", "A\u007F", "'A\u007F'"],
    ["A\u0085", "A\u0085", "'A\u0085'"],
    ["A\u009F", "A\u009F", "'A\u009F'"],
    ["😀 x", "😀 x", "'😀 x'"],
    ["it's Q1", "it's Q1", "'it''s Q1'"],
    ["A B", "A B", "'A B'"],
    ['A&<>"', "A&amp;&lt;&gt;&quot;", "'A&amp;&lt;&gt;\"'"],
    ["\uFFFD\u200B\uFEFF", "\uFFFD\u200B\uFEFF", "'\uFFFD\u200B\uFEFF'"],
    [`${"x".repeat(30)}😀`, `${"x".repeat(30)}😀`, `'${"x".repeat(30)}😀'`],
    ["_x0041_", "_x0041_", "'_x005F_x0041_'"],
  ];
  it.each(cases)("%j", async (name, attr, quoted) => {
    const p = await parts({
      properties: { created: new Date(0), modified: new Date(0) },
      sheets: [{ name, rows: [["h"], [1]], autoFilter: "A1:A2", print: { printArea: "A1:B2", printTitles: { rows: "1:1" } } }],
    });
    const workbook = p.get("xl/workbook.xml")!;
    expect(/<sheets>.*<\/sheets>/.exec(workbook)?.[0]).toBe(`<sheets><sheet name="${attr}" sheetId="1" r:id="rId1"/></sheets>`);
    expect(/<definedNames>[\s\S]*<\/definedNames>/.exec(workbook)?.[0]).toBe(builtins(quoted));
  });
});
