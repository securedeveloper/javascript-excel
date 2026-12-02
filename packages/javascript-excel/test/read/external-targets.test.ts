/// <reference types="node" />
// JSE-85: a relationship with TargetMode="External" whose type is not a kind
// already reported (externalLink, oleObject, ...) and is not a hyperlink is
// reported as UNSUPPORTED_PART 'externalTarget', wherever its relationships
// part sits, by read and by inspect alike. No target is ever fetched.
import { afterEach, describe, expect, it, vi } from "vitest";
import { toUint8Array } from "../../src/index";
import { ReadContext } from "../../src/internal/read/context";
import { DEFAULT_LIMITS } from "../../src/internal/read/limits";
import { Package } from "../../src/internal/read/opc";
import { scanPackageParts } from "../../src/internal/read/scan";
import { openZip } from "../../src/internal/zip/read";
import { importDataset } from "../../src/import";
import { inspect, read, type ReadOptions } from "../../src/read";
import type { ExcelWarning } from "../../src/warnings";
import { build, type BuildOptions } from "./build";

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const IMAGE = `${REL}/image`;
const HYPERLINK = `${REL}/hyperlink`;
const CELL = '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>';
const DRAWING_RELS = "xl/drawings/_rels/drawing1.xml.rels";

type Rel = [id: string, type: string, target: string, mode?: string];

/** A relationships part; `type` is a full URI or a suffix of the officeDocument namespace; `mode` is the TargetMode attribute as written. */
function rels(list: Rel[]): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  const body = list
    .map(([id, type, target, mode]) => `<Relationship Id="${id}" Type="${esc(type.includes("://") ? type : `${REL}/${type}`)}" Target="${esc(target)}"${mode === undefined ? "" : ` TargetMode="${mode}"`}/>`)
    .join("");
  return `<?xml version="1.0"?><Relationships xmlns="${PKG_REL}">${body}</Relationships>`;
}

/** A sheet with a drawing whose relationships are `drawingRels`. */
function withDrawing(drawingRels: Rel[], more: Partial<BuildOptions> = {}): BuildOptions {
  return {
    sheets: [CELL],
    sheetRels: { 0: [["rD", "drawing", "../drawings/drawing1.xml"]] },
    ...more,
    parts: { "xl/drawings/drawing1.xml": "<xdr:wsDr/>", [DRAWING_RELS]: rels(drawingRels), ...more.parts },
  };
}

const unsupported = (w: ExcelWarning[]) => w.filter((x) => x.code === "UNSUPPORTED_PART");
const kinds = (w: ExcelWarning[]) => unsupported(w).map((x) => [x.partKind, x.part]);
const externalOf = (w: ExcelWarning[]) => w.find((x) => x.partKind === "externalTarget");

