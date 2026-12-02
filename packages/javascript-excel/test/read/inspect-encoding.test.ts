// JSE-71 review F2: the DOCTYPE search and the encodings of XML parts.
// Every part inspect inflates is searched for `<!DOCTYPE` (UTF-8, UTF-16,
// UTF-32 and UTF-7 forms), whatever its name or content type; an XML part
// (by content type, by name, or as the target of a relationship to an XML
// part) in an encoding OPC does not allow is refused with XML_MALFORMED and
// `details.encoding`.
import { describe, expect, it } from "vitest";
import { inspect, read } from "../../src/read";
import { build } from "./build";
import { DTD, rawZip, richParts, storedBlocks, zipParts, type Parts } from "./inspect-files";

const DRAWING = "xl/drawings/drawing1.xml";
const PLAIN = '<?xml version="1.0"?><r/>';
const WITH_DTD = `<?xml version="1.0"?>${DTD}<r/>`;

function utf32(text: string, order: "le" | "be", bom: boolean): Uint8Array {
  const cps = [...(bom ? "﻿" : ""), ...text].map((c) => c.codePointAt(0)!);
  const out = new Uint8Array(cps.length * 4);
  const view = new DataView(out.buffer);
  cps.forEach((cp, i) => view.setUint32(i * 4, cp, order === "le"));
  return out;
}

/** UTF-7 with every markup character base64-encoded, as a UTF-7 writer does. */
function utf7(text: string): Uint8Array {
  const map: Record<string, string> = { "<": "+ADw-", ">": "+AD4-", '"': "+ACI-", "!": "+ACE-" };
  return new TextEncoder().encode([...text].map((c) => map[c] ?? c).join(""));
}

/** IBM037 (EBCDIC) for the characters used here. */
function ebcdic(text: string): Uint8Array {
  const table: Record<string, number> = { " ": 0x40, "<": 0x4c, "?": 0x6f, ">": 0x6e, "!": 0x5a, "=": 0x7e, '"': 0x7f, ".": 0x4b, "/": 0x61 };
  return Uint8Array.from([...text], (c) => {
    if (table[c] !== undefined) return table[c]!;
    const k = c.charCodeAt(0);
    if (k >= 48 && k <= 57) return 0xf0 + k - 48;
    const base = (lo: number, from: string) => lo + (k - from.charCodeAt(0));
    if (c >= "a" && c <= "i") return base(0x81, "a");
    if (c >= "j" && c <= "r") return base(0x91, "j");
    if (c >= "s" && c <= "z") return base(0xa2, "s");
    if (c >= "A" && c <= "I") return base(0xc1, "A");
    if (c >= "J" && c <= "R") return base(0xd1, "J");
    return base(0xe2, "S");
  });
}

async function refusal(p: Parts): Promise<{ code?: string; details?: Record<string, unknown> } | undefined> {
  return inspect(await zipParts(p)).then(
    () => undefined,
    (e: { code?: string; details?: Record<string, unknown> }) => e,
  );
}

function withPart(name: string, data: string | Uint8Array, edit?: (p: Parts) => void): Parts {
  const p = richParts();
  p.set(name, data);
  edit?.(p);
  return p;
}

