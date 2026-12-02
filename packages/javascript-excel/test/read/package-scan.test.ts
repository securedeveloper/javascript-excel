/// <reference types="node" />
// JSE-72: ActiveX controls, embedded packages, customUI and parts no
// relationship reaches are reported as UNSUPPORTED_PART, wherever in the
// relationship graph they sit. All packages are generated here.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { toUint8Array } from "../../src/index";
import { ReadContext } from "../../src/internal/read/context";
import { DEFAULT_LIMITS } from "../../src/internal/read/limits";
import { Package } from "../../src/internal/read/opc";
import { readImpl } from "../../src/internal/read/reader";
import { scanPackageParts } from "../../src/internal/read/scan";
import { openZip } from "../../src/internal/zip/read";
import { importDataset } from "../../src/import";
import { read, type ReadOptions } from "../../src/read";
import type { ExcelWarning } from "../../src/warnings";
import { ALL } from "../conformance/corpus";
import { build, type BuildOptions } from "./build";

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT = "http://schemas.openxmlformats.org/package/2006/content-types";
const NEW_KINDS = new Set(["activeX", "embeddedPackage", "customUI", "unreferencedPart"]);

/** A relationships part; `type` is a full URI or a suffix of the officeDocument namespace. */
function rels(list: Array<[id: string, type: string, target: string, external?: boolean]>): string {
  const body = list
    .map(([id, type, target, ext]) => `<Relationship Id="${id}" Type="${type.includes("://") ? type : `${REL}/${type}`}" Target="${target}"${ext ? ' TargetMode="External"' : ""}/>`)
    .join("");
  return `<?xml version="1.0"?><Relationships xmlns="${PKG_REL}">${body}</Relationships>`;
}

/** [Content_Types].xml as build() writes it, plus extra Default and Override entries. */
function contentTypes(defaults: Record<string, string> = {}, overrides: Record<string, string> = {}): string {
  const d = Object.entries({ rels: "application/vnd.openxmlformats-package.relationships+xml", xml: "application/xml", ...defaults })
    .map(([ext, t]) => `<Default Extension="${ext}" ContentType="${t}"/>`)
    .join("");
  const o = Object.entries({ "/xl/workbook.xml": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml", ...overrides })
    .map(([p, t]) => `<Override PartName="${p}" ContentType="${t}"/>`)
    .join("");
  return `<?xml version="1.0"?><Types xmlns="${CT}">${d}${o}</Types>`;
}

const CELL = '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>';
const unsupported = (w: ExcelWarning[]) => w.filter((x) => x.code === "UNSUPPORTED_PART").map((x) => [x.partKind, x.part]);
const readOf = async (o: BuildOptions, ro?: ReadOptions) => read(await build(o), ro);

/** An ActiveX control as Excel stores it: sheet -> control -> activeX1.xml -> activeXControlBinary -> activeX1.bin. */
const ACTIVEX_PARTS: Record<string, string | Uint8Array> = {
  "xl/activeX/activeX1.xml": '<ax:ocx xmlns:ax="http://schemas.microsoft.com/office/2006/activeX" ax:classid="{8BD21D40-EC42-11CE-9E0D-00AA006002F3}" ax:persistence="persistStorage" r:id="rId1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>',
  "xl/activeX/_rels/activeX1.xml.rels": rels([["rId1", "http://schemas.microsoft.com/office/2006/relationships/activeXControlBinary", "activeX1.bin"]]),
  "xl/activeX/activeX1.bin": new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3]),
  "[Content_Types].xml": contentTypes({ bin: "application/vnd.ms-office.activeX" }, { "/xl/activeX/activeX1.xml": "application/vnd.ms-office.activeX+xml" }),
};