/** read and inspect of the same file: inspect's warnings are read's UNSUPPORTED_PART warnings, the same. */
async function both(o: BuildOptions, ro?: ReadOptions): Promise<ExcelWarning[]> {
  const bytes = await build(o);
  const r = await read(bytes, ro);
  const i = await inspect(bytes, ro === undefined ? undefined : { limits: ro.limits });
  expect(i.warnings).toEqual(unsupported(r.warnings));
  expect(i.partKinds).toEqual([...new Set(unsupported(r.warnings).map((w) => w.partKind))]);
  expect(r.workbook.sheets[0]!.rows[0]![0]!.value).toBe(1);
  return r.warnings;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("linked pictures under a drawing (partKind 'externalTarget')", () => {
  it.each([
    ["http", "http://tracker.example/pixel.png"],
    ["https", "https://tracker.example/pixel.png?u=1&amp;v=2"],
    ["UNC", "\\\\attacker-host\\share\\pixel.png"],
    ["file:", "file:///C:/Users/Public/pixel.png"],
    ["file: UNC", "file://attacker-host/share/pixel.png"],
  ])("%s target", async (_, target) => {
    const w = await both(withDrawing([["rI", "image", target, "External"]]));
    expect(kinds(w)).toEqual([["drawing", "xl/drawings/drawing1.xml"], ["externalTarget", DRAWING_RELS]]);
    const ext = externalOf(w)!;
    expect(ext).toEqual({
      code: "UNSUPPORTED_PART",
      message: `The package has 1 relationship to a target outside the file (in "${DRAWING_RELS}"); it is not read or fetched, but Excel may fetch it when the file is opened.`,
      part: DRAWING_RELS,
      partKind: "externalTarget",
      parts: [DRAWING_RELS],
      relationshipTypes: [IMAGE],
    });
    // Nothing of the target is echoed.
    expect(JSON.stringify(ext)).not.toContain("pixel");
  });

  it("a linked and embedded picture (r:link next to r:embed): the external one is reported", async () => {
    const w = await both(
      withDrawing(
        [
          ["rE", "image", "../media/image1.png"],
          ["rL", "image", "http://tracker.example/p.png", "External"],
        ],
        { parts: { "xl/media/image1.png": "png" } },
      ),
    );
    expect(kinds(w)).toEqual([["drawing", "xl/drawings/drawing1.xml"], ["externalTarget", DRAWING_RELS]]);
  });

  it("never fetches or resolves a target", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
    await both(withDrawing([["rI", "image", "https://tracker.example/pixel.png", "External"]]));
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("external targets elsewhere in the package", () => {
  it("on a chart's relationships (drawing -> chart -> image)", async () => {
    const chartRels = "xl/charts/_rels/chart1.xml.rels";
    const w = await both(
      withDrawing([["rC", "chart", "../charts/chart1.xml"]], {
        parts: { "xl/charts/chart1.xml": "<c:chartSpace/>", [chartRels]: rels([["rI", "image", "https://tracker.example/c.png", "External"]]) },
      }),
    );
    expect(kinds(w)).toEqual([["drawing", "xl/drawings/drawing1.xml"], ["externalTarget", chartRels]]);
  });

  it("on a sheet, with a type the library does not know", async () => {
    const type = "http://example.com/relationships/beacon";
    const w = await both({ sheets: [CELL], override: { "xl/worksheets/_rels/sheet1.xml.rels": rels([["rB", type, "https://tracker.example/b", "External"]]) } });
    expect(kinds(w)).toEqual([["externalTarget", "xl/worksheets/_rels/sheet1.xml.rels"]]);
    expect(externalOf(w)!.relationshipTypes).toEqual([type]);
  });

  it("on the package root", async () => {
    const root = rels([
      ["rId1", "officeDocument", "xl/workbook.xml"],
      ["rT", "http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail", "\\\\host\\share\\t.jpeg", "External"],
    ]);
    const w = await both({ sheets: [CELL], override: { "_rels/.rels": root } });
    expect(kinds(w)).toEqual([["externalTarget", "_rels/.rels"]]);
  });

  it("on the workbook, and on a sheet left out by `sheets`", async () => {
    const o: BuildOptions = {
      sheets: [CELL, CELL],
      override: {
        "xl/worksheets/_rels/sheet2.xml.rels": rels([["rX", "attachedTemplate", "https://tracker.example/t.dotx", "External"]]),
      },
    };
    const w = await both(o, { sheets: [0] });
    expect(kinds(w)).toEqual([["externalTarget", "xl/worksheets/_rels/sheet2.xml.rels"]]);
  });

  it("in a relationships part whose owner nothing reaches", async () => {
    const w = await both({ sheets: [CELL], parts: { "xl/orphan/_rels/x.xml.rels": rels([["rI", "image", "https://tracker.example/o.png", "External"]]) } });
    expect(kinds(w)).toEqual([
      ["externalTarget", "xl/orphan/_rels/x.xml.rels"],
      ["unreferencedPart", "xl/orphan/_rels/x.xml.rels"],
    ]);
  });

  it("a relationship without an Id is reported too (and as invalidPartName, as before)", async () => {
    const part = `<Relationships xmlns="${PKG_REL}"><Relationship Type="${IMAGE}" Target="https://tracker.example/n.png" TargetMode="External"/></Relationships>`;
    const w = await both(withDrawing([], { parts: { [DRAWING_RELS]: part } }));
    expect(kinds(w)).toEqual([["drawing", "xl/drawings/drawing1.xml"], ["externalTarget", DRAWING_RELS], ["invalidPartName", DRAWING_RELS]]);
  });

  it("importDataset passes the warning on", async () => {
    const bytes = await build(withDrawing([["rI", "image", "https://tracker.example/p.png", "External"]]));
    const seen: string[] = [];
    await importDataset(bytes, { onWarning: (w) => seen.push(`${w.code} ${w.partKind}`) });
    expect(seen).toContain("UNSUPPORTED_PART externalTarget");
  });
});

describe("TargetMode", () => {
  // The parser compares TargetMode case-insensitively and does not trim it.
  it.each([["External"], ["external"], ["EXTERNAL"], ["eXtErNaL"]])("%s is external: reported", async (mode) => {
    const w = await both(withDrawing([["rI", "image", "https://tracker.example/p.png", mode]]));
    expect(externalOf(w)?.parts).toEqual([DRAWING_RELS]);
  });

  it.each([["Internal"], ["internal"], ["INTERNAL"]])("%s with a part name as target: not reported", async (mode) => {
    const w = await both(withDrawing([["rI", "image", "../media/image1.png", mode]], { parts: { "xl/media/image1.png": "png" } }));
    expect(externalOf(w)).toBeUndefined();
  });

  // Fail closed (JSE-85 F1a): a TargetMode that is neither Internal nor External is reported, whatever the target.
  it.each([[" External"], ["External "], ["\tExternal"], ["1"], ["Internal, External"], [""], ["Externa"]])("%j is neither: reported, although the model reads the target as a part name", async (mode) => {
    const bytes = await build(withDrawing([["rI", "image", "../media/image1.png", mode]], { parts: { "xl/media/image1.png": "png" } }));
    const ctx = new ReadContext(openZip(bytes), DEFAULT_LIMITS, undefined, undefined, undefined);
    const pkg = new Package(ctx);
    const [rel] = await pkg.rels("xl/drawings/drawing1.xml");
    expect(rel!.external).toBe(false);
    expect(rel!.target).toBe("xl/media/image1.png");
    const w = await both(withDrawing([["rI", "image", "../media/image1.png", mode]], { parts: { "xl/media/image1.png": "png" } }));
    expect(externalOf(w)?.parts).toEqual([DRAWING_RELS]);
  });

  const raw = (attrs: string) => `<?xml version="1.0"?><Relationships xmlns="${PKG_REL}" xmlns:p="${PKG_REL}"><Relationship Id="rI" Type="${IMAGE}" ${attrs}/></Relationships>`;
  const drawingWith = (attrs: string) => withDrawing([], { parts: { [DRAWING_RELS]: raw(attrs), "xl/media/image1.png": "png" } });

  // F1c: the XML reader keeps every attribute; the parser uses the first unprefixed TargetMode and Target.
  it.each([
    ["a prefixed p:TargetMode", 'Target="../media/image1.png" p:TargetMode="External"'],
    ["a prefixed TargetMode next to TargetMode=Internal", 'Target="../media/image1.png" TargetMode="Internal" p:TargetMode="External"'],
    ["a second TargetMode (the parser keeps the first)", 'Target="../media/image1.png" TargetMode="Internal" TargetMode="External"'],
    ["a TargetMode in another letter case", 'Target="../media/image1.png" targetMode="External"'],
    ["a second Target that points outside", 'Target="../media/image1.png" Target="https://tracker.example/p.png"'],
    ["a prefixed Target that points outside", 'Target="../media/image1.png" p:Target="\\\\host\\s\\p.png"'],
  ])("%s: reported", async (_, attrs) => {
    const w = await both(drawingWith(attrs));
    expect(externalOf(w)?.parts).toEqual([DRAWING_RELS]);
  });

  it("an xmlns declaration named TargetMode is not an attribute: not reported", async () => {
    const w = await both(drawingWith('Target="../media/image1.png" xmlns:TargetMode="urn:x"'));
    expect(externalOf(w)).toBeUndefined();
  });
});

describe("internal targets that point outside (JSE-85 F1b)", () => {
  it.each([
    ["http:", "http://tracker.example/p.png"],
    ["https:", "https://tracker.example/p.png"],
    ["file:", "file:///C:/p.png"],
    ["ftp:", "ftp://host/p.png"],
    ["any RFC 3986 scheme", "x-y.z+1:anything"],
    ["a drive letter", "C:/Users/p.png"],
    ["a scheme after leading spaces", "  https://tracker.example/p.png"],
    ["a network-path reference", "//host/share/p.png"],
    ["a UNC path", "\\\\host\\share\\p.png"],
    ["a backslash anywhere", "../media\\image1.png"],
  ])("%s, without TargetMode: reported", async (_, target) => {
    const w = await both(withDrawing([["rI", "image", target]]));
    expect(externalOf(w)?.parts).toEqual([DRAWING_RELS]);
  });

  it("with TargetMode=Internal: reported", async () => {
    const w = await both(withDrawing([["rI", "image", "https://tracker.example/p.png", "Internal"]]));
    expect(externalOf(w)?.parts).toEqual([DRAWING_RELS]);
  });

  it.each([
    ["relative", "../media/image1.png"],
    ["absolute", "/xl/media/image1.png"],
    ["percent-encoded", "../media/image%31.png"],
    ["a colon after the first segment", "../media/a:b.png"],
    ["a colon after a ./ segment", "./a:b.png"],
  ])("%s part names are not reported", async (_, target) => {
    const w = await both(withDrawing([["rI", "image", target]], { parts: { "xl/media/image1.png": "png", "xl/media/a:b.png": "png", "xl/drawings/a:b.png": "png" } }));
    expect(externalOf(w)).toBeUndefined();
  });

  it("a hyperlink with a URL target and no TargetMode, or an odd one, is exempt as before", async () => {
    const w = await both({
      sheets: [CELL],
      override: {
        "xl/worksheets/_rels/sheet1.xml.rels": rels([
          ["rH", "hyperlink", "https://example.com/"],
          ["rJ", "hyperlink", "\\\\host\\s", " External"],
        ]),
      },
    });
    expect(externalOf(w)).toBeUndefined();
  });
});

describe("hyperlinks are never reported", () => {
  it("on a sheet and on a drawing (transitional and strict types, any case)", async () => {
    const w = await both(
      withDrawing(
        [
          ["rH", "hyperlink", "https://example.com/", "External"],
          ["rS", "http://purl.oclc.org/ooxml/officeDocument/relationships/hyperlink", "https://example.com/s", "External"],
        ],
        {
          sheetRels: {
            0: [
              ["rD", "drawing", "../drawings/drawing1.xml"],
              ["rH", "hyperlink", "\\\\host\\share\\doc.xlsx", true],
              ["rU", "HYPERLINK", "https://example.com/u", true],
            ],
          },
        },
      ),
    );
    expect(kinds(w)).toEqual([["drawing", "xl/drawings/drawing1.xml"]]);
  });

  it("a type that only ends in /hyperlink is not a hyperlink", async () => {
    const w = await both(withDrawing([["rH", "http://example.com/x/hyperlink", "https://tracker.example/h", "External"]]));
    expect(externalOf(w)!.relationshipTypes).toEqual(["http://example.com/x/hyperlink"]);
  });
});

describe("external relationships of kinds already reported get 'externalTarget' too (fail closed)", () => {
  it("a linked OLE object: 'oleObject' and 'externalTarget'", async () => {
    const w = await both({ sheets: [CELL], sheetRels: { 0: [["rO", "oleObject", "\\\\host\\s\\x", true]] } });
    expect(kinds(w)).toEqual([["oleObject", "xl/worksheets/sheet1.xml"], ["externalTarget", "xl/worksheets/_rels/sheet1.xml.rels"]]);
    expect(externalOf(w)!.relationshipTypes).toEqual([`${REL}/oleObject`]);
  });

  it("an external OLE object on a chart (linked chart data)", async () => {
    const w = await both(
      withDrawing([["rC", "chart", "../charts/chart1.xml"]], {
        parts: { "xl/charts/chart1.xml": "<c:chartSpace/>", "xl/charts/_rels/chart1.xml.rels": rels([["rO", "oleObject", "file:///C:/book.xlsx", "External"]]) },
      }),
    );
    expect(kinds(w)).toEqual([["drawing", "xl/drawings/drawing1.xml"], ["oleObject", "xl/charts/chart1.xml"], ["externalTarget", "xl/charts/_rels/chart1.xml.rels"]]);
  });

  it.each([["connections"], ["queryTable"], ["control"], ["package"], ["image"]])("an external %s relationship on a sheet", async (type) => {
    const w = await both({ sheets: [CELL], sheetRels: { 0: [["rX", type, "https://tracker.example/x", true]] } });
    expect(externalOf(w)?.parts).toEqual(["xl/worksheets/_rels/sheet1.xml.rels"]);
  });

  it.each([
    ["externalLinkPath", "externalLinkPath"],
    ["xlPathMissing", "http://schemas.microsoft.com/office/2006/relationships/xlExternalLinkPath/xlPathMissing"],
    ["xlStartup", "http://schemas.microsoft.com/office/2006/relationships/xlExternalLinkPath/xlStartup"],
  ])("an external link's own path (%s): 'externalLink' and 'externalTarget'", async (_, type) => {
    const w = await both({
      sheets: [CELL],
      workbookRels: [["rL", "externalLink", "externalLinks/externalLink1.xml"]],
      parts: { "xl/externalLinks/externalLink1.xml": "<externalLink/>", "xl/externalLinks/_rels/externalLink1.xml.rels": rels([["rId1", type, "\\\\host\\share\\other.xlsx", "External"]]) },
    });
    expect(kinds(w)).toEqual([["externalLink", "xl/externalLinks/externalLink1.xml"], ["externalTarget", "xl/externalLinks/_rels/externalLink1.xml.rels"]]);
  });

  it("workbooks this library writes, hyperlinks included, have none", async () => {
    const bytes = await toUint8Array({
      sheets: [{ name: "S", rows: [[{ value: "link", hyperlink: { target: "https://example.com/" } }, { value: "unc", hyperlink: { target: "mailto:a@example.com" } }]] }],
    });
    const w = (await read(bytes)).warnings;
    expect(w).toEqual([]);
    expect((await inspect(bytes)).warnings).toEqual([]);
    // The conformance corpus is checked in package-scan.test.ts ("clean workbooks stay without these warnings").
  });
});

describe("bounded: one warning, collapsed", () => {
  it("many external relationships in one part: one warning, one part, one type", async () => {
    const list: Rel[] = [];
    for (let i = 0; i < 100_000; i++) list.push([`r${i}`, "image", `https://tracker.example/${i}.png`, "External"]);
    const w = await both(withDrawing(list));
    expect(unsupported(w)).toHaveLength(2);
    const ext = externalOf(w)!;
    expect(ext.parts).toEqual([DRAWING_RELS]);
    expect(ext.relationshipTypes).toEqual([IMAGE]);
    expect(ext.message).toBe(`The package has 100000 relationships to targets outside the file (in 1 relationships part; first in "${DRAWING_RELS}"); they are not read or fetched, but Excel may fetch them when the file is opened.`);
  }, 60_000);

  it("many parts: every relationships part once, in walk order", async () => {
    const sheetRels: Rel[] = [];
    const parts: Record<string, string> = {};
    for (let i = 1; i <= 300; i++) {
      sheetRels.push([`rD${i}`, "drawing", `../drawings/drawing${i}.xml`]);
      parts[`xl/drawings/drawing${i}.xml`] = "<x/>";
      parts[`xl/drawings/_rels/drawing${i}.xml.rels`] = rels([
        ["rA", "image", "https://tracker.example/a.png", "External"],
        ["rB", "image", "https://tracker.example/b.png", "External"],
      ]);
    }
    const w = await both({ sheets: [CELL], parts, override: { "xl/worksheets/_rels/sheet1.xml.rels": rels(sheetRels) } });
    const ext = externalOf(w)!;
    expect(ext.parts).toEqual(Array.from({ length: 300 }, (_, i) => `xl/drawings/_rels/drawing${i + 1}.xml.rels`));
    expect(ext.part).toBe("xl/drawings/_rels/drawing1.xml.rels");
    expect(ext.message).toContain("600 relationships");
    expect(ext.message).toContain("in 300 relationships parts");
  });

  it("relationship types: at most 16 distinct (compared without regard to case), each excerpted", async () => {
    const list: Rel[] = [];
    for (let i = 0; i < 1_000; i++) list.push([`r${i}`, `http://example.com/t${i}`, "https://tracker.example/x", "External"]);
    list.splice(1, 0, ["rU", "HTTP://EXAMPLE.COM/T0", "https://tracker.example/x", "External"]);
    const w = await both(withDrawing(list));
    const types = externalOf(w)!.relationshipTypes!;
    expect(types).toHaveLength(16);
    expect(types.slice(0, 2)).toEqual(["http://example.com/t0", "http://example.com/t1"]);

    const long = `http://example.com/${"x".repeat(200_000)}`;
    const w2 = await both(withDrawing([["rL", long, "https://tracker.example/x", "External"]]));
    const [only] = externalOf(w2)!.relationshipTypes!;
    expect(only!.length).toBeLessThan(100);
    expect(only).toBe(`${long.slice(0, 64)}… (${long.length} characters)`);
    expect(externalOf(w2)!.message.length).toBeLessThan(400);
  });

  it("maxWarnings: kept like every UNSUPPORTED_PART (a data-loss code: the first 100 of it are kept past the cap)", async () => {
    const bytes = await build(withDrawing([["rI", "image", "https://tracker.example/p.png", "External"]]));
    const r = await read(bytes, { limits: { maxWarnings: 1 } });
    expect(r.warnings.map((x) => x.partKind)).toEqual(["drawing", "externalTarget"]);
    expect((await inspect(bytes, { limits: { maxWarnings: 1 } })).partKinds).toEqual(["drawing", "externalTarget"]);
  });

  it("the scan consults the signal while classifying external relationships (every 4,096)", async () => {
    const checksFor = async (n: number): Promise<number> => {
      const list: Rel[] = [];
      for (let i = 0; i < n; i++) list.push([`r${i}`, "image", "https://tracker.example/p.png", "External"]);
      const bytes = await build(withDrawing(list));
      let checks = 0;
      const signal = {
        get aborted() {
          checks++;
          return false;
        },
        reason: undefined,
      };
      const ctx = new ReadContext(openZip(bytes), DEFAULT_LIMITS, signal, undefined, undefined);
      const pkg = new Package(ctx);
      await pkg.loadContentTypes();
      checks = 0;
      await scanPackageParts(pkg);
      return checks;
    };
    expect((await checksFor(20_000)) - (await checksFor(1))).toBeGreaterThanOrEqual(4);
  });

  it("scanPackageParts lists them apart from `found`", async () => {
    const bytes = await build(withDrawing([["rI", "image", "https://tracker.example/p.png", "External"], ["rJ", "image", "https://tracker.example/q.png", "External"]]));
    const ctx = new ReadContext(openZip(bytes), DEFAULT_LIMITS, undefined, undefined, undefined);
    const pkg = new Package(ctx);
    await pkg.loadContentTypes();
    const scan = await scanPackageParts(pkg);
    expect(scan.external).toEqual({ count: 2, parts: [DRAWING_RELS], types: [IMAGE] });
  });
});
