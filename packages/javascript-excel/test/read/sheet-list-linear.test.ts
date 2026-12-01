// JSE-52: a workbook that declares very many sheets is read in linear time,
// refused past maxSheets, and the abort signal is consulted throughout.
import { afterEach, describe, expect, it, vi } from "vitest";
import { PARSE_SLICE, type ReadContext } from "../../src/internal/read/context";
import { MAX_COLS, MAX_ROWS, SheetParser } from "../../src/internal/read/sheet";
import { EMPTY_STYLES } from "../../src/internal/read/styles";
import { SHEET_ABORT_INTERVAL, WorkbookParser } from "../../src/internal/read/workbook";
import { XmlTokenizer } from "../../src/internal/read/xml-reader";
import { writeZip } from "../../src/internal/zip/write";
import { DEFAULT_READ_LIMITS, read, readSheetNames, type Progress } from "../../src/read";
import { build, NS } from "./build";

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT =
  '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>';
const ROOT_RELS = `<?xml version="1.0"?><Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
const SHEET = `<?xml version="1.0"?><worksheet ${NS}><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`;

interface ManyOptions {
  /** Workbook relationships for the sheets: one per sheet (default), or none. */
  rels?: "all" | "none";
  /** Which sheets have a part: none (default), only S1, or all. */
  parts?: "none" | "S1" | "all";
  /** Store the workbook part uncompressed, so the reader gets it as one chunk (sliced only at PARSE_SLICE). */
  store?: boolean;
}

/** A workbook whose xl/workbook.xml lists `n` sheets named S0..S(n-1). */
async function many(n: number, o: ManyOptions = {}): Promise<Uint8Array> {
  const sheets: string[] = [];
  const rels: string[] = [];
  const parts: Array<{ name: string; data: string }> = [];
  for (let i = 0; i < n; i++) {
    sheets.push(`<sheet name="S${i}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`);
    if (o.rels !== "none") rels.push(`<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`);
    if (o.parts === "all" || (o.parts === "S1" && i === 1)) parts.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: SHEET });
  }
  return writeZip(
    [
      { name: "[Content_Types].xml", data: CT },
      { name: "_rels/.rels", data: ROOT_RELS },
      { name: "xl/workbook.xml", data: `<?xml version="1.0"?><workbook ${NS}><sheets>${sheets.join("")}</sheets></workbook>`, ...(o.store ? { compression: "store" as const } : {}) },
      { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0"?><Relationships xmlns="${PKG_REL}">${rels.join("")}</Relationships>` },
      ...parts,
    ],
    { modified: new Date(Date.UTC(2024, 0, 1)) },
  );
}