describe("ActiveX controls (partKind 'activeX')", () => {
  it("a control relationship on a sheet", async () => {
    const r = await readOf({ sheets: [CELL], sheetRels: { 0: [["rId3", "control", "../activeX/activeX1.xml"]] }, parts: ACTIVEX_PARTS });
    expect(unsupported(r.warnings)).toEqual([["activeX", "xl/activeX/activeX1.xml"]]);
    expect(r.warnings[0]!.message).toBe("The workbook contains ActiveX controls, which are not read.");
    expect(r.workbook.sheets[0]!.rows[0]![0]!.value).toBe(1);
  });

  it("a control referenced only from a drawing", async () => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rD", "drawing", "../drawings/drawing1.xml"]] },
      parts: { ...ACTIVEX_PARTS, "xl/drawings/drawing1.xml": "<xdr:wsDr/>", "xl/drawings/_rels/drawing1.xml.rels": rels([["rC", "control", "../activeX/activeX1.xml"]]) },
    });
    expect(unsupported(r.warnings)).toEqual([["drawing", "xl/drawings/drawing1.xml"], ["activeX", "xl/activeX/activeX1.xml"]]);
  });

  it("a part with the ActiveX content type, whatever the relationship calls it", async () => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rX", "http://example.com/relationships/custom", "../activeX/activeX1.xml"]] },
      parts: ACTIVEX_PARTS,
    });
    expect(unsupported(r.warnings)).toEqual([["activeX", "xl/activeX/activeX1.xml"]]);
  });
});

describe("embedded packages (partKind 'embeddedPackage')", () => {
  const docx = new Uint8Array([0x50, 0x4b, 3, 4, 1, 2, 3]);
  it("a package relationship on a sheet", async () => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rP", "package", "../embeddings/Microsoft_Word_Document.docx"]] },
      parts: { "xl/embeddings/Microsoft_Word_Document.docx": docx },
    });
    expect(unsupported(r.warnings)).toEqual([["embeddedPackage", "xl/embeddings/Microsoft_Word_Document.docx"]]);
    expect(r.warnings[0]!.message).toMatch(/^The workbook contains embedded packages/);
  });

  it("a package referenced only from a legacy (VML) drawing", async () => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rV", "vmlDrawing", "../drawings/vmlDrawing1.vml"]] },
      parts: {
        "xl/drawings/vmlDrawing1.vml": "<xml/>",
        "xl/drawings/_rels/vmlDrawing1.vml.rels": rels([["rP", "package", "../embeddings/Microsoft_Word_Document.docx"]]),
        "xl/embeddings/Microsoft_Word_Document.docx": docx,
      },
    });
    expect(unsupported(r.warnings)).toEqual([["vmlDrawing", "xl/drawings/vmlDrawing1.vml"], ["embeddedPackage", "xl/embeddings/Microsoft_Word_Document.docx"]]);
  });
});

describe("customUI (partKind 'customUI')", () => {
  it.each([
    ["Office 2007", "http://schemas.microsoft.com/office/2006/relationships/ui/extensibility", "customUI/customUI.xml"],
    ["Office 2010 and later", "http://schemas.microsoft.com/office/2007/relationships/ui/extensibility", "customUI/customUI14.xml"],
  ])("a package relationship to a ribbon customisation (%s)", async (_, type, target) => {
    const r = await readOf({
      sheets: [CELL],
      parts: { [target]: '<customUI xmlns="http://schemas.microsoft.com/office/2006/01/customui" onLoad="Ribbon_Load"/>' },
      override: { "_rels/.rels": rels([["rId1", "officeDocument", "xl/workbook.xml"], ["rUI", type, target]]) },
    });
    expect(unsupported(r.warnings)).toEqual([["customUI", target]]);
    expect(r.warnings[0]!.message).toMatch(/^The workbook contains custom ribbon UI/);
  });
});