describe("inspect: XML parts in encodings OPC does not allow (XML_MALFORMED, details.encoding)", () => {
  it.each([
    ["UTF-32LE without a BOM", utf32(WITH_DTD, "le", false), "UTF-32LE"],
    ["UTF-32LE with a BOM", utf32(WITH_DTD, "le", true), "UTF-32LE"],
    ["UTF-32BE without a BOM", utf32(WITH_DTD, "be", false), "UTF-32BE"],
    ["UTF-32BE with a BOM", utf32(WITH_DTD, "be", true), "UTF-32BE"],
    ["UTF-32LE, no DOCTYPE", utf32(PLAIN, "le", false), "UTF-32LE"],
    ["UTF-7", utf7(`<?xml version="1.0" encoding="UTF-7"?><!DOCTYPE r><r/>`), "UTF-7"],
    ["EBCDIC", ebcdic(`<?xml version="1.0" encoding="IBM037"?><!DOCTYPE r><r/>`), "EBCDIC"],
    ["a declaration naming ISO-8859-1", `<?xml version="1.0" encoding="ISO-8859-1"?><r/>`, "ISO-8859-1"],
  ])("a drawing in %s", async (_, data, encoding) => {
    const err = await refusal(withPart(DRAWING, data));
    expect(err?.code).toBe("XML_MALFORMED");
    expect(err?.details).toMatchObject({ part: DRAWING, encoding });
  });

  it("a part read parses (a worksheet) whose declaration names UTF-7: read accepts it, inspect refuses it", async () => {
    const p = richParts();
    p.set("xl/worksheets/sheet2.xml", (p.get("xl/worksheets/sheet2.xml") as string).replace('<?xml version="1.0"?>', '<?xml version="1.0" encoding="UTF-7"?>'));
    const bytes = await zipParts(p);
    await expect(read(bytes)).resolves.toBeDefined();
    const err = await inspect(bytes).then(() => undefined, (e: { code?: string; details?: unknown }) => e);
    expect(err?.code).toBe("XML_MALFORMED");
    expect(err?.details).toMatchObject({ part: "xl/worksheets/sheet2.xml", encoding: "UTF-7" });
  });

  it("a part named .png that a drawing relationship points at is XML: in UTF-32 it is refused", async () => {
    const p = withPart("xl/drawings/d.png", utf32(PLAIN, "le", false), (q) => {
      q.set("xl/drawings/_rels/drawing1.xml.rels", (q.get("xl/drawings/_rels/drawing1.xml.rels") as string).replace("</Relationships>", '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="d.png"/></Relationships>'));
    });
    const err = await refusal(p);
    expect(err?.code).toBe("XML_MALFORMED");
    expect(err?.details).toMatchObject({ part: "xl/drawings/d.png", encoding: "UTF-32LE" });
  });

  it("UTF-8, UTF-16 with a BOM, and declarations naming UTF-8 or UTF-16 are accepted", async () => {
    const u16 = (t: string) => Uint8Array.from([0xff, 0xfe, ...[...t].flatMap((c) => [c.charCodeAt(0), 0])]);
    for (const data of [PLAIN, `﻿${PLAIN}`, '<?xml version="1.0" encoding="utf-8"?><r/>', '<?xml version="1.0" encoding="UTF-16"?><r/>', u16(PLAIN)]) {
      expect(await refusal(withPart(DRAWING, data))).toBeUndefined();
    }
  });

  it("a binary part that is not XML may start with any bytes", async () => {
    expect(await refusal(withPart("xl/vbaProject.bin", new Uint8Array([0x3c, 0, 0, 0, 0x4c, 0x6f, 0xa7, 0x94])))).toBeUndefined();
    expect(await refusal(withPart("xl/media/image1.png", utf32(PLAIN, "be", true)))).toBeUndefined();
  });
});

describe("inspect: the DOCTYPE search covers every part, whatever its name or content type", () => {
  it("a drawing relationship to xl/drawings/d.png (image/png) holding a DOCTYPE", async () => {
    const p = withPart("xl/drawings/d.png", WITH_DTD, (q) => {
      q.set("xl/drawings/_rels/drawing1.xml.rels", (q.get("xl/drawings/_rels/drawing1.xml.rels") as string).replace("</Relationships>", '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="d.png"/></Relationships>'));
    });
    expect((await refusal(p))?.code).toBe("XML_DTD_FORBIDDEN");
  });

  it("VML held in a .bin part with a vmlDrawing content type", async () => {
    const p = withPart("xl/drawings/vmlDrawing2.bin", `<xml>${DTD}<v:shape/></xml>`, (q) => {
      q.set("[Content_Types].xml", (q.get("[Content_Types].xml") as string).replace("</Types>", '<Override PartName="/xl/drawings/vmlDrawing2.bin" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/></Types>'));
    });
    const err = await refusal(p);
    expect(err?.code).toBe("XML_DTD_FORBIDDEN");
    expect(err?.details?.["part"]).toBe("xl/drawings/vmlDrawing2.bin");
  });

  it.each([
    ["UTF-7", utf7("<!DOCTYPE r>")],
    ["UTF-32LE", utf32("<!DOCTYPE r>", "le", false)],
    ["UTF-32BE", utf32("<!DOCTYPE r>", "be", false)],
    ["UTF-16BE", Uint8Array.from([..."<!doctype r>"].flatMap((c) => [0, c.charCodeAt(0)]))],
  ])("a %s DOCTYPE in an image", async (_, data) => {
    const bytes = new Uint8Array(70_000 + data.length);
    bytes.set(data, 65_530); // across a 64 KiB boundary
    expect((await refusal(withPart("xl/media/image1.png", bytes)))?.code).toBe("XML_DTD_FORBIDDEN");
  });

  it("documented false positive: a DOCTYPE inside a comment of a part read does not parse is refused", async () => {
    expect((await refusal(withPart("xl/comments1.xml", `<?xml version="1.0"?><comments><!-- ${DTD} --></comments>`)))?.code).toBe("XML_DTD_FORBIDDEN");
  });
});

