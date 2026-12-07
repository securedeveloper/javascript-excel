// JSE-58: one cell's text is bounded by maxCellTextLength (shared strings,
// inline strings, <v> and <f> text), counted while it streams in; and every
// warning that quotes file text quotes a short excerpt, never the whole text.
import { describe, expect, it } from "vitest";
import { excerpt, quoted } from "../../src/internal/excerpt";
import { decodeXstring, StringItem, XstringLength } from "../../src/internal/read/strings";
import { DEFAULT_READ_LIMITS, read, readSheetNames } from "../../src/read";
import { build, letters } from "./build";

const cellRow = (cells: string) => `<sheetData><row r="1">${cells}</row></sheetData>`;

describe("maxCellTextLength: the default", () => {
  it("is 1 Mi characters, on by default, and is part of DEFAULT_READ_LIMITS", () => {
    expect(DEFAULT_READ_LIMITS.maxCellTextLength).toBe(1_048_576);
  });

  it("a cell at Excel's own limit (32,767 characters) reads with the defaults", async () => {
    const s = letters(32_767);
    const bytes = await build({ sheets: [cellRow(`<c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>${s}</t></is></c>`)], sharedStrings: [s] });
    const { workbook } = await read(bytes);
    expect(workbook.sheets[0]!.rows[0]![0]!.value).toBe(s);
    expect(workbook.sheets[0]!.rows[0]![1]!.value).toBe(s);
  });
});

describe("maxCellTextLength: the measured hostile file (one 16,000,000-character shared string)", () => {
  const big = letters(16_000_000);
  const rows = Array.from({ length: 200 }, (_, r) => `<row r="${r + 2}"><c r="A${r + 2}" t="s"><v>1</v></c></row>`).join("");
  const file = build({ sheets: [`<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row>${rows}</sheetData>`], sharedStrings: ["date", big] });

  it("is small on disk", async () => {
    expect((await file).length).toBeLessThan(400_000);
  });

  it("is refused by the default limit with LimitError naming the part", async () => {
    await expect(read(await file)).rejects.toMatchObject({
      name: "LimitError",
      code: "LIMIT_EXCEEDED",
      details: { limit: "maxCellTextLength", max: 1_048_576, value: 1_048_577, part: "xl/sharedStrings.xml" },
    });
  });

  it("maxXmlTokenLength does not limit text: with only that limit lowered the string still reads", async () => {
    // The string is used by several cells: maxTotalTextLength (JSE-63) is turned off to test the token limit alone.
    const { workbook } = await read(await file, { limits: { maxXmlTokenLength: 64 * 1024, maxCellTextLength: 16_000_000, maxTotalTextLength: Number.POSITIVE_INFINITY } });
    expect((workbook.sheets[0]!.rows[1]![0]!.value as string).length).toBe(16_000_000);
  });

  it("with maxRows (deferred shared strings) the limit applies too", async () => {
    await expect(read(await file, { maxRows: 3 })).rejects.toMatchObject({ details: { limit: "maxCellTextLength" } });
  });
});