/** One sheet with `n` hyperlinks, each with its own relationship in the sheet's rels part. */
async function manyHyperlinks(n: number): Promise<Uint8Array> {
  const links: string[] = [];
  const rels: string[] = [];
  for (let i = 0; i < n; i++) {
    links.push(`<hyperlink ref="A${i + 1}" r:id="rH${i}"/>`);
    rels.push(`<Relationship Id="rH${i}" Type="${REL}/hyperlink" Target="https://example.com/${i}" TargetMode="External"/>`);
  }
  return writeZip(
    [
      { name: "[Content_Types].xml", data: CT },
      { name: "_rels/.rels", data: ROOT_RELS },
      { name: "xl/workbook.xml", data: `<?xml version="1.0"?><workbook ${NS}><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>` },
      { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0"?><Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>` },
      { name: "xl/worksheets/sheet1.xml", data: `<?xml version="1.0"?><worksheet ${NS}><sheetData/><hyperlinks>${links.join("")}</hyperlinks></worksheet>` },
      { name: "xl/worksheets/_rels/sheet1.xml.rels", data: `<?xml version="1.0"?><Relationships xmlns="${PKG_REL}">${rels.join("")}</Relationships>` },
    ],
    { modified: new Date(Date.UTC(2024, 0, 1)) },
  );
}

// ------------------------------------------------------------------ work count

type AnyFn = (...args: unknown[]) => unknown;
const SCANS_WITH_CALLBACK = ["find", "findIndex", "findLast", "findLastIndex", "some", "every", "filter", "map", "forEach", "reduce", "reduceRight", "flatMap"] as const;
const SCANS_BY_VALUE = ["indexOf", "lastIndexOf", "includes"] as const;

/**
 * Runs `fn` while every Array.prototype method that walks the array counts the
 * elements it visits: the callback calls of find/some/map/..., and for
 * indexOf/includes the elements up to the match (all of them when there is
 * none). Map and Set lookups are not counted, they cost O(1). So the count is
 * the reader's linear-scan work, independent of timing and of the machine.
 */
async function scanWork(fn: () => Promise<unknown>): Promise<number> {
  let work = 0;
  const proto = Array.prototype as unknown as Record<string, AnyFn>;
  const saved = new Map<string, AnyFn>();
  for (const m of SCANS_WITH_CALLBACK) {
    const orig = proto[m]!;
    saved.set(m, orig);
    proto[m] = function (this: unknown[], ...args: unknown[]) {
      const [cb, ...rest] = args;
      const counted = function (this: unknown, ...a: unknown[]) {
        work++;
        return (cb as AnyFn).apply(this, a);
      };
      return orig.call(this, typeof cb === "function" ? counted : cb, ...rest);
    };
  }
  for (const m of SCANS_BY_VALUE) {
    const orig = proto[m]!;
    saved.set(m, orig);
    proto[m] = function (this: unknown[], ...a: unknown[]) {
      const r = orig.apply(this, a);
      work += m === "indexOf" && typeof r === "number" && r >= 0 ? r + 1 : this.length;
      return r;
    };
  }
  try {
    await fn();
  } finally {
    for (const [m, orig] of saved) proto[m] = orig;
  }
  return work;
}

/** Work for 2k, 4k and 8k items must grow about linearly: at most 2.5x per doubling and a small constant per item. */
async function expectLinear(label: string, run: (n: number) => Promise<unknown>, perItem = 20): Promise<void> {
  const sizes = [2000, 4000, 8000];
  const work: number[] = [];
  for (const n of sizes) work.push(await scanWork(() => run(n)));
  const ratios = [work[1]! / Math.max(1, work[0]!), work[2]! / Math.max(1, work[1]!)];
  for (const r of ratios) expect(r, `${label}: work ${work.join(", ")}`).toBeLessThanOrEqual(2.5);
  expect(work[2]!, `${label}: work ${work.join(", ")}`).toBeLessThanOrEqual(perItem * sizes[2]!);
}

describe("sheet entries cost linear work (JSE-52)", () => {
  const files = new Map<string, Uint8Array>();
  const file = async (key: string, n: number, o: ManyOptions): Promise<Uint8Array> => {
    const k = `${key}:${n}`;
    if (!files.has(k)) files.set(k, await many(n, o));
    return files.get(k)!;
  };

  it("read with one sheet named (relationships for every sheet, parts missing)", async () => {
    await expectLinear("read sheets:['S1']", async (n) => {
      const r = await read(await file("rels", n, { parts: "S1" }), { sheets: ["S1"] });
      expect(r.workbook.sheets).toHaveLength(n);
      expect(r.workbook.sheets[1]!.rows[0]![0]!.value).toBe(1);
    });
  });

  it("read of all sheets, every part missing", async () => {
    await expectLinear("read all, parts missing", async (n) => {
      const r = await read(await file("missing", n, {}));
      expect(r.workbook.sheets).toHaveLength(n);
      expect(r.warnings.some((w) => w.code === "MISSING_PART")).toBe(true);
    });
  });

  it("read of all sheets, every sheet with a small part", { timeout: 60_000 }, async () => {
    await expectLinear("read all, with parts", async (n) => {
      const r = await read(await file("parts", n, { parts: "all" }));
      expect(r.workbook.sheets[n - 1]!.rows[0]![0]!.value).toBe(1);
    });
  });

  it("read with sheet entries that have no relationships", async () => {
    await expectLinear("read, no relationships", async (n) => {
      const r = await read(await file("norels", n, { rels: "none" }), { sheets: [1] });
      expect(r.workbook.sheets).toHaveLength(n);
    });
  });

  it("readSheetNames", async () => {
    await expectLinear("readSheetNames", async (n) => {
      const names = await readSheetNames(await file("rels", n, { parts: "S1" }));
      expect(names).toHaveLength(n);
      expect(names[n - 1]).toEqual({ name: `S${n - 1}`, index: n - 1, state: "visible" });
    });
  });

  it("hyperlinks resolved against the sheet's relationships", async () => {
    const links = new Map<number, Uint8Array>();
    await expectLinear("hyperlinks x rels", async (n) => {
      if (!links.has(n)) links.set(n, await manyHyperlinks(n));
      const r = await read(links.get(n)!);
      const rows = r.workbook.sheets[0]!.rows;
      expect(rows[n - 1]![0]!.hyperlink).toEqual({ target: `https://example.com/${n - 1}` });
    });
  });

  it("results are unchanged: relationships are matched by id, first one wins, non-worksheets are skipped", async () => {
    const bytes = await writeZip([
      { name: "[Content_Types].xml", data: CT },
      { name: "_rels/.rels", data: ROOT_RELS },
      {
        name: "xl/workbook.xml",
        data: `<?xml version="1.0"?><workbook ${NS}><sheets><sheet name="A" sheetId="1" r:id="r2"/><sheet name="Chart" sheetId="2" r:id="r3"/><sheet name="B" sheetId="3" r:id="r1"/><sheet name="NoRel" sheetId="4"/></sheets><definedNames><definedName name="_xlnm.Print_Area" localSheetId="2">B!$A$1:$B$2</definedName></definedNames></workbook>`,
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        data: `<?xml version="1.0"?><Relationships xmlns="${PKG_REL}"><Relationship Id="r1" Type="${REL}/worksheet" Target="worksheets/b.xml"/><Relationship Id="r2" Type="${REL}/worksheet" Target="worksheets/a.xml"/><Relationship Id="r2" Type="${REL}/worksheet" Target="worksheets/b.xml"/><Relationship Id="r3" Type="${REL}/chartsheet" Target="chartsheets/c.xml"/></Relationships>`,
      },
      { name: "xl/worksheets/a.xml", data: SHEET.replace("<v>1</v>", "<v>10</v>") },
      { name: "xl/worksheets/b.xml", data: SHEET.replace("<v>1</v>", "<v>20</v>") },
    ]);
    const r = await read(bytes);
    expect(r.workbook.sheets.map((s) => [s.name, s.rows[0]?.[0]?.value])).toEqual([["A", 10], ["B", 20], ["NoRel", undefined]]);
    expect(r.workbook.sheets[1]!.print).toEqual({ printArea: "A1:B2" });
    expect(r.warnings.map((w) => [w.code, w.partKind])).toEqual([["UNSUPPORTED_PART", "chartsheet"], ["MISSING_PART", "worksheet"]]);
    expect(await readSheetNames(bytes)).toEqual([
      { name: "A", index: 0, state: "visible" },
      { name: "B", index: 1, state: "visible" },
      { name: "NoRel", index: 2, state: "visible" },
    ]);
  });
});

// ------------------------------------------------------------------- maxSheets

describe("maxSheets (JSE-52)", () => {
  const LIMIT = { name: "LimitError", code: "LIMIT_EXCEEDED" };

  it("defaults to 10,000", () => {
    expect(DEFAULT_READ_LIMITS.maxSheets).toBe(10_000);
  });

  it("exactly the limit passes, one more throws, through read and readSheetNames", async () => {
    const at = await many(100, { parts: "S1" });
    expect(await readSheetNames(at, { limits: { maxSheets: 100 } })).toHaveLength(100);
    expect((await read(at, { limits: { maxSheets: 100 } })).workbook.sheets).toHaveLength(100);
    const details = { limit: "maxSheets", value: 100, max: 99, part: "xl/workbook.xml" };
    await expect(readSheetNames(at, { limits: { maxSheets: 99 } })).rejects.toMatchObject({ ...LIMIT, details });
    await expect(read(at, { limits: { maxSheets: 99 } })).rejects.toMatchObject({ ...LIMIT, details });
  });

  it("the default refuses one sheet over it; raising the limit reads the file", async () => {
    const over = await many(10_001);
    await expect(readSheetNames(over)).rejects.toMatchObject({ ...LIMIT, details: { limit: "maxSheets", value: 10_001, max: 10_000 } });
    await expect(read(over, { sheets: ["S1"] })).rejects.toMatchObject({ ...LIMIT, details: { limit: "maxSheets" } });
    expect(await readSheetNames(over, { limits: { maxSheets: 20_000 } })).toHaveLength(10_001);
    expect((await read(over, { sheets: ["S1"], limits: { maxSheets: 10_001 } })).workbook.sheets).toHaveLength(10_001);
  });

  it("rejects a value that is not a positive number", async () => {
    const small = await many(2);
    for (const v of [0, -1, Number.NaN, "5"]) {
      await expect(read(small, { limits: { maxSheets: v as number } })).rejects.toThrow(new TypeError("limits.maxSheets must be a positive number"));
      await expect(readSheetNames(small, { limits: { maxSheets: v as number } })).rejects.toThrow(TypeError);
    }
  });

  it("trips while the workbook part is parsed, before any later part or sheet is read", async () => {
    const bytes = await many(3000, { parts: "all" });
    const phases: string[] = [];
    await expect(read(bytes, { limits: { maxSheets: 2000 }, onProgress: (p: Progress) => phases.push(p.phase) })).rejects.toMatchObject({
      ...LIMIT,
      details: { limit: "maxSheets", value: 2001 },
    });
    expect(phases).toEqual(["unzip"]);
  });

  // A backstop only: the work counts above are the proof. 2.1.0 needed about
  // 99 s for this file (140,000 entries, 1.8 MB); the bound is generous so a
  // slow CI machine does not flake.
  it("the default refuses a 140,000-entry workbook quickly", { timeout: 60_000 }, async () => {
    const bytes = await many(140_000);
    const t0 = performance.now();
    await expect(read(bytes, { sheets: ["S1"] })).rejects.toMatchObject({ ...LIMIT, details: { limit: "maxSheets" } });
    await expect(readSheetNames(bytes)).rejects.toMatchObject({ ...LIMIT, details: { limit: "maxSheets" } });
    expect(performance.now() - t0).toBeLessThan(5000);
  });

  // Backstop as above: 2.1.0 needed 26-59 s for 80,000 entries with one sheet named; this
  // takes under 1 s alone, but up to about 5.5 s on Node 22 with the whole suite running in
  // parallel, so the bound is 15 s.
  it("with the limit raised, 80,000 entries are read in well under the old quadratic time", { timeout: 60_000 }, async () => {
    const bytes = await many(80_000, { parts: "S1" });
    const t0 = performance.now();
    const r = await read(bytes, { sheets: ["S1"], limits: { maxSheets: 100_000 } });
    expect(r.workbook.sheets).toHaveLength(80_000);
    expect((await readSheetNames(bytes, { limits: { maxSheets: 100_000 } })).length).toBe(80_000);
    expect(performance.now() - t0).toBeLessThan(15_000);
  });
});

// ----------------------------------------------------------------------- abort

/** A signal whose `aborted` getter counts its consultations; `flip(count)` decides when it reports aborted. */
function countingSignal(flip: (count: number) => boolean = () => false) {
  const reason = new Error("stop");
  const s = {
    count: 0,
    reason,
    get aborted(): boolean {
      s.count++;
      return flip(s.count);
    },
  };
  return s;
}

describe("the abort signal while the workbook part and the sheet list are processed (JSE-52)", () => {
  it("a signal aborted during the workbook phase stops read before any later phase", async () => {
    const bytes = await many(8000, { parts: "S1" });
    let inWorkbook = false;
    let start = 0;
    const phases: string[] = [];
    const signal = countingSignal((n) => inWorkbook && n >= start + 3);
    const onProgress = (p: Progress) => {
      phases.push(p.phase);
      if (p.phase === "unzip") {
        inWorkbook = true;
        start = signal.count;
      }
    };
    await expect(read(bytes, { sheets: ["S1"], signal, onProgress })).rejects.toBe(signal.reason);
    expect(phases).toEqual(["unzip"]);
  });

  // Only the count-based checks are guaranteed: one per SHEET_ABORT_INTERVAL entries while the
  // workbook part is parsed and one per entry in the sheet-list pass, so at least n + n / 256
  // consultations for n entries. The checks after a yield depend on elapsed time and the checks
  // per inflated chunk on the runtime's chunk sizes, so a count measured in one run must not be
  // used as the bound for another (that was flaky on Node 22 and 24).
  it("a signal aborted after N consultations stops readSheetNames, for any N up to the guaranteed count", async () => {
    const n = 8000;
    for (const store of [false, true]) {
      const bytes = await many(n, { store });
      for (const after of [0, 3, n / SHEET_ABORT_INTERVAL, n / 2, n]) {
        const signal = countingSignal((c) => c > after);
        await expect(readSheetNames(bytes, { signal }), `store=${store} after=${after}`).rejects.toBe(signal.reason);
      }
    }
  });

  it("the signal is consulted at least once per 256 sheet entries while the workbook part is parsed", async () => {
    for (const n of [2000, 4000, 8000]) {
      const bytes = await many(n, { parts: "S1" });
      const signal = countingSignal();
      let atUnzip = -1;
      let atStyles = -1;
      await read(bytes, {
        sheets: ["S1"],
        signal,
        onProgress: (p: Progress) => {
          if (p.phase === "unzip") atUnzip = signal.count;
          if (p.phase === "styles") atStyles = signal.count;
        },
      });
      expect(atStyles - atUnzip, `n=${n}`).toBeGreaterThanOrEqual(n / 256);
      const names = countingSignal();
      await readSheetNames(bytes, { signal: names });
      expect(names.count, `readSheetNames n=${n}`).toBeGreaterThanOrEqual(n / 256);
    }
  });

  it("the signal is consulted for every sheet entry while the sheet list is processed, parsed or not", async () => {
    const bytes = await many(4000);
    const signal = countingSignal();
    let atStyles = -1;
    await read(bytes, { signal, onProgress: (p: Progress) => void (p.phase === "styles" && (atStyles = signal.count)) });
    expect(signal.count - atStyles).toBeGreaterThanOrEqual(4000);
    // Flipped 2,000 consultations after the styles phase of the same run, so in the sheet list.
    let from = Infinity;
    const stop = countingSignal((n) => n > from + 2000);
    await expect(read(bytes, { signal: stop, onProgress: (p: Progress) => void (p.phase === "styles" && (from = stop.count)) })).rejects.toBe(stop.reason);
  });

  it("a large stored (uncompressed) part is tokenized in slices, with the signal consulted between them", { timeout: 60_000 }, async () => {
    const xml = `<?xml version="1.0"?><worksheet ${NS}><sheetData>${'<row><c><v>1</v></c></row>'.repeat(400_000)}</sheetData></worksheet>`;
    const bytes = await writeZip([
      { name: "[Content_Types].xml", data: CT },
      { name: "_rels/.rels", data: ROOT_RELS },
      { name: "xl/workbook.xml", data: `<?xml version="1.0"?><workbook ${NS}><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>` },
      { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0"?><Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>` },
      { name: "xl/worksheets/sheet1.xml", data: xml, compression: "store" },
    ]);
    const signal = countingSignal();
    const r = await read(bytes, { signal });
    expect(r.workbook.sheets[0]!.rows).toHaveLength(400_000);
    expect(signal.count).toBeGreaterThanOrEqual(Math.floor(xml.length / PARSE_SLICE));
    // Flipped 10 consultations into the sheet part of the same run: it has at least 40 slices.
    let from = Infinity;
    const stop = countingSignal((n) => n > from + 10);
    const phases: string[] = [];
    const onProgress = (p: Progress) => {
      phases.push(p.phase);
      if (p.phase === "parse" && from === Infinity) from = stop.count;
    };
    await expect(read(bytes, { signal: stop, onProgress })).rejects.toBe(stop.reason);
    expect(phases.at(-1)).toBe("parse");
  });
});

// ------------------------------------------------------------------------ cols

/** Parses a worksheet with the given <col> elements directly; returns the parser's column work and colProps. */
function parseCols(cols: Array<[min: number, max: number, width: number]>): { work: number; colProps: unknown[] | undefined } {
  const ctx = { warn: () => {}, countCell: () => {}, charge: () => {}, checkAbort: () => {} } as unknown as ReadContext;
  const opts = { formulas: true, dates: "date", dateZone: "local", richText: "runs", rawText: false, date1904: false, maxRows: MAX_ROWS } as const;
  const parser = new SheetParser("S", "visible", ctx, EMPTY_STYLES, opts, "xl/worksheets/sheet1.xml");
  const tok = new XmlTokenizer(parser, 64);
  tok.feed(`<worksheet ${NS}><cols>${cols.map(([a, b, w]) => `<col min="${a}" max="${b}" width="${w}" customWidth="1"/>`).join("")}</cols><sheetData/></worksheet>`);
  tok.end();
  const sheet = parser.finish([]);
  return { work: parser.colWork, colProps: sheet.colProps };
}

/** What 2.1.0 built: every range written out in document order. */
function naiveCols(cols: Array<[number, number, number]>): unknown[] | undefined {
  const props = new Map<number, object>();
  const propsOf = (w: number): object => {
    if (!props.has(w)) props.set(w, parseCols([[1, 1, w]]).colProps![0] as object);
    return props.get(w)!;
  };
  const out: unknown[] = [];
  for (const [min, max, w] of cols) {
    if (min < 1 || max < min) continue;
    for (let c = min - 1; c < Math.min(max, MAX_COLS); c++) out[c] = { ...propsOf(w) };
  }
  return out.length ? out : undefined;
}

describe("<col> ranges cost linear work (JSE-52)", () => {
  it("overlapping whole-row ranges: work grows linearly with the number of <col> elements, not 16,384 per element", () => {
    const work = [2000, 4000, 8000].map((n) => parseCols(Array.from({ length: n }, (_, i): [number, number, number] => [1, MAX_COLS, 1 + (i % 50)])).work);
    expect(work[1]! / work[0]!, work.join(", ")).toBeLessThanOrEqual(2.5);
    expect(work[2]! / work[1]!, work.join(", ")).toBeLessThanOrEqual(2.5);
    // One element per column and a few steps per element, never 16,384 per element.
    expect(work[2]!).toBeLessThanOrEqual(4 * MAX_COLS + 20 * 8000);
  });

  it("a lone range near the last column costs a few steps, not one per column before it", () => {
    for (const [a, b] of [[MAX_COLS, MAX_COLS], [MAX_COLS - 2, MAX_COLS], [5000, 5001]] as const) {
      const r = parseCols([[a, b, 7]]);
      expect(r.work, `${a}:${b}`).toBeLessThanOrEqual(4 * (b - a + 1) + 4);
      expect(r.colProps).toEqual(naiveCols([[a, b, 7]]));
    }
  });

  it("the later element still wins where ranges overlap, within and across batches (same result as 2.1.0)", { timeout: 60_000 }, () => {
    const rnd = (() => {
      let a = 52;
      return () => {
        a = (a * 1103515245 + 12345) & 0x7fffffff;
        return a / 0x80000000;
      };
    })();
    for (const n of [1, 5, 300, 20_000, 40_000]) {
      const cols: Array<[number, number, number]> = [];
      for (let i = 0; i < n; i++) {
        const a = 1 + Math.floor(rnd() * 400);
        const b = rnd() < 0.05 ? MAX_COLS + 10 : a + Math.floor(rnd() * 60);
        cols.push([a, b, 1 + Math.floor(rnd() * 90)]);
      }
      cols.push([MAX_COLS + 5, MAX_COLS + 9, 3]); // wholly beyond XFD: ignored
      expect(parseCols(cols).colProps, `n=${n}`).toEqual(naiveCols(cols));
    }
  });

  it("through read: 3,000 overlapping whole-row <col> elements give every column the last width", async () => {
    const cols = Array.from({ length: 3000 }, (_, i) => `<col min="1" max="16384" width="${10 + (i % 7)}" customWidth="1"/>`).join("");
    const bytes = await writeZip([
      { name: "[Content_Types].xml", data: CT },
      { name: "_rels/.rels", data: ROOT_RELS },
      { name: "xl/workbook.xml", data: `<?xml version="1.0"?><workbook ${NS}><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>` },
      { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0"?><Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>` },
      { name: "xl/worksheets/sheet1.xml", data: `<?xml version="1.0"?><worksheet ${NS}><cols>${cols}</cols><sheetData/></worksheet>` },
    ]);
    const colProps = (await read(bytes)).workbook.sheets[0]!.colProps!;
    expect(colProps).toHaveLength(MAX_COLS);
    const last = colProps[MAX_COLS - 1];
    expect(colProps[0]).toEqual(last);
    expect(colProps[0]).not.toBe(last); // one object per column, as in 2.1.0
  });
});

describe("the count-based abort checks do not depend on chunk sizes or elapsed time (JSE-52)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("the workbook parser checks once per SHEET_ABORT_INTERVAL entries, fed whole or in tiny chunks", () => {
    const n = 2000;
    const xml = `<workbook ${NS}><sheets>${Array.from({ length: n }, (_, i) => `<sheet name="S${i}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`;
    const expected = Math.ceil(n / SHEET_ABORT_INTERVAL);
    for (const size of [xml.length, 4096, 7, 1]) {
      let checks = 0;
      const wb = new WorkbookParser(Infinity, "xl/workbook.xml", () => void checks++);
      const tok = new XmlTokenizer(wb, 64);
      for (let i = 0; i < xml.length; i += size) tok.feed(xml.slice(i, i + size));
      tok.end();
      expect(wb.sheets).toHaveLength(n);
      expect(checks, `chunks of ${size}`).toBe(expected);
    }
  });

  it("with no time passing and the workbook part in one chunk, read and readSheetNames still consult at least once per 256 entries and once per entry", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0); // the 16 ms yielder never fires, so no checks after a yield
    for (const n of [2000, 8000]) {
      const bytes = await many(n, { store: true, parts: "S1" });
      const names = countingSignal();
      expect(await readSheetNames(bytes, { signal: names })).toHaveLength(n);
      expect(names.count, `readSheetNames n=${n}`).toBeGreaterThanOrEqual(n + n / SHEET_ABORT_INTERVAL);
      const signal = countingSignal();
      let atUnzip = -1;
      let atStyles = -1;
      await read(bytes, {
        sheets: ["S1"],
        signal,
        onProgress: (p: Progress) => {
          if (p.phase === "unzip") atUnzip = signal.count;
          if (p.phase === "styles") atStyles = signal.count;
        },
      });
      expect(atStyles - atUnzip, `read workbook phase n=${n}`).toBeGreaterThanOrEqual(n / SHEET_ABORT_INTERVAL);
      expect(signal.count - atStyles, `read sheet list n=${n}`).toBeGreaterThanOrEqual(n);
      for (const after of [n / SHEET_ABORT_INTERVAL, n]) {
        const stop = countingSignal((c) => c > after);
        await expect(readSheetNames(bytes, { signal: stop })).rejects.toBe(stop.reason);
      }
    }
  });
});