describe("inspect: the encoding is decided on the whole declaration, however the part is chunked (review 2)", () => {
  const UTF7_DTD = "<!-- +AC0-+AC0-+AD4-+ADw-!DOCTYPE worksheet +AFs-+ADw-!ENTITY x SYSTEM +ACI-file:///etc/passwd+ACI-+AD4-+AF0-+AD4-+ADw-!-+AC0- -->";
  const sheet = (decl: string) => `${decl}${UTF7_DTD}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`;

  it("A: a parsed sheet whose declaration puts encoding=\"UTF-7\" after 1,100 spaces", async () => {
    const p = richParts();
    p.set("xl/worksheets/sheet2.xml", sheet(`<?xml version="1.0"${" ".repeat(1100)}encoding="UTF-7"?>`));
    const bytes = await zipParts(p);
    await expect(read(bytes)).resolves.toBeDefined();
    const err = await refusal(p);
    expect(err?.code).toBe("XML_MALFORMED");
    expect(err?.details).toMatchObject({ part: "xl/worksheets/sheet2.xml", encoding: "UTF-7" });
  });

  it("B: a parsed sheet whose first inflated chunk is 10 bytes (stored blocks), then 60,000 empty blocks", async () => {
    const p = richParts();
    const xml = sheet('<?xml version="1.0" encoding="UTF-7"?>');
    p.set("xl/worksheets/sheet2.xml", xml);
    const bytes = rawZip(p, { "xl/worksheets/sheet2.xml": storedBlocks(new TextEncoder().encode(xml), 10, 60_000) });
    await expect(read(bytes)).resolves.toBeDefined();
    const err = await inspect(bytes).then(() => undefined, (e: { code?: string; details?: Record<string, unknown> }) => e);
    expect(err?.code).toBe("XML_MALFORMED");
    expect(err?.details).toMatchObject({ part: "xl/worksheets/sheet2.xml", encoding: "UTF-7" });
  });

  it("B': a byte order mark split over 1-byte chunks is still seen (UTF-32LE)", async () => {
    const p = richParts();
    const data = utf32(PLAIN, "le", true);
    p.set(DRAWING, data);
    p.set("xl/worksheets/sheet2.xml", data);
    const bytes = rawZip(p, { [DRAWING]: storedBlocks(data, 1, 3), "xl/worksheets/sheet2.xml": storedBlocks(data, 1, 3) });
    const err = await inspect(bytes).then(() => undefined, (e: { code?: string; details?: Record<string, unknown> }) => e);
    expect(err?.code).toMatch(/^XML_MALFORMED$/);
  });

  it.each([
    ["+ADw!DOCTYPE (a base64 run ended by '!')", "+ADw!DOCTYPE r+AD4-"],
    ["+ADwAIQBE-OCTYPE", "+ADwAIQBE-OCTYPE r+AD4-"],
    ["+AHgAPAAh-DOCTYPE", "+AHgAPAAh-DOCTYPE r+AD4-"],
  ])("an unparsed drawing with a 1,100-space declaration naming UTF-7 and %s", async (_, body) => {
    const err = await refusal(withPart(DRAWING, `<?xml version="1.0"${" ".repeat(1100)}encoding="UTF-7"?>${body}<r/>`));
    expect(err?.code).toBe("XML_MALFORMED");
    expect(err?.details).toMatchObject({ part: DRAWING, encoding: "UTF-7" });
  });

  it("an unparsed drawing whose declaration arrives in 10-byte chunks", async () => {
    const p = richParts();
    const xml = `<?xml version="1.0" encoding="UTF-7"?><r/>`;
    p.set(DRAWING, xml);
    const bytes = rawZip(p, { [DRAWING]: storedBlocks(new TextEncoder().encode(xml), 10, 5_000) });
    const err = await inspect(bytes).then(() => undefined, (e: { code?: string; details?: Record<string, unknown> }) => e);
    expect(err?.details).toMatchObject({ part: DRAWING, encoding: "UTF-7" });
  });

  it("an upper-case <?XML …?> is not a declaration: refused as malformed (XML parsers reject it as a reserved target)", async () => {
    const err = await refusal(withPart(DRAWING, `<?XML version="1.0" encoding="UTF-7"?><r/>`));
    expect(err?.code).toBe("XML_MALFORMED");
    expect(err?.details).toMatchObject({ part: DRAWING });
  });

  it("an unparsed declaration longer than maxXmlTokenLength is refused as a token would be", async () => {
    const p = withPart(DRAWING, `<?xml version="1.0"${" ".repeat(500)}?><r/>`);
    const err = await inspect(await zipParts(p), { limits: { maxXmlTokenLength: 200 } }).then(() => undefined, (e: { code?: string; details?: Record<string, unknown> }) => e);
    expect(err?.code).toBe("LIMIT_EXCEEDED");
    expect(err?.details).toMatchObject({ limit: "maxXmlTokenLength", part: DRAWING });
  });

  it("details.encoding and details.declaration are short, printable excerpts of what the file declares", async () => {
    const long = await refusal(withPart(DRAWING, `<?xml version="1.0" encoding="x${"y".repeat(1000)}"?><r/>`));
    expect(long?.code).toBe("XML_MALFORMED");
    expect((long?.details?.["encoding"] as string).length).toBeLessThanOrEqual(40);
    const odd = await refusal(withPart(DRAWING, `<?xml version="1.0" encoding="${"x\u0001".repeat(500)}"?><r/>`));
    expect(odd?.code).toBe("XML_MALFORMED");
    const declaration = odd?.details?.["declaration"] as string;
    expect(declaration.length).toBeLessThanOrEqual(40);
    expect(declaration).toMatch(/^[\x20-\x7e]*$/);
  });
});