describe("parts no relationship reaches (partKind 'unreferencedPart')", () => {
  it("a vbaProject.bin without a relationship or a content type", async () => {
    const r = await readOf({ sheets: [CELL], parts: { "xl/vbaProject.bin": new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]) } });
    expect(r.warnings).toEqual([
      {
        code: "UNSUPPORTED_PART",
        message: 'The package contains 1 part that no relationship refers to ("xl/vbaProject.bin"), which is not read.',
        part: "xl/vbaProject.bin",
        partKind: "unreferencedPart",
      },
    ]);
  });

  it("one warning for several, naming the first in zip order; with or without a content type", async () => {
    const r = await readOf({
      sheets: [CELL],
      parts: { "payload.exe": new Uint8Array([0x4d, 0x5a, 0x90, 0]), "xl/media/x.dat": "x" },
      override: { "[Content_Types].xml": contentTypes({ exe: "application/octet-stream" }) },
    });
    expect(unsupported(r.warnings)).toEqual([["unreferencedPart", "payload.exe"]]);
    expect(r.warnings[0]!.message).toBe('The package contains 2 parts that no relationship refers to (first: "payload.exe"), which are not read.');
  });

  it("parts reached only through an unreferenced part are unreferenced too", async () => {
    const r = await readOf({
      sheets: [CELL],
      parts: { "xl/drawings/drawing9.xml": "<x/>", "xl/drawings/_rels/drawing9.xml.rels": rels([["r", "image", "../media/image1.png"]]), "xl/media/image1.png": "png" },
    });
    expect(unsupported(r.warnings)).toEqual([["unreferencedPart", "xl/drawings/drawing9.xml"]]);
    expect(r.warnings[0]!.message).toMatch(/^The package contains 3 parts/);
  });

  it("a part under a relationships part that is not well-formed counts as unreferenced; the read goes on", async () => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rD", "drawing", "../drawings/drawing1.xml"]] },
      parts: { "xl/drawings/drawing1.xml": "<x/>", "xl/drawings/_rels/drawing1.xml.rels": "<Relationships><broken>", "xl/activeX/activeX1.bin": "x" },
    });
    expect(unsupported(r.warnings)).toEqual([["drawing", "xl/drawings/drawing1.xml"], ["unreferencedPart", "xl/drawings/_rels/drawing1.xml.rels"]]);
    expect(r.warnings[1]!.message).toMatch(/^The package contains 2 parts/);
  });

  it.each([["[TRASH]/0000.dat"], ["%5Btrash%5D/0000.dat"], ["xl/[trash]/0000.dat"]])("only the exact [trash]/ folder at the root is exempt: %s is reported", async (name) => {
    const r = await readOf({ sheets: [CELL], parts: { [name]: "x" } });
    expect(unsupported(r.warnings)).toEqual([["unreferencedPart", name]]);
  });

  it("Office's [trash] folder, relationships parts of reached parts and [Content_Types].xml are not reported", async () => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rH", "hyperlink", "https://example.com", true]] },
      parts: { "[trash]/0000.dat": new Uint8Array([1, 2, 3]) },
    });
    expect(r.warnings).toEqual([]);
  });

  it("a relationship target that differs only in case or uses ../ still reaches its part", async () => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rD", "drawing", "../Drawings/./Drawing1.XML"]] },
      parts: { "xl/drawings/drawing1.xml": "<x/>" },
    });
    expect(unsupported(r.warnings)).toEqual([["drawing", "xl/Drawings/Drawing1.XML"]]);
  });
});

