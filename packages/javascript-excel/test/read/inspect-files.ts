// Workbooks for the inspect() tests (JSE-71): a package with one part of every
// kind the reader reads or reports, and hostile variants of it. Everything is
// generated here; no third-party files.
import { crc32 } from "../../src/internal/zip/crc32";
import { writeZip, type ZipWriteEntry } from "../../src/internal/zip/write";
import { NS } from "./build";

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT = "application/vnd.openxmlformats-officedocument";
const MAIN: Readonly<Record<"xlsx" | "xlsm" | "xltx" | "xltm" | "xlsb", string>> = {
  xlsx: `${CT}.spreadsheetml.sheet.main+xml`,
  xlsm: "application/vnd.ms-excel.sheet.macroEnabled.main+xml",
  xltx: `${CT}.spreadsheetml.template.main+xml`,
  xltm: "application/vnd.ms-excel.template.macroEnabled.main+xml",
  xlsb: "application/vnd.ms-excel.sheet.binary.macroEnabled.main",
};

export type Parts = Map<string, string | Uint8Array>;

const rel = (id: string, type: string, target: string, external = false): string =>
  `<Relationship Id="${id}" Type="${type.startsWith("http") ? type : `${REL}/${type}`}" Target="${target}"${external ? ' TargetMode="External"' : ""}/>`;
const rels = (items: string[]): string => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG_REL}">${items.join("")}</Relationships>`;

export interface RichOptions {
  format?: keyof typeof MAIN;
  /** Extra workbook relationships, e.g. externalLink, connections. */
  externalLink?: boolean;
  connections?: boolean;
  /** A macro sheet in the sheet list. */
  macrosheet?: boolean;
  /** An OLE object and a query table on the first sheet. */
  oleObject?: boolean;
  queryTable?: boolean;
  /** Rows of numbers on the second sheet. */
  rows?: number;
}

/**
 * A workbook with a part of every kind the reader parses (content types,
 * relationships, workbook, styles, theme, shared strings, three document
 * property parts, two worksheets) and of several it only reports (drawing,
 * image, comments, VML, chart sheet, VBA, external link, connections, ...).
 */