describe("maxCellTextLength: at and over the limit, for every place a cell's text comes from", () => {
  const s10 = "abcdefghij";
  const cases: Array<[string, () => Promise<Uint8Array>]> = [
    ["shared string", () => build({ sheets: [cellRow('<c r="A1" t="s"><v>0</v></c>')], sharedStrings: [s10] })],
    ["shared string, two <t> outside runs", () => build({ sheets: [cellRow('<c r="A1" t="s"><v>0</v></c>')], sharedStrings: "<si><t>abcde</t><t>fghij</t></si>" })],
    ["shared rich text (runs together)", () => build({ sheets: [cellRow('<c r="A1" t="s"><v>0</v></c>')], sharedStrings: "<si><r><t>abcd</t></r><r><rPr><b/></rPr><t>efghij</t></r></si>" })],
    ["inline string", () => build({ sheets: [cellRow(`<c r="A1" t="inlineStr"><is><t>${s10}</t></is></c>`)] })],
    ["inline rich text", () => build({ sheets: [cellRow('<c r="A1" t="inlineStr"><is><r><t>abcde</t></r><r><t>fghij</t></r></is></c>')] })],
    ["formula string result (t=str)", () => build({ sheets: [cellRow(`<c r="A1" t="str"><f>A2</f><v>${s10}</v></c>`)] })],
    ["number cell text", () => build({ sheets: [cellRow("<c r=\"A1\"><v>1234567890</v></c>")] })],
    ["formula text", () => build({ sheets: [cellRow('<c r="A1"><f>SUM(A2:A9)</f><v>1</v></c>')] })],
    ["entities count once", () => build({ sheets: [cellRow('<c r="A1" t="inlineStr"><is><t>&amp;&lt;&gt;&quot;&apos;&#65;&#x42;cde</t></is></c>')] })],
    ["_xHHHH_ escapes count once", () => build({ sheets: [cellRow('<c r="A1" t="inlineStr"><is><t>_x0041__x000D_cdefghij</t></is></c>')] })],
  ];
  for (const [label, make] of cases) {
    it(`${label}: 10 characters read with maxCellTextLength 10 and are refused with 9`, async () => {
      const bytes = await make();
      await expect(read(bytes, { limits: { maxCellTextLength: 10 } })).resolves.toBeDefined();
      await expect(read(bytes, { limits: { maxCellTextLength: 9 } })).rejects.toMatchObject({
        name: "LimitError",
        code: "LIMIT_EXCEEDED",
        details: { limit: "maxCellTextLength", max: 9, value: 10 },
      });
    });
  }

  it("a sheet cell's error names the part and the cell", async () => {
    const bytes = await build({ sheets: [cellRow('<c r="C1" t="inlineStr"><is><t>0123456789</t></is></c>')] });
    await expect(read(bytes, { limits: { maxCellTextLength: 5 } })).rejects.toMatchObject({
      details: { limit: "maxCellTextLength", part: "xl/worksheets/sheet1.xml", ref: "C1" },
    });
  });

  it("phonetic runs are not cell text and do not count", async () => {
    const bytes = await build({ sheets: [cellRow('<c r="A1" t="s"><v>0</v></c>')], sharedStrings: `<si><t>abc</t><rPh sb="0" eb="1"><t>${"x".repeat(50)}</t></rPh></si>` });
    await expect(read(bytes, { limits: { maxCellTextLength: 3 } })).resolves.toBeDefined();
  });

  it("strings past maxRows that are never decoded do not count", async () => {
    const bytes = await build({ sheets: [cellRow('<c r="A1" t="s"><v>0</v></c>')], sharedStrings: ["ok", "x".repeat(100)] });
    await expect(read(bytes, { maxRows: 1, limits: { maxCellTextLength: 10 } })).resolves.toBeDefined();
  });

  it("must be a positive number, like every limit; readSheetNames accepts and checks it", async () => {
    const bytes = await build({ sheets: [cellRow("")] });
    await expect(read(bytes, { limits: { maxCellTextLength: 0 } })).rejects.toThrow(TypeError);
    await expect(readSheetNames(bytes, { limits: { maxCellTextLength: -1 } })).rejects.toThrow(TypeError);
    await expect(readSheetNames(bytes, { limits: { maxCellTextLength: 1 } })).resolves.toHaveLength(1);
  });
});

describe("the length is counted while the text streams in", () => {
  it("StringItem throws as soon as the text passes the limit, before the rest arrives", () => {
    let fed = 0;
    const item = new StringItem(undefined, 100);
    item.open("t", new Map() as never);
    expect(() => {
      for (let i = 0; i < 1000; i++) {
        item.text("x".repeat(50));
        fed++;
      }
    }).toThrow(expect.objectContaining({ details: expect.objectContaining({ limit: "maxCellTextLength" }) }));
    expect(fed).toBe(2); // the third chunk passes 100
  });

  it("XstringLength gives decodeXstring(s).length for every split of the input (seeded fuzz)", () => {
    const alphabet = ["_", "x", "0", "4", "1", "A", "f", "_x00", "_x0041_", "_x005F_", "D_", "é", "😀"];
    let seed = 12345;
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    let runs = 0;
    for (let k = 0; k < 2000; k++) {
      let s = "";
      const parts = rnd(30);
      for (let i = 0; i < parts; i++) s += alphabet[rnd(alphabet.length)];
      const want = decodeXstring(s).length;
      // Every two-way split, and a random many-way split.
      for (let cut = 0; cut <= s.length; cut++) {
        const c = new XstringLength();
        c.add(s.slice(0, cut));
        expect(c.committed).toBeLessThanOrEqual(want);
        c.add(s.slice(cut));
        expect(c.end()).toBe(want);
        runs++;
      }
      const c = new XstringLength();
      for (let i = 0; i < s.length; ) {
        const step = 1 + rnd(5);
        c.add(s.slice(i, i + step));
        expect(c.committed).toBeLessThanOrEqual(want);
        i += step;
      }
      expect(c.end()).toBe(want);
    }
    expect(runs).toBeGreaterThan(10_000);
  });
});