describe("part names: percent-encoding and equivalence (OPC)", () => {
  /** A sheet with a drawing whose relationships point at `targets` (relative to xl/drawings/). */
  const withDrawing = (targets: string[], parts: Record<string, string | Uint8Array>): BuildOptions => ({
    sheets: [CELL],
    sheetRels: { 0: [["rD", "drawing", "../drawings/drawing1.xml"]] },
    parts: {
      "xl/drawings/drawing1.xml": "<x/>",
      "xl/drawings/_rels/drawing1.xml.rels": rels(targets.map((t, i) => [`r${i}`, "image", t])),
      ...parts,
    },
  });

  it.each([
    ["a percent-encoded space in both", "../media/image%201.png", "xl/media/image%201.png"],
    ["encoded UTF-8 in both", "../media/%C3%A4.png", "xl/media/%C3%A4.png"],
    ["encoded UTF-8 in the zip, the character in the target", "../media/\u00e4.png", "xl/media/%C3%A4.png"],
    ["encoded in the target, raw in the zip (as 2.4.0)", "../media/image%201.png", "xl/media/image 1.png"],
    ["an encoded unreserved character", "../media/%41.png", "xl/media/a.png"],
  ])("%s: the part is reached", async (_, target, entry) => {
    const r = await readOf(withDrawing([JSON.parse(`"${target}"`) as string], { [entry]: "png" }));
    expect(unsupported(r.warnings)).toEqual([["drawing", "xl/drawings/drawing1.xml"]]);
  });

  it.each([
    ["%2E%2E is a name, not a parent folder", "%2E%2E/evil.bin", "xl/evil.bin"],
    ["%2F is not a folder separator", "../media/a%2Fb.bin", "xl/media/a/b.bin"],
    ["%5C is not a folder separator", "../media/a%5Cb.bin", "xl/media/a/b.bin"],
    ["double encoding is decoded once", "../media/%2541.bin", "xl/media/A.bin"],
  ])("%s: an encoded target does not reach another part", async (_, target, entry) => {
    const r = await readOf(withDrawing([target], { [entry]: "x" }));
    expect(unsupported(r.warnings)).toEqual([["drawing", "xl/drawings/drawing1.xml"], ["unreferencedPart", entry]]);
  });

  it("two entries with equivalent names do not count as one reached part: the later one is unreferenced", async () => {
    const r = await readOf(withDrawing(["../media/a%20b.bin"], { "xl/media/a b.bin": "1", "xl/media/a%20b.bin": "2" }));
    expect(unsupported(r.warnings)).toEqual([["drawing", "xl/drawings/drawing1.xml"], ["unreferencedPart", "xl/media/a%20b.bin"]]);
  });
});

describe("Excel 4 macro sheets, case-insensitive types and content types", () => {
  const MS = "http://schemas.microsoft.com/office/2006/relationships";
  it.each([
    ["xlMacrosheet", `${MS}/xlMacrosheet`],
    ["xlIntlMacrosheet", `${MS}/xlIntlMacrosheet`],
    ["ECMA macrosheet", `${REL}/macrosheet`],
  ])("a %s relationship is a macro sheet: left out of sheets and reported", async (_, type) => {
    const bytes = await build({
      sheets: [CELL],
      override: {
        "xl/workbook.xml": `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rS1"/><sheet name="Macro1" sheetId="2" r:id="rM"/></sheets></workbook>`,
        "xl/_rels/workbook.xml.rels": rels([["rS1", "worksheet", "worksheets/sheet1.xml"], ["rM", type, "macrosheets/sheet1.xml"]]),
      },
      parts: { "xl/macrosheets/sheet1.xml": "<xm:macrosheet/>" },
    });
    const r = await read(bytes);
    expect(r.workbook.sheets.map((s) => s.name)).toEqual(["Sheet1"]);
    expect(unsupported(r.warnings)).toEqual([["macrosheet", "xl/macrosheets/sheet1.xml"]]);
  });

  it.each([
    ["macrosheet", "application/vnd.ms-excel.macrosheet+xml", "macrosheet"],
    ["international macro sheet", "application/vnd.ms-excel.intlmacrosheet+xml", "macrosheet"],
    ["oleObject", "application/vnd.openxmlformats-officedocument.oleObject", "oleObject"],
    ["vbaProject", "application/vnd.ms-office.vbaProject", "vbaProject"],
    ["embedded .docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "embeddedPackage"],
    ["embedded macro-enabled .xlsm", "application/vnd.ms-excel.sheet.macroEnabled.12", "embeddedPackage"],
  ])("a %s content type behind a harmless relationship (image) is reported by the content type", async (_, contentType, kind) => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rI", "image", "../media/payload1.bin"]] },
      parts: { "xl/media/payload1.bin": "x" },
      override: { "[Content_Types].xml": contentTypes({}, { "/xl/media/payload1.bin": contentType }) },
    });
    expect(unsupported(r.warnings)).toEqual([["image", "xl/media/payload1.bin"], [kind, "xl/media/payload1.bin"]]);
  });

  it("relationship types are compared without regard to case", async () => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rO", "OLEOBJECT", "../embeddings/oleObject1.bin"], ["rC", "Control", "../activeX/activeX1.xml"]] },
      parts: { "xl/embeddings/oleObject1.bin": "x", "xl/activeX/activeX1.xml": "<x/>" },
    });
    expect(unsupported(r.warnings)).toEqual([["oleObject", "xl/embeddings/oleObject1.bin"], ["activeX", "xl/activeX/activeX1.xml"]]);
  });

  it("Office web add-ins (task panes and web extensions): 'webExtension'", async () => {
    const r = await readOf({
      sheets: [CELL],
      parts: {
        "xl/webextensions/taskpanes.xml": "<wetp:taskpanes/>",
        "xl/webextensions/_rels/taskpanes.xml.rels": rels([["r1", "http://schemas.microsoft.com/office/2011/relationships/webextension", "webextension1.xml"]]),
        "xl/webextensions/webextension1.xml": "<we:webextension/>",
      },
      override: { "_rels/.rels": rels([["rId1", "officeDocument", "xl/workbook.xml"], ["rW", "http://schemas.microsoft.com/office/2011/relationships/webextensiontaskpanes", "xl/webextensions/taskpanes.xml"]]) },
    });
    expect(unsupported(r.warnings)).toEqual([["webExtension", "xl/webextensions/taskpanes.xml"]]);
    expect(r.warnings[0]!.message).toMatch(/^The workbook contains Office web add-ins/);
  });

  it("attached toolbars belong to the VBA family: 'vbaProject'", async () => {
    const r = await readOf({
      sheets: [CELL],
      workbookRels: [["rT", "http://schemas.microsoft.com/office/2006/relationships/attachedToolbars", "attachedToolbars.bin"]],
      parts: { "xl/attachedToolbars.bin": "x" },
    });
    expect(unsupported(r.warnings)).toEqual([["vbaProject", "xl/attachedToolbars.bin"]]);
  });
});