export function richParts(o: RichOptions = {}): Parts {
  const format = o.format ?? "xlsx";
  const p: Parts = new Map();
  const overrides: string[] = [
    `<Override PartName="/xl/workbook.xml" ContentType="${MAIN[format]}"/>`,
    `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${CT}.spreadsheetml.worksheet+xml"/>`,
    `<Override PartName="/xl/worksheets/sheet2.xml" ContentType="${CT}.spreadsheetml.worksheet+xml"/>`,
    `<Override PartName="/xl/chartsheets/sheet1.xml" ContentType="${CT}.spreadsheetml.chartsheet+xml"/>`,
    `<Override PartName="/xl/styles.xml" ContentType="${CT}.spreadsheetml.styles+xml"/>`,
    `<Override PartName="/xl/sharedStrings.xml" ContentType="${CT}.spreadsheetml.sharedStrings+xml"/>`,
    `<Override PartName="/xl/theme/theme1.xml" ContentType="${CT}.theme+xml"/>`,
    `<Override PartName="/xl/drawings/drawing1.xml" ContentType="${CT}.drawing+xml"/>`,
    `<Override PartName="/xl/comments1.xml" ContentType="${CT}.spreadsheetml.comments+xml"/>`,
    `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>`,
    `<Override PartName="/docProps/app.xml" ContentType="${CT}.extended-properties+xml"/>`,
    `<Override PartName="/docProps/custom.xml" ContentType="${CT}.custom-properties+xml"/>`,
  ];
  const wbRels = [
    rel("rId1", "worksheet", "worksheets/sheet1.xml"),
    rel("rId2", "worksheet", "worksheets/sheet2.xml"),
    rel("rId3", "chartsheet", "chartsheets/sheet1.xml"),
    rel("rId4", "styles", "styles.xml"),
    rel("rId5", "sharedStrings", "sharedStrings.xml"),
    rel("rId6", "theme", "theme/theme1.xml"),
  ];
  const sheets = [
    `<sheet name="Data" sheetId="1" r:id="rId1"/>`,
    `<sheet name="Second" sheetId="2" state="hidden" r:id="rId2"/>`,
    `<sheet name="Chart1" sheetId="3" r:id="rId3"/>`,
  ];
  if (format === "xlsm" || format === "xltm") {
    wbRels.push(rel("rId7", "http://schemas.microsoft.com/office/2006/relationships/vbaProject", "vbaProject.bin"));
    p.set("xl/vbaProject.bin", new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 1, 2, 3, 4]));
  }
  if (o.externalLink) {
    wbRels.push(rel("rId8", "externalLink", "externalLinks/externalLink1.xml"));
    overrides.push(`<Override PartName="/xl/externalLinks/externalLink1.xml" ContentType="${CT}.spreadsheetml.externalLink+xml"/>`);
    p.set("xl/externalLinks/externalLink1.xml", `<?xml version="1.0"?><externalLink ${NS}><externalBook r:id="rId1"/></externalLink>`);
    p.set("xl/externalLinks/_rels/externalLink1.xml.rels", rels([rel("rId1", "externalLinkPath", "file:///C:/other.xlsx", true)]));
  }
  if (o.connections) {
    wbRels.push(rel("rId9", "connections", "connections.xml"));
    p.set("xl/connections.xml", `<?xml version="1.0"?><connections ${NS}><connection id="1" name="q"/></connections>`);
  }
  if (o.macrosheet) {
    // The relationship type read maps to 'macrosheet'. (Excel's own xlMacrosheet type is not mapped by read: a separate gap.)
    wbRels.push(rel("rId10", "macrosheet", "macrosheets/sheet1.xml"));
    sheets.push(`<sheet name="Macro1" sheetId="4" r:id="rId10"/>`);
    p.set("xl/macrosheets/sheet1.xml", `<?xml version="1.0"?><xm:macrosheet xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"><sheetData/></xm:macrosheet>`);
  }
  p.set(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
      `<Default Extension="vml" ContentType="${CT}.vmlDrawing"/><Default Extension="png" ContentType="image/png"/><Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/>` +
      `${overrides.join("")}</Types>`,
  );
  p.set(
    "_rels/.rels",
    rels([
      rel("rId1", "officeDocument", "xl/workbook.xml"),
      rel("rId2", "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", "docProps/core.xml"),
      rel("rId3", "extended-properties", "docProps/app.xml"),
      rel("rId4", "custom-properties", "docProps/custom.xml"),
    ]),
  );
  p.set(
    "docProps/core.xml",
    `<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Rich</dc:title><dc:creator>tests</dc:creator></cp:coreProperties>`,
  );
  p.set("docProps/app.xml", `<?xml version="1.0"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>tests</Application></Properties>`);
  p.set(
    "docProps/custom.xml",
    `<?xml version="1.0"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="Dept"><vt:lpwstr>QA</vt:lpwstr></property></Properties>`,
  );
  p.set(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook ${NS}><sheets>${sheets.join("")}</sheets><definedNames><definedName name="Total">Data!$A$1:$B$2</definedName><definedName name="_xlnm.Print_Area" localSheetId="0">Data!$A$1:$C$3</definedName></definedNames></workbook>`,
  );
  p.set("xl/_rels/workbook.xml.rels", rels(wbRels));
  p.set(
    "xl/styles.xml",
    `<?xml version="1.0"?><styleSheet ${NS}><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
      `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
      `<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" applyFont="1"/></cellXfs></styleSheet>`,
  );
  p.set("xl/sharedStrings.xml", `<?xml version="1.0"?><sst ${NS} count="3" uniqueCount="3"><si><t>Name</t></si><si><r><rPr><b/></rPr><t>Bold</t></r><r><t> plain</t></r></si><si><t>Third</t></si></sst>`);
  p.set(
    "xl/theme/theme1.xml",
    `<?xml version="1.0"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1></a:clrScheme></a:themeElements></a:theme>`,
  );
  const sheet1Rels = [
    rel("rId1", "drawing", "../drawings/drawing1.xml"),
    rel("rId2", "comments", "../comments1.xml"),
    rel("rId3", "vmlDrawing", "../drawings/vmlDrawing1.vml"),
    rel("rId4", "hyperlink", "https://example.com/", true),
  ];
  if (o.oleObject) {
    sheet1Rels.push(rel("rId5", "oleObject", "../embeddings/oleObject1.bin"));
    p.set("xl/embeddings/oleObject1.bin", new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 9, 9]));
  }
  if (o.queryTable) {
    sheet1Rels.push(rel("rId6", "queryTable", "../queryTables/queryTable1.xml"));
    p.set("xl/queryTables/queryTable1.xml", `<?xml version="1.0"?><queryTable ${NS} name="q" connectionId="1"/>`);
  }
  p.set(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet ${NS}><dimension ref="A1:C3"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="B2" sqref="B2"/></sheetView></sheetViews>` +
      `<cols><col min="1" max="2" width="20.7109375" customWidth="1"/></cols><sheetData>` +
      `<row r="1" ht="20" customHeight="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s" s="2"><v>1</v></c><c r="C1" t="inlineStr"><is><t>inline</t></is></c></row>` +
      `<row r="2"><c r="A2"><v>1</v></c><c r="B2" s="1"><v>45306</v></c><c r="C2"><f t="shared" ref="C2:C3" si="0">A2*2</f><v>2</v></c></row>` +
      `<row r="3"><c r="A3"><v>2</v></c><c r="B3" t="b"><v>1</v></c><c r="C3"><f t="shared" si="0"/><v>4</v></c></row>` +
      `</sheetData><mergeCells count="1"><mergeCell ref="A5:B5"/></mergeCells><hyperlinks><hyperlink ref="A1" r:id="rId4"/></hyperlinks>` +
      `<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/><headerFooter><oddHeader>&amp;CTitle</oddHeader></headerFooter><drawing r:id="rId1"/><legacyDrawing r:id="rId3"/></worksheet>`,
  );
  p.set("xl/worksheets/_rels/sheet1.xml.rels", rels(sheet1Rels));
  const rows: string[] = [];
  for (let r = 1; r <= (o.rows ?? 4); r++) rows.push(`<row r="${r}"><c r="A${r}"><v>${r}</v></c><c r="B${r}" t="s"><v>2</v></c></row>`);
  p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}><sheetData>${rows.join("")}</sheetData></worksheet>`);
  p.set("xl/chartsheets/sheet1.xml", `<?xml version="1.0"?><chartsheet ${NS}><sheetViews><sheetView workbookViewId="0"/></sheetViews></chartsheet>`);
  p.set(
    "xl/drawings/drawing1.xml",
    `<?xml version="1.0"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><xdr:oneCellAnchor><xdr:from><xdr:col>4</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="100" cy="100"/><xdr:pic/><xdr:clientData/></xdr:oneCellAnchor></xdr:wsDr>`,
  );
  p.set("xl/drawings/_rels/drawing1.xml.rels", rels([rel("rId1", "image", "../media/image1.png")]));
  p.set("xl/media/image1.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
  p.set("xl/comments1.xml", `<?xml version="1.0"?><comments ${NS}><authors><author>a</author></authors><commentList><comment ref="A1" authorId="0"><text><t>note</t></text></comment></commentList></comments>`);
  // Excel's legacy VML is not well-formed XML (an unclosed <br>): read never parses it, and inspect must not refuse it.
  p.set("xl/drawings/vmlDrawing1.vml", `<xml xmlns:v="urn:schemas-microsoft-com:vml"><v:shape id="_x0000_s1025"><v:textbox><div>note<br></div></v:textbox></v:shape></xml>`);
  return p;
}