describe("warnings quote an excerpt of file text, never the whole text (JSE-58)", () => {
  const long = letters(100_000);

  it("excerpt() and quoted() keep text up to 128 characters as it was and cut longer text to 64 characters plus its length", () => {
    expect(excerpt("A1")).toBe("A1");
    expect(quoted("abc")).toBe('"abc"');
    expect(excerpt("x".repeat(128))).toBe("x".repeat(128));
    expect(quoted("x".repeat(128))).toBe(JSON.stringify("x".repeat(128)));
    expect(excerpt("x".repeat(129))).toBe(`${"x".repeat(64)}… (129 characters)`);
    expect(excerpt(long)).toBe(`${long.slice(0, 64)}… (100000 characters)`);
    expect(quoted(long)).toBe(`"${long.slice(0, 64)}"… (100000 characters)`);
    // A surrogate pair is never cut in half.
    const emoji = `${"x".repeat(63)}😀${"y".repeat(100)}`;
    expect(excerpt(emoji)).toBe(`${"x".repeat(63)}… (165 characters)`);
  });

  it("INVALID_CELL_REF, INVALID_SHARED_STRING, ROWS_TRUNCATED, HYPERLINK_RANGE_REDUCED", async () => {
    const name = letters(31) + long.slice(0, 5000);
    const bytes = await build({
      sheets: [
        {
          name,
          xml:
            `<sheetData><row r="1"><c r="${long}"><v>1</v></c><c r="A1" t="s"><v>${long}</v></c></row>` +
            `<row r="2"><c r="A2"><v>1</v></c></row><row r="3"><c r="A3"><v>1</v></c></row></sheetData>` +
            `<hyperlinks><hyperlink ref="A1:${long}" location="S!A1"/></hyperlinks>`,
        },
      ],
      sharedStrings: ["x"],
    });
    const { warnings } = await read(bytes, { maxRows: 2 });
    const codes = warnings.map((w) => w.code);
    expect(codes).toEqual(expect.arrayContaining(["INVALID_CELL_REF", "INVALID_SHARED_STRING", "ROWS_TRUNCATED", "HYPERLINK_RANGE_REDUCED"]));
    for (const w of warnings) expect(w.message.length, w.code).toBeLessThan(400);
    // Fields keep the full values.
    expect(warnings.find((w) => w.code === "ROWS_TRUNCATED")!.sheet).toBe(name);
    expect(warnings.find((w) => w.code === "HYPERLINK_RANGE_REDUCED")!.ref).toBe(`A1:${long}`);
    expect(warnings.find((w) => w.code === "INVALID_CELL_REF")!.message).toContain("(100000 characters)");
  });

  it("MISSING_PART quotes an excerpt of the target and the sheet name", async () => {
    const target = `${long}.xml`;
    const bytes = await build({
      sheets: [cellRow("")],
      workbookRels: [["rSt", "styles", target]],
    });
    const { warnings } = await read(bytes);
    const w = warnings.find((x) => x.code === "MISSING_PART")!;
    expect(w.message.length).toBeLessThan(400);
    expect(w.part!.length).toBeGreaterThan(100_000);
  });

  it("an XML error naming a long element quotes an excerpt", async () => {
    const tag = `x${long}`;
    const bytes = await build({ sheets: [`<sheetData></sheetData><${tag}>`] });
    const err = await read(bytes).catch((e: unknown) => e as Error);
    expect(err).toMatchObject({ code: "XML_MALFORMED" });
    expect((err as Error).message.length).toBeLessThan(400);
  });
});

describe("a number cell's <v> is counted as written: _xHHHH_ is not decoded there (review)", () => {
  it("14 raw characters that would decode to 2 are refused at 13 and returned as written", async () => {
    const bytes = await build({ sheets: [cellRow('<c r="A1"><v>_x0041__x0042_</v></c>')] });
    await expect(read(bytes, { limits: { maxCellTextLength: 13 } })).rejects.toMatchObject({ details: { limit: "maxCellTextLength", max: 13, ref: "A1" } });
    const { workbook } = await read(bytes, { limits: { maxCellTextLength: 14 } });
    expect(workbook.sheets[0]!.rows[0]![0]!.value).toBe("_x0041__x0042_");
  });
});