describe("inspect: relationship parts read already parsed are not counted twice (review 2)", () => {
  it("a file read reads at exactly maxTotalBytes is inspected at that limit", async () => {
    // Every part of this file is parsed by read, so inspect inflates nothing more.
    const bytes = await build({ sheets: ['<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>'] });
    let lo = 1;
    let hi = 1_000_000;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const ok = await read(bytes, { limits: { maxTotalBytes: mid } }).then(() => true, () => false);
      if (ok) hi = mid;
      else lo = mid + 1;
    }
    await expect(read(bytes, { limits: { maxTotalBytes: lo - 1 } })).rejects.toThrow();
    const r = await inspect(bytes, { limits: { maxTotalBytes: lo } });
    expect(r.inflatedBytes).toBe(lo);
  });
});

describe("inspect: the XML declaration follows the XMLDecl grammar and stands at the very start (review 3)", () => {
  const SHEET = "xl/worksheets/sheet2.xml";
  const body = (p: Parts) => (p.get(SHEET) as string).replace('<?xml version="1.0"?>', "");
  const bad = [
    ["two encodings", '<?xml version="1.0" encoding="UTF-8" encoding="UTF-7"?>'],
    ["encoding inside the version's value", `<?xml version="encoding='UTF-8'" encoding="UTF-7"?>`],
    ["another attribute before it", '<?xml version="1.0" x-encoding="UTF-8" encoding="UTF-7"?>'],
    ["attributes out of order", '<?xml encoding="UTF-8" version="1.0"?>'],
    ["no version", '<?xml encoding="UTF-8"?>'],
    ["an unquoted value", "<?xml version=1.0?>"],
  ];
  it.each(bad)("a parsed sheet whose declaration has %s", async (_, decl) => {
    const p = richParts();
    p.set(SHEET, decl + body(p));
    const err = await refusal(p);
    expect(err?.code).toBe("XML_MALFORMED");
    expect(err?.details?.["part"]).toBe(SHEET);
  });
  it.each(bad)("an unparsed drawing whose declaration has %s", async (_, decl) => {
    const err = await refusal(withPart(DRAWING, `${decl}<r/>`));
    expect(err?.code).toBe("XML_MALFORMED");
    expect(err?.details?.["part"]).toBe(DRAWING);
  });

  it.each([
    ["a comment", "<!-- c -->"],
    ["a processing instruction", "<?pi x?>"],
    ["a space", " "],
  ])("a declaration naming UTF-7 after %s is refused, parsed or not", async (_, before) => {
    const decl = '<?xml version="1.0" encoding="UTF-7"?>';
    const p = richParts();
    p.set(SHEET, before + decl + body(p));
    expect((await refusal(p))?.code).toBe("XML_MALFORMED");
    expect((await refusal(withPart(DRAWING, `${before}${decl}<r/>`)))?.code).toBe("XML_MALFORMED");
  });

  it("a BOM-less UTF-16 drawing whose declaration names UTF-7 (either byte order)", async () => {
    const text = '<?xml version="1.0" encoding="UTF-7"?><r/>';
    const le = Uint8Array.from([...text].flatMap((c) => [c.charCodeAt(0), 0]));
    const be = Uint8Array.from([...text].flatMap((c) => [0, c.charCodeAt(0)]));
    for (const data of [le, be]) expect((await refusal(withPart(DRAWING, data)))?.details).toMatchObject({ part: DRAWING, encoding: "UTF-7" });
  });

  it("well-formed declarations are accepted: version only, with encoding and standalone, single quotes, spaces and line breaks", async () => {
    for (const decl of ['<?xml version="1.0"?>', `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>`, '<?xml\n version = "1.0"\r\n\tencoding = "UTF-16"?>', '<?xml version="1.0" standalone="no"?>']) {
      expect(await refusal(withPart(DRAWING, `${decl}<r/>`)), decl).toBeUndefined();
    }
  });
});