/** The parts zipped (deflate unless said otherwise), with a fixed timestamp. */
export function zipParts(parts: Parts, compression: "deflate" | "store" = "deflate"): Promise<Uint8Array> {
  const entries: ZipWriteEntry[] = [...parts].map(([name, data]) => ({ name, data }));
  return writeZip(entries, { compression, modified: new Date(Date.UTC(2024, 0, 1)) });
}

export const DTD: string = '<!DOCTYPE r [<!ENTITY e "x">]>';

/** The XML text with a document type declaration after its XML declaration (or at the start). */
export function withDtd(xml: string, dtd: string = DTD): string {
  const decl = xml.startsWith("<?xml") ? xml.indexOf("?>") + 2 : 0;
  return xml.slice(0, decl) + dtd + xml.slice(decl);
}

/** Sets the encryption flag (bit 0) on every local and central header. */
export function markEncrypted(zip: Uint8Array): Uint8Array {
  const out = zip.slice();
  const view = new DataView(out.buffer);
  for (let i = 0; i + 4 <= out.length; i++) {
    const sig = view.getUint32(i, true);
    if (sig === 0x04034b50) view.setUint16(i + 6, view.getUint16(i + 6, true) | 1, true);
    else if (sig === 0x02014b50) view.setUint16(i + 8, view.getUint16(i + 8, true) | 1, true);
  }
  return out;
}