// ----------------------------------------------------------- maxCells budget

describe("items the reader builds besides cells count against maxCells (JSE-52)", () => {
  /** Exactly `n` charged items: maxCells n reads, n - 1 throws LimitError maxCells. */
  async function expectCharged(label: string, bytes: Uint8Array, n: number, check?: (r: Awaited<ReturnType<typeof read>>) => void): Promise<void> {
    const r = await read(bytes, { limits: { maxCells: n } });
    check?.(r);
    await expect(read(bytes, { limits: { maxCells: n - 1 } }), label).rejects.toMatchObject({
      name: "LimitError",
      code: "LIMIT_EXCEEDED",
      details: { limit: "maxCells", max: n - 1, value: n },
    });
  }
  const empty = "<sheetData/>";

  it("column definitions: one per column object", async () => {
    const bytes = await build({ sheets: [`<cols><col min="3" max="102" width="9" customWidth="1"/></cols>${empty}`] });
    await expectCharged("cols", bytes, 100, (r) => expect(r.workbook.sheets[0]!.colProps!.filter(Boolean)).toHaveLength(100));
  });

  it("row properties of rows without cells: one per row", async () => {
    const rows = Array.from({ length: 50 }, (_, i) => `<row r="${i + 1}" ht="30" customHeight="1"/>`).join("");
    // A row given twice keeps one object, as before, and is counted once.
    const bytes = await build({ sheets: [`<sheetData>${rows}<row r="1" hidden="1"/></sheetData>`] });
    await expectCharged("rows", bytes, 50, (r) => expect(r.workbook.sheets[0]!.rowProps![0]).toEqual({ hidden: true }));
  });

  it("merges: one per mergeCell", async () => {
    const m = Array.from({ length: 30 }, (_, i) => `<mergeCell ref="A${2 * i + 1}:B${2 * i + 1}"/>`).join("");
    await expectCharged("merges", await build({ sheets: [`${empty}<mergeCells>${m}</mergeCells>`] }), 30, (r) => expect(r.workbook.sheets[0]!.merges).toHaveLength(30));
  });

  it("hyperlinks: one each, including the empty cell a hyperlink creates (100 links with maxCells 10 used to give 100 cells)", async () => {
    const h = Array.from({ length: 100 }, (_, i) => `<hyperlink ref="A${i + 1}" location="'S'!A1"/>`).join("");
    const bytes = await build({ sheets: [`${empty}<hyperlinks>${h}</hyperlinks>`] });
    await expectCharged("hyperlinks", bytes, 100, (r) => expect(r.workbook.sheets[0]!.rows.filter(Boolean)).toHaveLength(100));
    await expect(read(bytes, { limits: { maxCells: 10 } })).rejects.toMatchObject({ details: { limit: "maxCells" } });
  });

  it("selections of the first sheet view: one each", async () => {
    const sel = Array.from({ length: 3 }, (_, i) => `<selection activeCell="B${i + 2}" sqref="B${i + 2}"/>`).join("");
    await expectCharged("selections", await build({ sheets: [`<sheetViews><sheetView workbookViewId="0">${sel}</sheetView></sheetViews>${empty}`] }), 3);
  });

  it("defined names: one each, through read and readSheetNames", async () => {
    const names = Array.from({ length: 25 }, (_, i) => `<definedName name="N${i}">Sheet1!$A$1</definedName>`).join("");
    const bytes = await build({ sheets: [empty], workbookExtra: `<definedNames>${names}</definedNames>` });
    await expectCharged("defined names", bytes, 25, (r) => expect(r.workbook.definedNames).toHaveLength(25));
    await expect(readSheetNames(bytes, { limits: { maxCells: 24 } })).rejects.toMatchObject({ details: { limit: "maxCells" } });
  });

  it("style records: number formats, fonts, fills, gradient stops, borders, xfs and indexed colours", async () => {
    const styles =
      '<numFmts count="2"><numFmt numFmtId="164" formatCode="0.0"/><numFmt numFmtId="165" formatCode="0.00"/></numFmts>' +
      '<fonts count="1"><font><sz val="11"/></font></fonts>' +
      '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><gradientFill><stop position="0"><color rgb="FF000000"/></stop><stop position="1"><color rgb="FFFFFFFF"/></stop></gradientFill></fill></fills>' +
      '<borders count="1"><border><left/></border></borders>' +
      '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs>' +
      '<colors><indexedColors><rgbColor rgb="FF000000"/></indexedColors></colors>';
    // 2 + 1 + 2 + 2 + 1 + 3 + 1
    await expectCharged("styles", await build({ sheets: [empty], styles }), 12);
  });

  it("custom document properties: one each", async () => {
    const PKG = "http://schemas.openxmlformats.org/package/2006/relationships";
    const props = Array.from({ length: 4 }, (_, i) => `<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="${i + 2}" name="P${i}"><vt:lpwstr>v</vt:lpwstr></property>`).join("");
    const bytes = await build({
      sheets: [empty],
      parts: { "docProps/custom.xml": `<?xml version="1.0"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">${props}</Properties>` },
      override: {
        "_rels/.rels": `<?xml version="1.0"?><Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="${REL}/custom-properties" Target="docProps/custom.xml"/></Relationships>`,
      },
    });
    await expectCharged("custom properties", bytes, 4, (r) => expect(r.workbook.properties?.custom).toHaveLength(4));
  });

  it("cells and other items share one budget across all sheets", async () => {
    const bytes = await build({ sheets: [`<cols><col min="1" max="10" width="9" customWidth="1"/></cols><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>`, `<cols><col min="1" max="5" width="9" customWidth="1"/></cols>${empty}`] });
    await expectCharged("mixed", bytes, 16);
  });
});

