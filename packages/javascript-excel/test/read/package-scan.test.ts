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
import { detectFormat, read, type ReadOptions } from "../../src/read";
import { writeZip } from "../../src/internal/zip/write";
import type { ExcelWarning } from "../../src/warnings";
import { ALL } from "../conformance/corpus";
import { build, type BuildOptions } from "./build";

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT = "http://schemas.openxmlformats.org/package/2006/content-types";
const NEW_KINDS = new Set(["activeX", "embeddedPackage", "customUI", "unreferencedPart", "externalTarget"]);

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
        parts: ["xl/vbaProject.bin"],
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
    expect(r.warnings[0]!.parts).toEqual(["payload.exe", "xl/media/x.dat"]);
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

  it.each([["[trash]/0000.dat"], ["[TRASH]/0000.dat"], ["%5Btrash%5D/0000.dat"], ["xl/[trash]/0000.dat"]])("Office's discarded parts are not exempt: %s is reported", async (name) => {
    const r = await readOf({ sheets: [CELL], parts: { [name]: "x" } });
    expect(unsupported(r.warnings)).toEqual([["unreferencedPart", name]]);
  });

  it("every unreferenced name is in `parts`, so a consumer can tolerate [trash]/ itself", async () => {
    const r = await readOf({ sheets: [CELL], parts: { "[trash]/0000.dat": "x", "[trash]/0001.dat": "y" } });
    const w = r.warnings.find((x) => x.partKind === "unreferencedPart")!;
    expect(w.parts).toEqual(["[trash]/0000.dat", "[trash]/0001.dat"]);
    expect(w.parts!.every((n) => n.startsWith("[trash]/"))).toBe(true);
  });

  it("relationships parts of reached parts and [Content_Types].xml are not reported", async () => {
    const r = await readOf({ sheets: [CELL], sheetRels: { 0: [["rH", "hyperlink", "https://example.com", true]] } });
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

  it("double encoding is decoded once: %2541 does not reach A", async () => {
    const r = await readOf(withDrawing(["../media/%2541.bin"], { "xl/media/A.bin": "x" }));
    expect(unsupported(r.warnings)).toEqual([["drawing", "xl/drawings/drawing1.xml"], ["unreferencedPart", "xl/media/A.bin"]]);
  });

  it("names are decoded once on both sides: a target %2561 no longer matches an entry %61 (2.4.0 matched it by decoding only the target)", async () => {
    const r = await readOf(withDrawing(["../media/%2561.bin"], { "xl/media/%61.bin": "x" }));
    expect(unsupported(r.warnings)).toEqual([["drawing", "xl/drawings/drawing1.xml"], ["unreferencedPart", "xl/media/%61.bin"]]);
  });

  it("a name with a literal % that is not an escape is decoded once (2.4.0 read it)", async () => {
    const sheet = '<sheetData><row r="1"><c r="A1"><v>7</v></c></row></sheetData>';
    const bytes = await build({
      sheets: [CELL],
      override: {
        "xl/_rels/workbook.xml.rels": rels([["rS1", "worksheet", "worksheets/%%34%31s.xml"]]),
        "xl/worksheets/sheet1.xml": null,
        "xl/worksheets/%%34%31s.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${sheet}</worksheet>`,
      },
    });
    const r = await read(bytes);
    expect(r.warnings).toEqual([]);
    expect(r.workbook.sheets[0]!.rows[0]![0]!.value).toBe(7);
  });

  it("a workbook part named with a literal % is found (2.4.0 read it)", async () => {
    const bytes = await build({
      sheets: [CELL],
      override: {
        "_rels/.rels": rels([["rId1", "officeDocument", "xl/%%34%31workbook.xml"]]),
        "xl/workbook.xml": null,
        "xl/%%34%31workbook.xml": `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"><sheets><sheet name="S" sheetId="1" r:id="rS1"/></sheets></workbook>`,
        "xl/_rels/workbook.xml.rels": null,
        "xl/_rels/%%34%31workbook.xml.rels": rels([["rS1", "worksheet", "worksheets/sheet1.xml"]]),
      },
    });
    const r = await read(bytes);
    expect(r.workbook.sheets.map((s) => s.name)).toEqual(["S"]);
    expect(r.warnings).toEqual([]);
  });

  it.each([
    ["differ in percent-encoding", "xl/media/a b.bin", "xl/media/a%20b.bin"],
    ["differ in encoded brackets (a relationships part)", "%5Btrash%5D/_rels/d.xml.rels", "[trash]/_rels/d.xml.rels"],
  ])("two entries whose names %s are an invalid package: ZIP_INVALID", async (_, a, b) => {
    const bytes = await build(withDrawing([], { [a]: "1", [b]: "2" }));
    await expect(read(bytes)).rejects.toMatchObject({ name: "FormatError", code: "ZIP_INVALID" });
  });
});