/** The names of every XML part of `richParts` (the parts DTD injection applies to). */
export function xmlPartNames(parts: Parts): string[] {
  return [...parts].filter(([, v]) => typeof v === "string").map(([k]) => k);
}

export interface Hostile {
  name: string;
  bytes: () => Promise<Uint8Array>;
  limits?: Record<string, number>;
}

/** A sheet body of `n` rows of `cols` number cells. */
export function numberRows(n: number, cols: number): string {
  const out: string[] = [];
  for (let r = 1; r <= n; r++) {
    let row = `<row r="${r}">`;
    for (let c = 0; c < cols; c++) row += `<c r="${String.fromCharCode(65 + c)}${r}"><v>${r * cols + c}</v></c>`;
    out.push(`${row}</row>`);
  }
  return `<sheetData>${out.join("")}</sheetData>`;
}

/**
 * Hostile and broken files: one DTD per XML part, zip bombs and ratio bombs,
 * every zip limit, encryption, CFB, ODS, xlsb, a zip that is not a workbook,
 * truncated and corrupted archives, and the files read reports part kinds for.
 */
export function hostileFiles(): Hostile[] {
  const files: Hostile[] = [];
  const base = richParts();
  for (const name of xmlPartNames(base)) {
    files.push({
      name: `DTD in ${name}`,
      bytes: () => {
        const p = richParts();
        p.set(name, withDtd(p.get(name) as string));
        return zipParts(p);
      },
    });
  }
  files.push({
    name: "DTD late in a large sheet (past any row limit)",
    bytes: () => {
      const p = richParts();
      const body = numberRows(3000, 3);
      // A DOCTYPE inside the sheet, after thousands of rows: XML_DTD_FORBIDDEN or XML_MALFORMED, never accepted.
      p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}>${body.replace("</sheetData>", "<!DOCTYPE x></sheetData>")}</worksheet>`);
      return zipParts(p);
    },
  });
  files.push({
    name: "DTD after the break in a malformed theme (read warns BROKEN_OPTIONAL_PART)",
    bytes: () => {
      const p = richParts();
      p.set("xl/theme/theme1.xml", `<?xml version="1.0"?><a:theme><a></b>${DTD}</a:theme>`);
      return zipParts(p);
    },
  });
  files.push({
    name: "DTD in an unreferenced XML part",
    bytes: () => {
      const p = richParts();
      p.set("customXml/item1.xml", withDtd(`<?xml version="1.0"?><root/>`));
      return zipParts(p);
    },
  });
  files.push({
    name: "DTD in a UTF-16 drawing",
    bytes: () => {
      const p = richParts();
      const xml = withDtd(p.get("xl/drawings/drawing1.xml") as string);
      const u16 = new Uint8Array(2 + xml.length * 2);
      u16[0] = 0xff;
      u16[1] = 0xfe;
      for (let i = 0; i < xml.length; i++) {
        u16[2 + 2 * i] = xml.charCodeAt(i) & 0xff;
        u16[3 + 2 * i] = xml.charCodeAt(i) >> 8;
      }
      p.set("xl/drawings/drawing1.xml", u16);
      return zipParts(p);
    },
  });
  files.push({
    name: "UTF-32LE drawing without a BOM, with a DOCTYPE",
    bytes: () => {
      const p = richParts();
      const xml = withDtd(p.get("xl/drawings/drawing1.xml") as string);
      const out = new Uint8Array(xml.length * 4);
      for (let i = 0; i < xml.length; i++) out[4 * i] = xml.charCodeAt(i);
      p.set("xl/drawings/drawing1.xml", out);
      return zipParts(p);
    },
  });
  files.push({
    name: "UTF-7 DOCTYPE in the comments part",
    bytes: () => {
      const p = richParts();
      p.set("xl/comments1.xml", '+ADw-?xml version=+ACI-1.0+ACI- encoding=+ACI-UTF-7+ACI-?+AD4-+ADw-+ACE-DOCTYPE r+AD4-+ADw-comments/+AD4-');
      return zipParts(p);
    },
  });
  files.push({
    name: "worksheet declaring encoding UTF-7 (read accepts)",
    bytes: () => {
      const p = richParts();
      p.set("xl/worksheets/sheet2.xml", (p.get("xl/worksheets/sheet2.xml") as string).replace('<?xml version="1.0"?>', '<?xml version="1.0" encoding="UTF-7"?>'));
      return zipParts(p);
    },
  });
  files.push({
    name: "DOCTYPE in a .png a drawing relationship points at",
    bytes: () => {
      const p = richParts();
      p.set("xl/drawings/d.png", withDtd('<?xml version="1.0"?><r/>'));
      p.set("xl/drawings/_rels/drawing1.xml.rels", (p.get("xl/drawings/_rels/drawing1.xml.rels") as string).replace("</Relationships>", `<Relationship Id="rId9" Type="${REL}/image" Target="d.png"/></Relationships>`));
      return zipParts(p);
    },
  });
  files.push({
    name: "DOCTYPE in VML held in a .bin part",
    bytes: () => {
      const p = richParts();
      p.set("xl/drawings/vmlDrawing2.bin", `<xml>${DTD}</xml>`);
      return zipParts(p);
    },
  });
  // The kinds the package scan reports (JSE-72): each in a file of its own, and all at once.
  for (const [name, edit] of JSE72_KINDS) {
    files.push({
      name: `kind: ${name}`,
      bytes: () => {
        const p = richParts();
        edit(p);
        return zipParts(p);
      },
    });
  }
  files.push({
    name: "kind: every package-scan kind at once",
    bytes: () => {
      const p = richParts({ format: "xlsm" });
      for (const [, edit] of JSE72_KINDS) edit(p);
      return zipParts(p);
    },
  });
  files.push({
    name: "equivalent part names (read refuses with ZIP_INVALID)",
    bytes: () => {
      const p = richParts();
      p.set("xl/media/image%31.png", new Uint8Array([1, 2, 3]));
      p.set("xl/media/image1.png", new Uint8Array([1, 2, 3]));
      return zipParts(p);
    },
  });
  files.push({
    name: "declaration with two encodings in the worksheet (read accepts)",
    bytes: () => {
      const p = richParts();
      p.set("xl/worksheets/sheet2.xml", (p.get("xl/worksheets/sheet2.xml") as string).replace('<?xml version="1.0"?>', '<?xml version="1.0" encoding="UTF-8" encoding="UTF-7"?>'));
      return zipParts(p);
    },
  });
  files.push({
    name: "declaration after a comment in a drawing",
    bytes: () => {
      const p = richParts();
      p.set("xl/drawings/drawing1.xml", `<!-- c --><?xml version="1.0" encoding="UTF-7"?><r/>`);
      return zipParts(p);
    },
  });
  files.push({
    name: "20,000 shared-formula masters of their own si",
    bytes: () => {
      const p = richParts();
      const rows = Array.from({ length: 20_000 }, (_, k) => `<row r="${k + 1}"><c r="A${k + 1}"><f t="shared" si="${k}" ref="A1">1</f></c></row>`).join("");
      p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}><sheetData>${rows}</sheetData></worksheet>`);
      return zipParts(p);
    },
    limits: { maxItems: 5_000 },
  });
  // Zip limits.
  files.push({ name: "maxInputBytes", bytes: () => zipParts(richParts()), limits: { maxInputBytes: 1000 } });
  files.push({ name: "maxEntries", bytes: () => zipParts(richParts()), limits: { maxEntries: 5 } });
  files.push({ name: "maxEntryBytes", bytes: () => zipParts(richParts({ rows: 2000 })), limits: { maxEntryBytes: 20_000 } });
  files.push({ name: "maxTotalBytes", bytes: () => zipParts(richParts({ rows: 2000 })), limits: { maxTotalBytes: 50_000 } });
  files.push({
    name: "ratio bomb in a sheet",
    bytes: () => {
      const p = richParts();
      p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}><sheetData>${"<row/>".repeat(400_000)}</sheetData></worksheet>`);
      return zipParts(p);
    },
    limits: { maxRatio: 100 },
  });
  files.push({
    name: "zip bomb in an unread part",
    bytes: () => {
      const p = richParts();
      p.set("xl/media/image2.png", new Uint8Array(3 * 1024 * 1024));
      return zipParts(p);
    },
    limits: { maxRatio: 100 },
  });
  files.push({
    name: "zip bomb in the shared strings",
    bytes: () => {
      const p = richParts();
      p.set("xl/sharedStrings.xml", `<?xml version="1.0"?><sst ${NS}>${"<si><t>a</t></si>".repeat(200_000)}</sst>`);
      return zipParts(p);
    },
    limits: { maxRatio: 50 },
  });
  // Reader limits.
  files.push({ name: "maxCells", bytes: () => zipParts(richParts({ rows: 50 })), limits: { maxCells: 20 } });
  files.push({ name: "maxColumns", bytes: () => zipParts(richParts()), limits: { maxColumns: 2 } });
  files.push({ name: "maxSharedStrings", bytes: () => zipParts(richParts()), limits: { maxSharedStrings: 2 } });
  files.push({ name: "maxCellTextLength", bytes: () => zipParts(richParts()), limits: { maxCellTextLength: 4 } });
  files.push({ name: "maxItems", bytes: () => zipParts(richParts()), limits: { maxItems: 3 } });
  files.push({ name: "maxSheets", bytes: () => zipParts(richParts()), limits: { maxSheets: 2 } });
  files.push({ name: "maxXmlDepth", bytes: () => zipParts(richParts()), limits: { maxXmlDepth: 3 } });
  files.push({ name: "maxXmlTokenLength", bytes: () => zipParts(richParts()), limits: { maxXmlTokenLength: 40 } });
  // Containers and formats.
  files.push({ name: "encrypted zip", bytes: async () => markEncrypted(await zipParts(richParts())) });
  files.push({ name: "CFB (legacy .xls or encrypted OOXML)", bytes: async () => new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...new Uint8Array(504)]) });
  files.push({ name: "not a zip", bytes: async () => new TextEncoder().encode("name,value\nA,1\n") });
  files.push({ name: "empty input", bytes: async () => new Uint8Array(0) });
  files.push({ name: "zip that is not a workbook", bytes: () => zipParts(new Map([["readme.txt", "hello"]])) });
  files.push({
    name: "ODS",
    bytes: () => zipParts(new Map<string, string>([["mimetype", "application/vnd.oasis.opendocument.spreadsheet"], ["content.xml", "<x/>"]]), "store"),
  });
  files.push({ name: "xlsb", bytes: () => zipParts(richParts({ format: "xlsb" })) });
  files.push({ name: "truncated zip", bytes: async () => (await zipParts(richParts())).subarray(0, 900) });
  files.push({ name: "zip without its last byte", bytes: async () => { const z = await zipParts(richParts()); return z.subarray(0, z.length - 1); } });
  files.push({
    name: "corrupted sheet data (CRC)",
    bytes: async () => {
      const z = (await zipParts(richParts(), "store")).slice();
      const at = findText(z, "<sheetData>");
      z[at + 3]! ^= 0x20;
      return z;
    },
  });
  files.push({
    name: "corrupted unread part (CRC)",
    bytes: async () => {
      const z = (await zipParts(richParts(), "store")).slice();
      const at = findText(z, "commentList");
      z[at]! ^= 0x20;
      return z;
    },
  });
  files.push({
    name: "malformed worksheet",
    bytes: () => {
      const p = richParts();
      p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}><sheetData><row r="1"><c r="A1"><v>1</v></row></sheetData></worksheet>`);
      return zipParts(p);
    },
  });
  files.push({
    name: "malformed styles",
    bytes: () => {
      const p = richParts();
      p.set("xl/styles.xml", `<?xml version="1.0"?><styleSheet ${NS}><fonts><font></fonts></styleSheet>`);
      return zipParts(p);
    },
  });
  files.push({
    name: "unknown entity in shared strings",
    bytes: () => {
      const p = richParts();
      p.set("xl/sharedStrings.xml", `<?xml version="1.0"?><sst ${NS}><si><t>&e;</t></si></sst>`);
      return zipParts(p);
    },
  });
  files.push({
    name: "malformed (optional) theme and core properties",
    bytes: () => {
      const p = richParts();
      p.set("xl/theme/theme1.xml", "<a:theme><broken></a:theme>");
      p.set("docProps/core.xml", "<cp:coreProperties>");
      return zipParts(p);
    },
  });
  files.push({
    name: "duplicate part names differing in case",
    bytes: () => {
      const p = richParts();
      p.set("XL/STYLES.XML", p.get("xl/styles.xml")!);
      return zipParts(p);
    },
  });
  // Part kinds read reports.
  files.push({ name: "xlsm (VBA)", bytes: () => zipParts(richParts({ format: "xlsm" })) });
  files.push({ name: "xltm (VBA)", bytes: () => zipParts(richParts({ format: "xltm" })) });
  files.push({ name: "xltx", bytes: () => zipParts(richParts({ format: "xltx" })) });
  files.push({ name: "macro sheet", bytes: () => zipParts(richParts({ macrosheet: true })) });
  files.push({ name: "external link", bytes: () => zipParts(richParts({ externalLink: true })) });
  files.push({ name: "connections", bytes: () => zipParts(richParts({ connections: true })) });
  files.push({ name: "OLE object", bytes: () => zipParts(richParts({ oleObject: true })) });
  files.push({ name: "query table", bytes: () => zipParts(richParts({ queryTable: true })) });
  files.push({
    name: "everything at once",
    bytes: () => zipParts(richParts({ format: "xlsm", macrosheet: true, externalLink: true, connections: true, oleObject: true, queryTable: true })),
  });
  return files;
}

