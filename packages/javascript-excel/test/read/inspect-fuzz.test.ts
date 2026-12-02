// JSE-71: a seeded fuzz of the inspect guarantee. Valid workbooks are mutated
// (their parts' text, their part list and relationships, the zipped bytes)
// and read and inspected under default or random tight limits; for every case
// read refuses => inspect refuses the same way, and read reports a part kind
// => inspect reports it (inspect-check.ts). Deterministic: the same seed gives
// the same files.
import { describe, expect, it } from "vitest";
import { toUint8Array } from "../../src/index";
import { openZip } from "../../src/internal/zip/read";
import { inspect, read, type ReadLimits } from "../../src/read";
import { ALL } from "../conformance/corpus";
import { checkPair, describeError, LESS, outcome } from "./inspect-check";
import { DTD, richParts, zipParts, type Parts } from "./inspect-files";

const SEED = 20_261_202;
const CASES = 3_000;

/** mulberry32: a small, fast, seeded PRNG. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Text the mutations insert: markup the reader treats specially, limits' edges, and damage. */
const TOKENS = [
  DTD,
  "<!DOCTYPE x>",
  "<!doctype x>",
  "+ADw-!DOCTYPE x+AD4-",
  '<?xml version="1.0" encoding="ISO-8859-1"?>',
  '<?xml version="1.0" encoding="UTF-7"?>',
  '<c r="XFD1"><v>1</v></c>',
  '<c r="H9" t="s"><v>2</v></c>',
  '<c r="B2" t="s"><v>999</v></c>',
  '<c r="C3" s="999"><v>45306</v></c>',
  '<c t="inlineStr"><is><r><t>a</t></r><r><t>b</t></r></is></c>',
  '<c r="D4"><f t="shared" si="0"/><v>1</v></c>',
  '<c r="E5"><f t="shared" ref="E5:E9" si="7">SUM(A1:A9)</f></c>',
  '<row r="2000000"><c><v>1</v></c></row>',
  '<row r="7" ht="30" customHeight="1" hidden="1"/>',
  '<col min="1" max="16384" width="9" customWidth="1"/>',
  '<mergeCell ref="A1:B2"/>',
  '<hyperlink ref="Z1" location="A1"/>',
  '<selection activeCell="B2" sqref="B2"/>',
  "<si><t>x</t></si>",
  "<si><r><t>a</t></r><r><t>b</t></r></si>",
  '<numFmt numFmtId="200" formatCode="0.00"/>',
  '<xf numFmtId="200" fontId="0" fillId="0" borderId="0"/>',
  '<sheet name="Extra" sheetId="9" r:id="rId1"/>',
  '<definedName name="X">Data!$A$1</definedName>',
  '<Relationship Id="rIdX" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject" Target="../embeddings/o.bin"/>',
  '<Relationship Id="rIdY" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLink" Target="externalLinks/e.xml"/>',
  '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.ms-excel.sheet.binary.macroEnabled.main"/>',
  "&bogus;",
  "&#0;",
  "&#x41;",
  "<![CDATA[x]]>",
  "<!-- c -->",
  "<?pi x?>",
  "</sheetData>",
  "</row>",
  "<",
  ">",
  '"',
  "_x0041_",
  `<a>${"<b>".repeat(20)}${"</b>".repeat(20)}</a>`,
  `<x a="${"y".repeat(800)}"/>`,
  `<v>${"9".repeat(100)}</v>`,
];

const KINDS = ["worksheet", "chartsheet", "macrosheet", "dialogsheet", "drawing", "vmlDrawing", "comments", "table", "pivotTable", "oleObject", "vbaProject", "externalLink", "connections", "queryTable", "slicer", "image", "sharedStrings", "styles", "theme"];

function pick<T>(rnd: () => number, items: readonly T[]): T {
  return items[Math.floor(rnd() * items.length)]!;
}