describe("names OPC forbids (partKind 'invalidPartName')", () => {
  const withDrawing = (target: string, parts: Record<string, string | Uint8Array>): BuildOptions => ({
    sheets: [CELL],
    sheetRels: { 0: [["rD", "drawing", "../drawings/drawing1.xml"]] },
    parts: { "xl/drawings/drawing1.xml": "<x/>", "xl/drawings/_rels/drawing1.xml.rels": rels([["r0", "image", target]]), ...parts },
  });
  const ACTIVE = rels([["rO", "oleObject", "/xl/embeddings/oleObject1.bin"], ["rP", "package", "/xl/embeddings/doc.docx"]]);
  const EMB = { "xl/embeddings/oleObject1.bin": "o", "xl/embeddings/doc.docx": "d" };

  it.each([
    ["%2E%2E", "%2E%2E/media/x.bin", "xl/media/x.bin"],
    ["mixed .%2E", ".%2E/media/x.bin", "xl/media/x.bin"],
    ["%2E", "%2E/x.bin", "xl/drawings/x.bin"],
    ["%2F", "../media/a%2Fb.bin", "xl/media/a/b.bin"],
    ["%5C", "../media/a%5cb.bin", "xl/media/a/b.bin"],
    ["a segment ending in a dot", "../media/x.", "xl/media/x."],
  ])("a target with %s: reported; the part a decoder resolves it to is reached", async (_, target, entry) => {
    const r = await readOf(withDrawing(target, { [entry]: "x" }));
    // A zip entry whose own name is forbidden ("x.") is listed first, then the relationships part with the target.
    const names = [...(entry.endsWith(".") ? [entry] : []), "xl/drawings/_rels/drawing1.xml.rels"];
    expect(unsupported(r.warnings)).toEqual([["drawing", "xl/drawings/drawing1.xml"], ["invalidPartName", names[0]]]);
    expect(r.warnings[1]!.parts).toEqual(names);
  });

  it("the reviewer's reproducer: ../%2E%2E/[trash]/d.xml scans the drawing it reaches either way", async () => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rD", "drawing", "../%2E%2E/[trash]/d.xml"]] },
      parts: { "[trash]/d.xml": "<x/>", "[trash]/_rels/d.xml.rels": ACTIVE, ...EMB },
    });
    expect(unsupported(r.warnings).map((w) => w[0])).toEqual(["drawing", "oleObject", "embeddedPackage", "invalidPartName"]);
  });

  it("active content behind the literal reading of a target is found too", async () => {
    const r = await readOf(withDrawing("a%2Fb.xml", { "xl/drawings/a%2Fb.xml": "<x/>", "xl/drawings/_rels/a%2Fb.xml.rels": ACTIVE, ...EMB }));
    const kinds = unsupported(r.warnings).map((w) => w[0]);
    expect(kinds).toEqual(["drawing", "oleObject", "embeddedPackage", "invalidPartName"]);
    expect(r.warnings.find((w) => w.partKind === "invalidPartName")!.parts).toEqual(["xl/drawings/a%2Fb.xml", "xl/drawings/_rels/a%2Fb.xml.rels", "xl/drawings/_rels/drawing1.xml.rels"]);
  });

  it.each([["xl/a%2Fb.bin"], ["xl/a%5Cb.bin"], ["xl/%2E%2E/b.bin"], ["xl/.%2E/b.bin"], ["xl/b./c.bin"], ["xl/../b.bin"], ["xl/media/x."]])("a zip entry named %s is reported", async (name) => {
    const r = await readOf({ sheets: [CELL], parts: { [name]: "x" } });
    expect(unsupported(r.warnings)).toEqual([["invalidPartName", name], ["unreferencedPart", name]]);
  });

  it("a sheet behind a %2E%2E target is still read, as 2.4.0 did", async () => {
    const bytes = await build({ sheets: [CELL], override: { "xl/_rels/workbook.xml.rels": rels([["rS1", "worksheet", "x/%2E%2E/worksheets/sheet1.xml"]]) } });
    const r = await read(bytes);
    expect(r.workbook.sheets[0]!.rows[0]![0]!.value).toBe(1);
    expect(unsupported(r.warnings)).toEqual([["invalidPartName", "xl/_rels/workbook.xml.rels"]]);
  });
});