describe("hostile relationships parts the scan reads", () => {
  const nested = (relsXml: string): BuildOptions => ({ sheets: [CELL], sheetRels: { 0: [["rD", "drawing", "../drawings/drawing1.xml"]] }, parts: { "xl/drawings/drawing1.xml": "<x/>", "xl/drawings/_rels/drawing1.xml.rels": relsXml } });
  it("a DTD in a nested relationships part throws XML_DTD_FORBIDDEN (2.4.0 read the file)", async () => {
    await expect(readOf(nested(`<!DOCTYPE r [<!ENTITY a "b">]><Relationships xmlns="${PKG_REL}"/>`))).rejects.toMatchObject({ code: "XML_DTD_FORBIDDEN" });
  });
  it("a DTD in the relationships part of a sheet left out by `sheets` throws too", async () => {
    const o: BuildOptions = { sheets: [CELL, CELL], sheetRels: { 1: [["rD", "drawing", "../drawings/drawing1.xml"]] } };
    const bytes = await build({ ...o, override: { "xl/worksheets/_rels/sheet2.xml.rels": `<!DOCTYPE r><Relationships xmlns="${PKG_REL}"/>` } });
    await expect(read(bytes, { sheets: [0] })).rejects.toMatchObject({ code: "XML_DTD_FORBIDDEN" });
  });
});