function findText(bytes: Uint8Array, text: string): number {
  const t = new TextEncoder().encode(text);
  outer: for (let i = 0; i + t.length <= bytes.length; i++) {
    for (let j = 0; j < t.length; j++) if (bytes[i + j] !== t[j]) continue outer;
    return i;
  }
  throw new Error(`${text} not found`);
}

/**
 * A zip written by hand: every part stored, except those given in `deflated`
 * as raw DEFLATE data of their own making (so a test controls how the
 * inflater splits them into chunks).
 */
export function rawZip(parts: Parts, deflated: Record<string, Uint8Array> = {}): Uint8Array {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, value] of parts) {
    const data = typeof value === "string" ? enc.encode(value) : value;
    const body = deflated[name] ?? data;
    const method = deflated[name] ? 8 : 0;
    const nameBytes = enc.encode(name);
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint16(12, 0x21, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint16(14, 0x21, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    chunks.push(local, body);
    central.push(cd);
    offset += local.length + body.length;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, parts.size, true);
  ev.setUint16(10, parts.size, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const all = [...chunks, ...central, eocd];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of all) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/**
 * Raw DEFLATE of `data` as stored blocks: the first `first` bytes, then
 * `empty` empty blocks, then the rest. An inflater hands the first bytes over
 * as a chunk of their own.
 */
export function storedBlocks(data: Uint8Array, first: number, empty: number): Uint8Array {
  const block = (bytes: Uint8Array, final: boolean): Uint8Array => {
    const b = new Uint8Array(5 + bytes.length);
    b[0] = final ? 1 : 0;
    new DataView(b.buffer).setUint16(1, bytes.length, true);
    new DataView(b.buffer).setUint16(3, ~bytes.length & 0xffff, true);
    b.set(bytes, 5);
    return b;
  };
  const blocks: Uint8Array[] = [block(data.subarray(0, first), false)];
  for (let i = 0; i < empty; i++) blocks.push(block(new Uint8Array(0), false));
  for (let at = first; at < data.length; at += 65_535) blocks.push(block(data.subarray(at, Math.min(data.length, at + 65_535)), at + 65_535 >= data.length));
  if (first >= data.length) blocks.push(block(new Uint8Array(0), true));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of blocks) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}

const appendRel = (p: Parts, relsPart: string, rel: string): void => {
  const current = p.get(relsPart);
  p.set(relsPart, typeof current === "string" ? current.replace("</Relationships>", `${rel}</Relationships>`) : rels([rel]));
};
const override = (p: Parts, part: string, type: string): void => {
  p.set("[Content_Types].xml", (p.get("[Content_Types].xml") as string).replace("</Types>", `<Override PartName="/${part}" ContentType="${type}"/></Types>`));
};

/** Edits of `richParts` that add one kind the package scan (JSE-72) reports. */
export const JSE72_KINDS: ReadonlyArray<[string, (p: Parts) => void]> = [
  ["activeX (control relationship, ActiveX binary)", (p) => {
    appendRel(p, "xl/worksheets/_rels/sheet1.xml.rels", rel("rIdAx", "control", "../activeX/activeX1.xml"));
    p.set("xl/activeX/activeX1.xml", `<?xml version="1.0"?><ax:ocx xmlns:ax="http://schemas.microsoft.com/office/2006/activeX" ax:classid="{8BD21D40-EC42-11CE-9E0D-00AA006002F3}"/>`);
    override(p, "xl/activeX/activeX1.xml", "application/vnd.ms-office.activeX+xml");
    appendRel(p, "xl/activeX/_rels/activeX1.xml.rels", rel("rId1", "http://schemas.microsoft.com/office/2006/relationships/activeXControlBinary", "activeX1.bin"));
    p.set("xl/activeX/activeX1.bin", new Uint8Array([1, 2, 3, 4]));
  }],
  ["embeddedPackage (package relationship to a .docx)", (p) => {
    appendRel(p, "xl/worksheets/_rels/sheet1.xml.rels", rel("rIdPk", "package", "../embeddings/Document1.docx"));
    p.set("xl/embeddings/Document1.docx", new Uint8Array([0x50, 0x4b, 0x05, 0x06, ...new Uint8Array(18)]));
  }],
  ["customUI (ribbon extensibility)", (p) => {
    appendRel(p, "_rels/.rels", rel("rIdUi", "http://schemas.microsoft.com/office/2007/relationships/ui/extensibility", "customUI/customUI14.xml"));
    p.set("customUI/customUI14.xml", `<?xml version="1.0"?><customUI xmlns="http://schemas.microsoft.com/office/2009/07/customui"><ribbon/></customUI>`);
  }],
  ["webExtension (task pane add-in)", (p) => {
    appendRel(p, "_rels/.rels", rel("rIdWe", "http://schemas.microsoft.com/office/2011/relationships/webextensiontaskpanes", "xl/webextensions/taskpanes.xml"));
    p.set("xl/webextensions/taskpanes.xml", `<?xml version="1.0"?><wetp:taskpanes xmlns:wetp="http://schemas.microsoft.com/office/webextensions/taskpanes/2010/11"/>`);
  }],
  ["unreferencedPart (an orphan part)", (p) => {
    p.set("xl/orphan/payload.bin", new Uint8Array([9, 9, 9]));
  }],
  ["invalidPartName (a name OPC forbids)", (p) => {
    p.set("xl/media/x.", new Uint8Array([7]));
  }],
  ["macrosheet (Excel's xlMacrosheet relationship)", (p) => {
    appendRel(p, "xl/_rels/workbook.xml.rels", rel("rIdM", "http://schemas.microsoft.com/office/2006/relationships/xlMacrosheet", "macrosheets/sheet7.xml"));
    p.set("xl/workbook.xml", (p.get("xl/workbook.xml") as string).replace("</sheets>", '<sheet name="M7" sheetId="77" r:id="rIdM"/></sheets>'));
    p.set("xl/macrosheets/sheet7.xml", `<?xml version="1.0"?><xm:macrosheet xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"><sheetData/></xm:macrosheet>`);
  }],
  ["externalTarget (JSE-85: a linked picture under a drawing)", (p) => {
    appendRel(p, "xl/drawings/_rels/drawing1.xml.rels", rel("rIdLk", "image", "https://tracker.example/pixel.png", true));
  }],
  ["vbaProject family (a VBA signature)", (p) => {
    appendRel(p, "xl/_rels/workbook.xml.rels", rel("rIdV", "http://schemas.microsoft.com/office/2006/relationships/vbaProject", "vbaProject.bin"));
    p.set("xl/vbaProject.bin", new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    appendRel(p, "xl/_rels/vbaProject.bin.rels", rel("rId1", "http://schemas.microsoft.com/office/2006/relationships/vbaProjectSignature", "vbaProjectSignature.bin"));
    p.set("xl/vbaProjectSignature.bin", new Uint8Array([1]));
  }],
];