function mutateText(rnd: () => number, text: string): string {
  let s = text;
  const ops = 1 + Math.floor(rnd() * 3);
  for (let k = 0; k < ops; k++) {
    const at = Math.floor(rnd() * (s.length + 1));
    switch (Math.floor(rnd() * 6)) {
      case 0:
      case 1:
        s = s.slice(0, at) + pick(rnd, TOKENS) + s.slice(at);
        break;
      case 2:
        s = s.slice(0, at) + s.slice(at + 1 + Math.floor(rnd() * 40));
        break;
      case 3: {
        const len = 1 + Math.floor(rnd() * 200);
        s = s.slice(0, at) + s.slice(at, at + len).repeat(1 + Math.floor(rnd() * 4)) + s.slice(at);
        break;
      }
      case 4:
        s = s.replace(/\d+/g, (d) => (rnd() < 0.15 ? String(pick(rnd, [0, 1, 2, 63, 64, 999, 16384, 16385, 1048576, 1048577, 2 ** 31])) : d));
        break;
      default:
        s = s.replace(/relationships\/([A-Za-z]+)"/g, (whole) => (rnd() < 0.3 ? `relationships/${pick(rnd, KINDS)}"` : whole));
    }
  }
  return s;
}

function mutateParts(rnd: () => number, base: Parts): Parts {
  const p: Parts = new Map(base);
  const names = [...p.keys()];
  const textNames = names.filter((n) => typeof p.get(n) === "string");
  const r = rnd();
  if (r < 0.7) {
    const n = 1 + Math.floor(rnd() * 2);
    for (let k = 0; k < n; k++) {
      const name = pick(rnd, textNames);
      p.set(name, mutateText(rnd, p.get(name) as string));
    }
  } else if (r < 0.8) {
    p.delete(pick(rnd, names));
  } else if (r < 0.87) {
    const name = pick(rnd, names);
    p.set(name.toUpperCase(), p.get(name)!);
  } else if (r < 0.94) {
    p.set(pick(rnd, ["customXml/item1.xml", "xl/media/image7.svg", "xl/embeddings/x.bin", "xl/worksheets/sheet9.xml"]), mutateText(rnd, '<?xml version="1.0"?><root><a/></root>'));
  } else {
    const name = pick(rnd, names);
    p.set(name, new Uint8Array(Math.floor(rnd() * 3) * 600_000)); // zeros: ratio bombs and empty parts
  }
  return p;
}

function mutateBytes(rnd: () => number, bytes: Uint8Array): Uint8Array {
  const b = bytes.slice();
  switch (Math.floor(rnd() * 3)) {
    case 0: {
      const n = 1 + Math.floor(rnd() * 4);
      for (let k = 0; k < n; k++) b[Math.floor(rnd() * b.length)]! ^= 1 << Math.floor(rnd() * 8);
      return b;
    }
    case 1:
      return b.subarray(0, Math.floor(rnd() * b.length));
    default: {
      const at = Math.floor(rnd() * b.length);
      const out = new Uint8Array(b.length + 4);
      out.set(b.subarray(0, at));
      out.set([0x50, 0x4b, 0x03, 0x04].map(() => Math.floor(rnd() * 256)), at);
      out.set(b.subarray(at), at + 4);
      return out;
    }
  }
}

const LIMIT_CHOICES: Record<string, number[]> = {
  maxEntries: [3, 8, 20],
  maxEntryBytes: [500, 4_000, 100_000],
  maxTotalBytes: [5_000, 40_000, 1_000_000],
  maxRatio: [2, 10, 100],
  maxXmlDepth: [2, 4, 8],
  maxXmlTokenLength: [20, 120, 1_000],
  maxSheets: [1, 2, 3],
  maxCells: [1, 5, 15, 40],
  maxItems: [1, 4, 12],
  maxSharedStrings: [1, 2, 3],
  maxCellTextLength: [1, 4, 20],
  maxColumns: [1, 2, 3, 8],
  maxWarnings: [1, 3, 50],
};

function randomLimits(rnd: () => number): Partial<ReadLimits> | undefined {
  if (rnd() < 0.5) return undefined;
  const out: Record<string, number> = {};
  for (const [k, values] of Object.entries(LIMIT_CHOICES)) if (rnd() < 0.2) out[k] = pick(rnd, values);
  return out as Partial<ReadLimits>;
}

async function unzip(bytes: Uint8Array): Promise<Parts> {
  const zip = openZip(bytes);
  const p: Parts = new Map();
  for (const e of zip.entries) {
    const data = await zip.read(e);
    p.set(e.name, /\.(xml|rels)$/.test(e.name) ? new TextDecoder().decode(data) : data);
  }
  return p;
}

describe("inspect vs read: seeded fuzz", () => {
  it(`${CASES} mutated workbooks (seed ${SEED}): read refuses => inspect refuses the same way; read's part kinds => inspect's`, async () => {
    const rnd = prng(SEED);
    const bases: Parts[] = [
      richParts(),
      richParts({ format: "xlsm", macrosheet: true, externalLink: true, connections: true, oleObject: true, queryTable: true, rows: 12 }),
      richParts({ format: "xltx", rows: 30 }),
    ];
    for (const entry of ALL.filter((e) => !e.heavy).slice(0, 3)) bases.push(await unzip(await toUint8Array(entry.workbook(), entry.options)));
    const tally: Record<string, number> = { cases: 0, "both-refuse": 0, "inspect-only": 0, "both-accept": 0 };
    const codes: Record<string, number> = {};
    for (let n = 0; n < CASES; n++) {
      const base = pick(rnd, bases);
      const mode = rnd();
      let bytes: Uint8Array;
      if (mode < 0.75) bytes = await zipParts(mutateParts(rnd, base), rnd() < 0.8 ? "deflate" : "store");
      else bytes = mutateBytes(rnd, await zipParts(base, rnd() < 0.5 ? "deflate" : "store"));
      const limits = randomLimits(rnd);
      const options = limits ? { limits } : {};
      const label = `case ${n} (seed ${SEED}) ${JSON.stringify(limits ?? {})}`;
      const i = await outcome(inspect(bytes, options));
      const verdict = checkPair(label, await outcome(read(bytes, options)), i);
      tally.cases!++;
      tally[verdict]!++;
      if (i.err !== undefined) {
        const e = i.err as { code?: string; details?: { limit?: string } };
        const key = e.details?.limit ? `${e.code}:${e.details.limit}` : (e.code ?? "other");
        codes[key] = (codes[key] ?? 0) + 1;
      }
      // Read with options that read less refuses no more than inspect does.
      const more = pick(rnd, LESS);
      const r2 = await outcome(read(bytes, { ...more, ...options }));
      if (r2.err !== undefined) expect(i.err, `${label} with ${JSON.stringify(more)}: read threw ${describeError(r2.err)}`).toBeDefined();
    }
    console.log(`inspect fuzz (seed ${SEED}): ${JSON.stringify(tally)}\ninspect refusals by code: ${JSON.stringify(codes)}`);
    expect(tally.cases).toBe(CASES);
    // The fuzz reaches both sides of the guarantee.
    expect(tally["both-refuse"]).toBeGreaterThan(CASES / 5);
    expect(tally["both-accept"]).toBeGreaterThan(CASES / 10);
  }, 300_000);
});