describe("existing kinds found deeper in the graph", () => {
  it("an OLE object referenced only from a drawing is reported as 'oleObject'", async () => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rD", "drawing", "../drawings/drawing1.xml"]] },
      parts: {
        "xl/drawings/drawing1.xml": "<x/>",
        "xl/drawings/_rels/drawing1.xml.rels": rels([["rO", "oleObject", "../embeddings/oleObject1.bin"]]),
        "xl/embeddings/oleObject1.bin": new Uint8Array([0xd0, 0xcf]),
      },
    });
    expect(unsupported(r.warnings)).toEqual([["drawing", "xl/drawings/drawing1.xml"], ["oleObject", "xl/embeddings/oleObject1.bin"]]);
  });

  it("a query table under a table (as Excel stores it) is reported as 'queryTable'", async () => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rT", "table", "../tables/table1.xml"]] },
      parts: {
        "xl/tables/table1.xml": "<x/>",
        "xl/tables/_rels/table1.xml.rels": rels([["rQ", "queryTable", "../queryTables/queryTable1.xml"]]),
        "xl/queryTables/queryTable1.xml": "<x/>",
      },
    });
    expect(unsupported(r.warnings)).toEqual([["table", "xl/tables/table1.xml"], ["queryTable", "xl/queryTables/queryTable1.xml"]]);
  });

  it("active content on a sheet left out by `sheets` is still reported; passive content there is not, as before", async () => {
    const o: BuildOptions = {
      sheets: [CELL, CELL],
      sheetRels: { 1: [["rD", "drawing", "../drawings/drawing1.xml"], ["rC", "control", "../activeX/activeX1.xml"], ["rO", "oleObject", "../embeddings/oleObject1.bin"]] },
      parts: { ...ACTIVEX_PARTS, "xl/drawings/drawing1.xml": "<x/>", "xl/embeddings/oleObject1.bin": "x" },
    };
    expect(unsupported((await readOf(o, { sheets: [0] })).warnings)).toEqual([["activeX", "xl/activeX/activeX1.xml"], ["oleObject", "xl/embeddings/oleObject1.bin"]]);
    expect(unsupported((await readOf(o)).warnings)).toEqual([["drawing", "xl/drawings/drawing1.xml"], ["oleObject", "xl/embeddings/oleObject1.bin"], ["activeX", "xl/activeX/activeX1.xml"]]);
  });

  it("images under drawings and comments under VML are not reported on their own (unchanged)", async () => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rD", "drawing", "../drawings/drawing1.xml"]] },
      parts: { "xl/drawings/drawing1.xml": "<x/>", "xl/drawings/_rels/drawing1.xml.rels": rels([["rI", "image", "../media/image1.png"]]), "xl/media/image1.png": "png" },
    });
    expect(unsupported(r.warnings)).toEqual([["drawing", "xl/drawings/drawing1.xml"]]);
  });

  it("importDataset passes the warnings on like any read warning", async () => {
    const bytes = await build({ sheets: ['<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c></row><row r="2"><c r="A2"><v>1</v></c></row></sheetData>'], parts: { "x.bin": "x" } });
    const seen: string[] = [];
    await importDataset(bytes, { onWarning: (w) => seen.push(`${w.code} ${w.partKind}`) });
    expect(seen).toContain("UNSUPPORTED_PART unreferencedPart");
  });
});