describe("sheet entries that share one part (JSE-52)", () => {
  /** `n` sheet entries whose relationships all point at one worksheet part. */
  async function shared(n: number, sheetBody: string, sameRel = true): Promise<Uint8Array> {
    const sheets = Array.from({ length: n }, (_, i) => `<sheet name="S${i}" sheetId="${i + 1}" r:id="${sameRel ? "rId1" : `rId${i + 1}`}"/>`).join("");
    const rels = Array.from({ length: sameRel ? 1 : n }, (_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/s.xml"/>`).join("");
    return writeZip([
      { name: "[Content_Types].xml", data: CT },
      { name: "_rels/.rels", data: ROOT_RELS },
      { name: "xl/workbook.xml", data: `<?xml version="1.0"?><workbook ${NS}><sheets>${sheets}</sheets></workbook>` },
      { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0"?><Relationships xmlns="${PKG_REL}">${rels}</Relationships>` },
      { name: "xl/worksheets/s.xml", data: `<?xml version="1.0"?><worksheet ${NS}>${sheetBody}</worksheet>` },
    ]);
  }
  const FULL_WIDTH = '<cols><col min="1" max="16384" width="5" customWidth="1"/></cols><sheetData/>';

  it("under the limits each entry reads the part as in 2.1.0: equal sheets, separate objects", async () => {
    const body = '<cols><col min="2" max="4" width="20" customWidth="1"/></cols><sheetData><row r="1"><c r="A1"><v>7</v></c></row></sheetData><mergeCells><mergeCell ref="A2:B2"/></mergeCells><hyperlinks><hyperlink ref="C1" location="S0!A1"/></hyperlinks>';
    for (const sameRel of [true, false]) {
      const r = await read(await shared(3, body, sameRel));
      const [a, b, c] = r.workbook.sheets;
      expect(r.workbook.sheets.map((x) => x.name)).toEqual(["S0", "S1", "S2"]);
      expect({ ...b, name: "S0" }).toEqual(a);
      expect({ ...c, name: "S0" }).toEqual(a);
      expect(b!.rows).not.toBe(a!.rows);
      expect(b!.colProps![1]).not.toBe(a!.colProps![1]);
      expect(a!.colProps!.filter(Boolean)).toHaveLength(3);
      expect(a!.rows[0]![0]!.value).toBe(7);
    }
  });

  it("9,999 entries sharing a part with one full-width <col> are refused by maxCells, not by running out of memory", { timeout: 60_000 }, async () => {
    const bytes = await shared(9999, FULL_WIDTH);
    expect(bytes.length).toBeLessThan(200_000);
    // With a small budget the refusal comes after a handful of sheets.
    await expect(read(bytes, { limits: { maxCells: 100_000 } })).rejects.toMatchObject({ name: "LimitError", details: { limit: "maxCells", max: 100_000 } });
    // The default trips once about 10,000,000 column objects exist (about 610 sheets), long before 9,999.
    const sheetsSeen = new Set<string>();
    await expect(read(bytes, { onProgress: (p: Progress) => void (p.sheet && sheetsSeen.add(p.sheet)) })).rejects.toMatchObject({
      name: "LimitError",
      details: { limit: "maxCells", max: DEFAULT_READ_LIMITS.maxCells },
    });
    expect(sheetsSeen.size).toBeLessThanOrEqual(Math.ceil(DEFAULT_READ_LIMITS.maxCells / MAX_COLS) + 1);
  });
});

describe("abort checks in the per-sheet loop and the defined-names loop (JSE-52)", () => {
  it("the per-sheet loop consults the signal for each entry, after the sheet list was built", async () => {
    const n = 3000;
    const bytes = await many(n);
    const signal = countingSignal();
    let atStyles = -1;
    await read(bytes, { signal, onProgress: (p: Progress) => void (p.phase === "styles" && (atStyles = signal.count)) });
    // n in the sheet-list pass, n more in the per-sheet loop.
    expect(signal.count - atStyles).toBeGreaterThanOrEqual(2 * n);
    let from = Infinity;
    const stop = countingSignal((c) => c > from + n + n / 2);
    await expect(read(bytes, { signal: stop, onProgress: (p: Progress) => void (p.phase === "styles" && (from = stop.count)) })).rejects.toBe(stop.reason);
  });

  it("the defined-names loop consults the signal for each name, after the sheets are read", async () => {
    const n = 3000;
    const names = Array.from({ length: n }, (_, i) => `<definedName name="N${i}">Sheet1!$A$1</definedName>`).join("");
    const bytes = await build({ sheets: ["<sheetData/>"], workbookExtra: `<definedNames>${names}</definedNames>` });
    const signal = countingSignal();
    let atStyles = -1;
    await read(bytes, { signal, onProgress: (p: Progress) => void (p.phase === "styles" && (atStyles = signal.count)) });
    expect(signal.count - atStyles).toBeGreaterThanOrEqual(n);
    // Flip once the last sheet has been parsed: only the defined-names loop is left.
    let from = Infinity;
    const stop = countingSignal((c) => c > from + n / 2);
    await expect(
      read(bytes, { signal: stop, onProgress: (p: Progress) => void (p.phase === "parse" && p.sheet === "Sheet1" && from === Infinity && (from = stop.count + 50)) }),
    ).rejects.toBe(stop.reason);
  });
});