describe("review 3: nothing listed in any relationships part escapes the scan", () => {
  const OLE_AND_PKG = (prefix: string) => rels([["rO", "oleObject", `${prefix}embeddings/ole.bin`], ["rP", "package", `${prefix}embeddings/doc.docx`]]);
  const BIN_OCTET = contentTypes({ bin: "application/octet-stream" });

  it("a relationship to a relationships part: that part's own relationships are read, and the target is invalidPartName", async () => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rD", "drawing", "../_rels/workbook.xml.rels"], ["rX", "customXml", "../_rels/_rels/workbook.xml.rels.rels"], ["rI", "image", "../embeddings/ole.bin"]] },
      parts: { "xl/_rels/_rels/workbook.xml.rels.rels": OLE_AND_PKG("../"), "xl/embeddings/ole.bin": "o", "xl/embeddings/doc.docx": "d" },
      override: { "[Content_Types].xml": BIN_OCTET },
    });
    const kinds = unsupported(r.warnings).map((w) => w[0]);
    expect(kinds).toEqual(expect.arrayContaining(["oleObject", "embeddedPackage", "invalidPartName"]));
    expect(r.warnings.find((w) => w.partKind === "invalidPartName")!.parts).toEqual(["xl/worksheets/_rels/sheet1.xml.rels"]);
  });

  it("a relationship to [Content_Types].xml: its relationships part is read too", async () => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rD", "drawing", "/[Content_Types].xml"]] },
      parts: { "_rels/[Content_Types].xml.rels": OLE_AND_PKG("/xl/"), "xl/embeddings/ole.bin": "o", "xl/embeddings/doc.docx": "d" },
    });
    expect(unsupported(r.warnings).map((w) => w[0])).toEqual(expect.arrayContaining(["oleObject", "embeddedPackage", "invalidPartName"]));
  });

  it("a relationships part whose owner nothing reaches is still classified; its targets stay unreferenced", async () => {
    const r = await readOf({
      sheets: [CELL],
      parts: { "xl/ghost/_rels/ghost.xml.rels": OLE_AND_PKG("/xl/"), "xl/embeddings/ole.bin": "o", "xl/embeddings/doc.docx": "d" },
    });
    expect(unsupported(r.warnings).map((w) => w[0])).toEqual(["oleObject", "embeddedPackage", "unreferencedPart"]);
    expect(r.warnings.at(-1)!.parts).toEqual(["xl/ghost/_rels/ghost.xml.rels", "xl/embeddings/ole.bin", "xl/embeddings/doc.docx"]);
  });

  it("a relationship without an Id is classified and reported; the model still ignores it", async () => {
    const r = await readOf({
      sheets: [CELL],
      parts: { "xl/vbaProject.bin": "v" },
      override: {
        "xl/_rels/workbook.xml.rels": `<Relationships xmlns="${PKG_REL}"><Relationship Id="rS1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/><Relationship Id="rX" Type="${REL}/customXml" Target="vbaProject.bin"/></Relationships>`,
      },
    });
    expect(unsupported(r.warnings)).toEqual([["vbaProject", "xl/vbaProject.bin"], ["invalidPartName", "xl/_rels/workbook.xml.rels"]]);
    expect(r.workbook.sheets.map((s) => s.name)).toEqual(["Sheet1"]);
  });

  it("a relationship without a Target is classified by its type and reported", async () => {
    const r = await readOf({ sheets: [CELL], sheetRels: { 0: [] }, override: { "xl/worksheets/_rels/sheet1.xml.rels": `<Relationships xmlns="${PKG_REL}"><Relationship Id="rO" Type="${REL}/oleObject"/></Relationships>` } });
    expect(unsupported(r.warnings)).toEqual([["oleObject", "xl/worksheets/_rels/sheet1.xml.rels"], ["invalidPartName", "xl/worksheets/_rels/sheet1.xml.rels"]]);
  });

  it.each([["/xl/x/%2E%2E/o.bin"], ["/xl/x/../o.bin"]])("an Override PartName %s: invalidPartName, and its type applies under both readings", async (partName) => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rI", "image", "../o.bin"]] },
      parts: { "xl/o.bin": "o" },
      override: { "[Content_Types].xml": contentTypes({}, { [partName]: "application/vnd.openxmlformats-officedocument.oleObject" }) },
    });
    expect(unsupported(r.warnings)).toEqual([["image", "xl/o.bin"], ["oleObject", "xl/o.bin"], ["invalidPartName", "[Content_Types].xml"]]);
  });

  it("a target with a malformed escape is read as 2.4.0 read it (kept raw, not decoded)", async () => {
    const name = "xl/%2f/%3%%\u00e9.xml";
    const bytes = await build({
      sheets: [CELL],
      override: {
        "xl/_rels/workbook.xml.rels": rels([["rS1", "worksheet", `/${JSON.parse(`"${name}"`)}`]]),
        "xl/worksheets/sheet1.xml": null,
        [JSON.parse(`"${name}"`)]: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${CELL}</worksheet>`,
      },
    });
    const r = await read(bytes);
    expect(r.workbook.sheets[0]!.rows[0]![0]!.value).toBe(1);
    expect(unsupported(r.warnings).map((w) => w[0])).toEqual(["invalidPartName"]);
  });

  it.each([
    ["xlsb", "application/vnd.ms-excel.sheet.binary.macroEnabled.main"],
    ["xlsm", "application/vnd.ms-excel.sheet.macroEnabled.main+xml"],
  ])("a forbidden Override for the workbook (%s type) does not change the format (as 2.4.0); the scan reports it", async (_, type) => {
    const bytes = await build({
      sheets: [CELL],
      override: { "[Content_Types].xml": contentTypes({}, { "/xl/workbook.xml": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml", "/xl/x/../workbook.xml": type }) },
    });
    expect(await detectFormat(bytes)).toBe("xlsx");
    const r = await read(bytes);
    expect(r.workbook.sheets[0]!.rows[0]![0]!.value).toBe(1);
    expect(unsupported(r.warnings)).toEqual([["invalidPartName", "[Content_Types].xml"]]);
  });

  it.each([["xl/embeddings/%5Frels/ghost.bin.rels"], ["xl/embeddings/_rels/ghost.bin.r%65ls"]])("an orphan relationships part spelled %s is classified too", async (name) => {
    const r = await readOf({ sheets: [CELL], parts: { [name]: rels([["rO", "oleObject", "/xl/embeddings/ole.bin"]]), "xl/embeddings/ole.bin": "o" } });
    expect(unsupported(r.warnings).map((w) => w[0])).toEqual(["oleObject", "unreferencedPart"]);
  });

  it("detectFormat without package relationships: duplicate Overrides, the last wins (as 2.4.0)", async () => {
    const bytes = await writeZip([
      { name: "[Content_Types].xml", data: `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>` },
      { name: "xl/workbook.xml", data: "<workbook/>" },
    ]);
    expect(await detectFormat(bytes)).toBe("xlsx");
  });
});

describe("content types", () => {
  it("equivalent Override part names: an active content type is never lost to a later passive one", async () => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rI", "image", "../media/a%20b.bin"]] },
      parts: { "xl/media/a b.bin": "x" },
      override: { "[Content_Types].xml": contentTypes({}, { "/xl/media/a%20b.bin": "application/vnd.ms-office.vbaProject", "/xl/media/a b.bin": "image/png" }) },
    });
    expect(unsupported(r.warnings)).toEqual([["image", "xl/media/a b.bin"], ["vbaProject", "xl/media/a b.bin"]]);
  });

  it.each([
    ["application/vnd.ms-office.oleObject", "oleObject"],
    ["application/vnd.ms-excel.template.macroEnabled.12", "embeddedPackage"],
    ["application/vnd.ms-excel.addin.macroEnabled.12", "embeddedPackage"],
    ["application/vnd.ms-word.template.macroEnabled.12", "embeddedPackage"],
    ["application/vnd.ms-powerpoint.template.macroEnabled.12", "embeddedPackage"],
    ["application/vnd.ms-powerpoint.slide.macroEnabled.12", "embeddedPackage"],
    ["application/vnd.ms-powerpoint.addin.macroEnabled.12", "embeddedPackage"],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.template", "embeddedPackage"],
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.template", "embeddedPackage"],
    ["application/vnd.openxmlformats-officedocument.presentationml.template", "embeddedPackage"],
    ["application/vnd.openxmlformats-officedocument.presentationml.slide", "embeddedPackage"],
  ])("%s behind an image relationship is %s", async (contentType, kind) => {
    const r = await readOf({
      sheets: [CELL],
      sheetRels: { 0: [["rI", "image", "../media/p.bin"]] },
      parts: { "xl/media/p.bin": "x" },
      override: { "[Content_Types].xml": contentTypes({}, { "/xl/media/p.bin": contentType }) },
    });
    expect(unsupported(r.warnings)).toEqual([["image", "xl/media/p.bin"], [kind, "xl/media/p.bin"]]);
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
    expect(scan.external.count).toBe(0); // JSE-85: hyperlinks (the corpus has external ones) are not external targets
    const { warnings } = await read(bytes);
    expect(warnings.filter((w) => w.partKind !== undefined && NEW_KINDS.has(w.partKind))).toEqual([]);
    // Only the passive kinds these files have (LibreOffice writes a drawing for its chart).
    expect(warnings.filter((w) => w.code === "UNSUPPORTED_PART" && w.partKind !== "drawing")).toEqual([]);
  });
});