describe("limits", () => {
  it("never inflates the parts it classifies: a payload over maxEntryBytes is reported, not read", async () => {
    const big = new Uint8Array(300_000).fill(7);
    const r = await readOf(
      { sheets: [CELL], sheetRels: { 0: [["rP", "package", "../embeddings/big.docx"]] }, parts: { "xl/embeddings/big.docx": big, "big-orphan.bin": big } },
      { limits: { maxEntryBytes: 100_000 } },
    );
    expect(unsupported(r.warnings)).toEqual([["embeddedPackage", "xl/embeddings/big.docx"], ["unreferencedPart", "big-orphan.bin"]]);
  });

  it("relationships parts read for the scan count against the zip and XML limits", async () => {
    const deep = `<Relationships xmlns="${PKG_REL}">${"<a>".repeat(70)}${"</a>".repeat(70)}</Relationships>`;
    const bytes = await build({ sheets: [CELL], sheetRels: { 0: [["rD", "drawing", "../drawings/drawing1.xml"]] }, parts: { "xl/drawings/drawing1.xml": "<x/>", "xl/drawings/_rels/drawing1.xml.rels": deep } });
    await expect(read(bytes)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
  });

  it("does not mark the relationships parts it reads as consumed (retainParts keeps them)", async () => {
    const drawingRels = rels([["rI", "image", "../media/image1.png"]]);
    const r = await readImpl(
      await build({
        sheets: [CELL],
        sheetRels: { 0: [["rD", "drawing", "../drawings/drawing1.xml"]] },
        parts: { "xl/drawings/drawing1.xml": "<x/>", "xl/drawings/_rels/drawing1.xml.rels": drawingRels, "xl/media/image1.png": "png" },
      }),
      {},
      { retainParts: true },
    );
    expect([...r.parts!.keys()].sort()).toEqual(["xl/drawings/_rels/drawing1.xml.rels", "xl/drawings/drawing1.xml", "xl/media/image1.png"]);
  });

  it("consults the signal while walking the graph", async () => {
    const list: Array<[string, string, string]> = [];
    for (let i = 0; i < 10; i++) list.push([`r${i}`, "drawing", `../drawings/drawing${i}.xml`]);
    const bytes = await build({ sheets: [CELL], sheetRels: { 0: list } });
    let stop = false;
    const signal = { get aborted() { return stop; }, reason: new Error("stop") };
    const ctx = new ReadContext(openZip(bytes), DEFAULT_LIMITS, signal, undefined, undefined);
    const pkg = new Package(ctx);
    await pkg.loadContentTypes();
    stop = true;
    await expect(scanPackageParts(pkg)).rejects.toThrow("stop");
  });
});

describe("scanPackageParts (shared with inspect)", () => {
  it("lists every classified part in breadth-first order and the unreferenced parts", async () => {
    const bytes = await build({
      sheets: [CELL],
      workbookRels: [["rV", "vbaProject", "vbaProject.bin"]],
      sheetRels: { 0: [["rD", "drawing", "../drawings/drawing1.xml"], ["rC", "control", "../activeX/activeX1.xml"], ["rL", "oleObject", "file:///c:/x.xls", true]] },
      parts: { ...ACTIVEX_PARTS, "xl/vbaProject.bin": "x", "xl/drawings/drawing1.xml": "<x/>", "stray.txt": "x" },
    });
    const ctx = new ReadContext(openZip(bytes), DEFAULT_LIMITS, undefined, undefined, undefined);
    const pkg = new Package(ctx);
    await pkg.loadContentTypes();
    const scan = await scanPackageParts(pkg);
    expect(scan.found).toEqual([
      { kind: "vbaProject", part: "xl/vbaProject.bin", source: "xl/workbook.xml", external: false },
      { kind: "drawing", part: "xl/drawings/drawing1.xml", source: "xl/worksheets/sheet1.xml", external: false },
      { kind: "activeX", part: "xl/activeX/activeX1.xml", source: "xl/worksheets/sheet1.xml", external: false },
      { kind: "oleObject", part: "xl/worksheets/sheet1.xml", source: "xl/worksheets/sheet1.xml", external: true },
      { kind: "activeX", part: "xl/activeX/activeX1.bin", source: "xl/activeX/activeX1.xml", external: false },
    ]);
    expect(scan.unreferenced).toEqual(["stray.txt"]);
    expect(ctx.consumed.size).toBe(1); // [Content_Types].xml only: the scan reads relationships parts without consuming them
  });
});

describe("clean workbooks stay without these warnings", () => {
  const dirs = ["../fixtures/read/", "../fixtures/import/xlsx/"];
  const files = dirs.flatMap((d) => readdirSync(new URL(d, import.meta.url)).filter((f) => f.endsWith(".xlsx")).map((f) => [`${d}${f}`, () => new Uint8Array(readFileSync(new URL(`${d}${f}`, import.meta.url)))] as const));
  const written = ALL.filter((e) => !e.heavy).map((e) => [`written: ${e.id}`, () => toUint8Array(e.workbook(), e.options)] as const);

  it("the corpus has files to check", () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
    expect(written.length).toBeGreaterThanOrEqual(10);
  });

  it.each([...files, ...written])("%s", async (_, bytesOf) => {
    const bytes = await bytesOf();
    const ctx = new ReadContext(openZip(bytes), DEFAULT_LIMITS, undefined, undefined, undefined);
    const pkg = new Package(ctx);
    await pkg.loadContentTypes();
    const scan = await scanPackageParts(pkg);
    expect(scan.unreferenced).toEqual([]);
    expect(scan.found.filter((f) => NEW_KINDS.has(f.kind))).toEqual([]);
    const { warnings } = await read(bytes);
    expect(warnings.filter((w) => w.partKind !== undefined && NEW_KINDS.has(w.partKind))).toEqual([]);
    // Only the passive kinds these files have (LibreOffice writes a drawing for its chart).
    expect(warnings.filter((w) => w.code === "UNSUPPORTED_PART" && w.partKind !== "drawing")).toEqual([]);
  });
});