describe("non-cell text the reader keeps is bounded by maxCellTextLength too (review M1)", () => {
  const ROOT_RELS_EXTRA = (extra: string) =>
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>${extra}</Relationships>`;
  const coreRel = '<Relationship Id="rC" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>';
  const appRel = '<Relationship Id="rA" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>';
  const customRel = '<Relationship Id="rU" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties" Target="docProps/custom.xml"/>';
  const t10 = "abcdefghij";

  const cases: Array<[string, string, () => Promise<Uint8Array>]> = [
    ["header/footer text", "xl/worksheets/sheet1.xml", () => build({ sheets: [`<sheetData/><headerFooter><oddHeader>${t10}</oddHeader></headerFooter>`] })],
    ["a defined name's formula", "xl/workbook.xml", () => build({ sheets: [cellRow("")], workbookExtra: `<definedNames><definedName name="N">${t10}</definedName></definedNames>` })],
    [
      "a core property (dc:title)",
      "docProps/core.xml",
      () =>
        build({
          sheets: [cellRow("")],
          override: { "_rels/.rels": ROOT_RELS_EXTRA(coreRel) },
          parts: { "docProps/core.xml": `<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${t10}</dc:title></cp:coreProperties>` },
        }),
    ],
    [
      "an extended property (Company)",
      "docProps/app.xml",
      () =>
        build({
          sheets: [cellRow("")],
          override: { "_rels/.rels": ROOT_RELS_EXTRA(appRel) },
          parts: { "docProps/app.xml": `<?xml version="1.0"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Company>${t10}</Company></Properties>` },
        }),
    ],
    [
      "a custom property value",
      "docProps/custom.xml",
      () =>
        build({
          sheets: [cellRow("")],
          override: { "_rels/.rels": ROOT_RELS_EXTRA(customRel) },
          parts: {
            "docProps/custom.xml": `<?xml version="1.0"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="P"><vt:lpwstr>${t10}</vt:lpwstr></property></Properties>`,
          },
        }),
    ],
  ];
  for (const [label, part, make] of cases) {
    it(`${label}: 10 characters read at 10 and are refused at 9, naming ${part}`, async () => {
      const bytes = await make();
      await expect(read(bytes, { limits: { maxCellTextLength: 10 } })).resolves.toBeDefined();
      await expect(read(bytes, { limits: { maxCellTextLength: 9 } })).rejects.toMatchObject({
        name: "LimitError",
        code: "LIMIT_EXCEEDED",
        details: { limit: "maxCellTextLength", max: 9, value: 10, part },
      });
    });
  }

  it("readSheetNames applies it to defined names", async () => {
    const bytes = await build({ sheets: [cellRow("")], workbookExtra: `<definedNames><definedName name="N">${t10}</definedName></definedNames>` });
    await expect(readSheetNames(bytes, { limits: { maxCellTextLength: 9 } })).rejects.toMatchObject({ details: { limit: "maxCellTextLength", part: "xl/workbook.xml" } });
  });

  it("header text is counted while it streams in: a 2,000,000-character header is refused by the default", async () => {
    const bytes = await build({ sheets: [`<sheetData/><headerFooter><oddHeader>${letters(2_000_000)}</oddHeader></headerFooter>`] });
    await expect(read(bytes)).rejects.toMatchObject({ details: { limit: "maxCellTextLength", max: 1_048_576, value: 1_048_577 } });
  });

  it("text in attributes (sheet names, hyperlink target, location, tooltip, display) is bounded by maxXmlTokenLength", async () => {
    const long = "t".repeat(300);
    const bytes = await build({
      sheets: [`<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><hyperlinks><hyperlink ref="A1" r:id="rH" location="${long}" tooltip="${long}" display="${long}"/></hyperlinks>`],
      sheetRels: { 0: [["rH", "hyperlink", `https://example.com/${long}`, true]] },
    });
    await expect(read(bytes, { limits: { maxXmlTokenLength: 1000 } })).resolves.toBeDefined();
    await expect(read(bytes, { limits: { maxXmlTokenLength: 200 } })).rejects.toMatchObject({ details: { limit: "maxXmlTokenLength" } });
  });
});
