// JSE-71: inspect() checks a workbook part by part, with read()'s zip and XML
// safety, without building cells.
import { describe, expect, it } from "vitest";
import { FormatError, LimitError } from "../../src/errors";
import { inspect, read, type InspectResult } from "../../src/read";
import { build, NS } from "./build";
import { DTD, markEncrypted, numberRows, richParts, withDtd, xmlPartNames, zipParts } from "./inspect-files";

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
  return "no error";
}

describe("inspect: the result", () => {
  it("names the format, the worksheets with their cell counts and extents, and the counts of the package", async () => {
    const bytes = await zipParts(richParts());
    const r: InspectResult = await inspect(bytes);
    const { workbook } = await read(bytes);
    expect(r.format).toBe("xlsx");
    expect(r.sheets).toEqual([
      { name: "Data", index: 0, state: "visible", part: "xl/worksheets/sheet1.xml", cells: 9, dimension: "A1:C3" },
      { name: "Second", index: 1, state: "hidden", part: "xl/worksheets/sheet2.xml", cells: 8, dimension: "A1:B4" },
    ]);
    expect(r.sheets.map((s) => s.dimension)).toEqual(workbook.sheets.map((s) => s.dimension));
    expect(r.cells).toBe(17);
    expect(r.sharedStrings).toBe(3);
    expect(r.parts).toBe(richParts().size);
    // Every part was inflated once at least; rels and content types are read more than once.
    const total = [...richParts().values()].reduce((n, v) => n + (typeof v === "string" ? new TextEncoder().encode(v).length : v.length), 0);
    expect(r.inflatedBytes).toBeGreaterThanOrEqual(total);
  });

  it("reports the same UNSUPPORTED_PART warnings as read, and their part kinds", async () => {
    const bytes = await zipParts(richParts({ format: "xlsm", macrosheet: true, externalLink: true, connections: true, oleObject: true, queryTable: true }));
    const r = await inspect(bytes);
    const { warnings } = await read(bytes);
    const unsupported = warnings.filter((w) => w.code === "UNSUPPORTED_PART");
    expect(r.warnings).toEqual(unsupported);
    expect(r.partKinds).toEqual(unsupported.map((w) => w.partKind));
    expect(r.format).toBe("xlsm");
    for (const k of ["vbaProject", "externalLink", "connections", "chartsheet", "macrosheet", "drawing", "comments", "vmlDrawing", "oleObject", "queryTable"]) {
      expect(r.partKinds).toContain(k);
    }
    expect(r.warnings.every((w) => w.code === "UNSUPPORTED_PART")).toBe(true);
  });

  it("a plain workbook from the writer has no part kinds to report", async () => {
    const bytes = await build({ sheets: ['<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>'] });
    const r = await inspect(bytes);
    expect(r).toMatchObject({ format: "xlsx", partKinds: [], warnings: [], cells: 1, sharedStrings: 0 });
  });

  it("a sheet whose part is missing is listed without a part and with no cells", async () => {
    const p = richParts();
    p.delete("xl/worksheets/sheet2.xml");
    const r = await inspect(await zipParts(p));
    expect(r.sheets[1]).toEqual({ name: "Second", index: 1, state: "hidden", cells: 0 });
  });

  it("reports part kinds found after maxWarnings other warnings, as read does (UNSUPPORTED_PART is a data-loss warning)", async () => {
    // 1,500 cells with an invalid shared string index each fill the warning list before the second sheet's table.
    const cells = Array.from({ length: 1500 }, (_, i) => `<c r="A${i + 1}" t="s"><v>99</v></c>`).join("");
    const p = richParts({ rows: 1 });
    p.set("xl/worksheets/sheet1.xml", `<?xml version="1.0"?><worksheet ${NS}><sheetData><row r="1">${cells}</row></sheetData></worksheet>`);
    p.set("xl/worksheets/_rels/sheet2.xml.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/></Relationships>`);
    p.set("xl/tables/table1.xml", `<?xml version="1.0"?><table ${NS} id="1" name="T" ref="A1:B1"/>`);
    const bytes = await zipParts(p);
    const limits = { maxWarnings: 10 };
    const r = await inspect(bytes, { limits });
    const { warnings } = await read(bytes, { limits });
    expect(warnings.some((w) => w.code === "WARNINGS_TRUNCATED")).toBe(true);
    expect(r.partKinds).toContain("table");
    expect(r.warnings).toEqual(warnings.filter((w) => w.code === "UNSUPPORTED_PART"));
  });
});

describe("inspect: refuses what read refuses", () => {
  it.each(xmlPartNames(richParts()))("a DOCTYPE in %s: XML_DTD_FORBIDDEN with details.part", async (name) => {
    const p = richParts();
    p.set(name, withDtd(p.get(name) as string));
    const bytes = await zipParts(p);
    const err = await inspect(bytes).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(FormatError);
    expect((err as FormatError).code).toBe("XML_DTD_FORBIDDEN");
    expect((err as FormatError).details?.["part"]).toBe(name);
  });

  it("a DOCTYPE after 50,000 rows of a sheet is refused (every row is checked)", async () => {
    const p = richParts();
    p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}>${numberRows(50_000, 2).replace("</sheetData>", `${DTD}</sheetData>`)}</worksheet>`);
    expect(await codeOf(inspect(await zipParts(p)))).toBe("XML_DTD_FORBIDDEN");
  });

  it("a DOCTYPE in an unreferenced XML part, in a UTF-16 part and in an SVG image is refused", async () => {
    const a = richParts();
    a.set("customXml/item1.xml", withDtd('<?xml version="1.0"?><root/>'));
    expect(await codeOf(inspect(await zipParts(a)))).toBe("XML_DTD_FORBIDDEN");

    const b = richParts();
    const xml = withDtd(b.get("xl/comments1.xml") as string);
    const u16 = new Uint8Array(2 + 2 * xml.length);
    u16.set([0xfe, 0xff]);
    for (let i = 0; i < xml.length; i++) u16[3 + 2 * i] = xml.charCodeAt(i);
    b.set("xl/comments1.xml", u16);
    expect(await codeOf(inspect(await zipParts(b)))).toBe("XML_DTD_FORBIDDEN");

    const c = richParts();
    c.set("xl/media/image2.svg", '<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg/>');
    expect(await codeOf(inspect(await zipParts(c)))).toBe("XML_DTD_FORBIDDEN");
  });

  it("a DOCTYPE after the break in a broken optional part (theme, document properties) is refused, though read only warns there", async () => {
    for (const name of ["xl/theme/theme1.xml", "docProps/core.xml", "docProps/app.xml", "docProps/custom.xml"]) {
      const p = richParts();
      p.set(name, `<?xml version="1.0"?><root><a></b>${DTD}</root>`);
      const bytes = await zipParts(p);
      const { warnings } = await read(bytes);
      expect(warnings.map((w) => w.code), name).toContain("BROKEN_OPTIONAL_PART");
      const err = await inspect(bytes).then(() => undefined, (e: unknown) => e as FormatError);
      expect(err?.code, name).toBe("XML_DTD_FORBIDDEN");
      expect(err?.details?.["part"], name).toBe(name);
    }
    // Broken but without a DOCTYPE: accepted, as by read.
    const p = richParts();
    p.set("xl/theme/theme1.xml", "<a:theme><broken></a:theme>");
    await expect(inspect(await zipParts(p))).resolves.toMatchObject({ format: "xlsx" });
  });

  it("parts read does not parse are not checked for well-formedness (Excel's VML is not XML), only for a DOCTYPE", async () => {
    const r = await inspect(await zipParts(richParts()));
    expect(r.partKinds).toContain("vmlDrawing");
  });

  it("zip limits, encryption and formats: the same codes as read", async () => {
    const bytes = await zipParts(richParts());
    const cases: Array<[Uint8Array, Record<string, number>]> = [
      [bytes, { maxInputBytes: 100 }],
      [bytes, { maxEntries: 3 }],
      [bytes, { maxEntryBytes: 500 }],
      [bytes, { maxTotalBytes: 2000 }],
      [markEncrypted(bytes), {}],
      [new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]), {}],
      [new TextEncoder().encode("a,b\n1,2\n"), {}],
      [await zipParts(new Map([["a.txt", "x"]])), {}],
      [await zipParts(richParts({ format: "xlsb" })), {}],
      [bytes.subarray(0, bytes.length - 30), {}],
    ];
    for (const [b, limits] of cases) {
      const fromRead = await codeOf(read(b, { limits }));
      expect(fromRead).not.toBe("no error");
      expect(await codeOf(inspect(b, { limits }))).toBe(fromRead);
    }
  });

  it("a ratio bomb in a part read never inflates is refused", async () => {
    const p = richParts();
    p.set("xl/media/image9.png", new Uint8Array(4 * 1024 * 1024));
    const bytes = await zipParts(p);
    await expect(read(bytes, { limits: { maxRatio: 100 } })).resolves.toBeDefined();
    const err = await inspect(bytes, { limits: { maxRatio: 100 } }).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(LimitError);
    expect((err as LimitError).details?.["limit"]).toBe("maxRatio");
  });

  it("reader limits apply as in read: maxCells, maxColumns, maxSharedStrings, maxCellTextLength, maxItems, maxSheets", async () => {
    const bytes = await zipParts(richParts({ rows: 40 }));
    for (const limits of [{ maxCells: 30 }, { maxColumns: 2 }, { maxSharedStrings: 2 }, { maxCellTextLength: 4 }, { maxItems: 3 }, { maxSheets: 2 }, { maxXmlDepth: 3 }]) {
      const fromRead = await read(bytes, { limits }).then(() => undefined, (e: unknown) => e as LimitError);
      expect(fromRead, JSON.stringify(limits)).toBeInstanceOf(LimitError);
      const fromInspect = await inspect(bytes, { limits }).then(() => undefined, (e: unknown) => e as LimitError);
      expect(fromInspect).toBeInstanceOf(LimitError);
      expect(fromInspect!.details).toEqual(fromRead!.details);
    }
  });

  it("an invalid shared string index does not count as a cell, as in read", async () => {
    const p = richParts({ rows: 1 });
    p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}><sheetData><row r="1"><c r="A1" t="s"><v>2</v></c><c r="B1" t="s"><v>3</v></c></row></sheetData></worksheet>`);
    const bytes = await zipParts(p);
    const r = await inspect(bytes);
    expect(r.sheets[1]!.cells).toBe(1);
    expect(r.sheets[1]!.dimension).toBe("A1");
  });

  it("maxRows is outside the guarantee: a capped read counts cells whose shared string is missing toward maxCells (docs/api.md §5.2.1)", async () => {
    const p = richParts({ rows: 1 });
    p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}><sheetData><row r="1"><c r="A1" t="s"><v>50</v></c><c r="B1" t="s"><v>51</v></c><c r="C1" t="s"><v>52</v></c></row></sheetData></worksheet>`);
    const bytes = await zipParts(p);
    const limits = { maxCells: 10 };
    // Sheet 1 has 9 cells; the three cells of sheet 2 point past the 3-item table.
    expect(await codeOf(read(bytes, { limits }))).toBe("no error");
    expect(await codeOf(inspect(bytes, { limits }))).toBe("no error");
    expect(await codeOf(read(bytes, { limits, maxRows: 100 }))).toBe("LIMIT_EXCEEDED");
  });

  it("validates limits like read", async () => {
    const bytes = await zipParts(richParts());
    await expect(inspect(bytes, { limits: { maxCells: -1 } })).rejects.toThrow(TypeError);
    await expect(inspect("nope" as unknown as Uint8Array)).rejects.toThrow(TypeError);
  });

  it("takes an ArrayBuffer and a Blob", async () => {
    const bytes = await zipParts(richParts());
    expect((await inspect(bytes.slice().buffer)).cells).toBe(17);
    expect((await inspect(new Blob([bytes.slice()]))).cells).toBe(17);
  });
});

describe("inspect: the signal", () => {
  it("rejects with the reason when already aborted", async () => {
    const bytes = await zipParts(richParts());
    const reason = new Error("stop");
    await expect(inspect(bytes, { signal: { aborted: true, reason } })).rejects.toBe(reason);
  });

  it("is consulted within a long sheet", async () => {
    const p = richParts();
    p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}>${numberRows(60_000, 3)}</worksheet>`);
    const bytes = await zipParts(p, "store");
    const reason = new Error("stop");
    let checks = 0;
    const signal = {
      get aborted(): boolean {
        return ++checks > 40;
      },
      reason,
    };
    await expect(inspect(bytes, { signal })).rejects.toBe(reason);
  });

  it("is consulted while an unread part is scanned", async () => {
    const p = richParts();
    // A 6 MB stored drawing: scanned in slices, with the signal consulted between them.
    p.set("xl/drawings/drawing1.xml", `<?xml version="1.0"?><wsDr>${"<a/>".repeat(1_500_000)}</wsDr>`);
    const bytes = await zipParts(p, "store");
    const clean = await inspect(bytes);
    let checks = 0;
    const counter = {
      get aborted(): boolean {
        checks++;
        return false;
      },
    };
    await inspect(bytes, { signal: counter });
    const base = checks;
    expect(clean.partKinds).toContain("drawing");
    // Abort after every check that inspect made before the scan, so it fires inside it.
    let n = 0;
    const reason = new Error("stop in the scan");
    const late = {
      get aborted(): boolean {
        return ++n >= base - 3;
      },
      reason,
    };
    await expect(inspect(bytes, { signal: late })).rejects.toBe(reason);
  });
});

describe("inspect: memory does not grow with the cells", () => {
  async function file(rows: number): Promise<Uint8Array> {
    const p = richParts({ rows: 1 });
    p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}>${numberRows(rows, 10)}</worksheet>`);
    return zipParts(p);
  }

  /** Peak heap above the start while `fn` runs, sampled every millisecond (inspect and read yield every ~16 ms). */
  async function peak(fn: () => Promise<unknown>): Promise<{ peak: number; result: unknown }> {
    const gc = await exposeGc();
    gc();
    const before = process.memoryUsage().heapUsed;
    let max = before;
    const timer = setInterval(() => {
      const h = process.memoryUsage().heapUsed;
      if (h > max) max = h;
    }, 1);
    let result: unknown;
    try {
      result = await fn();
    } finally {
      clearInterval(timer);
    }
    max = Math.max(max, process.memoryUsage().heapUsed);
    return { peak: max - before, result };
  }

  it("a 1,000,000-cell sheet: inspect's peak heap is a fraction of read's, and the same as for 100,000 cells", async () => {
    const small = await file(10_000);
    const big = await file(100_000);
    const s = await peak(() => inspect(small));
    const i = await peak(() => inspect(big));
    expect((i.result as InspectResult).cells).toBe(1_000_000 + 9);
    const r = await peak(() => read(big));
    // Measured on Node 26 (Apple M2): read about 120 MB; inspect about 30 MB for either file (the young generation's garbage).
    console.log(`inspect 100k cells ${(s.peak / 1e6).toFixed(0)} MB, inspect 1M cells ${(i.peak / 1e6).toFixed(0)} MB, read 1M cells ${(r.peak / 1e6).toFixed(0)} MB (peak heap)`);
    // The young generation's size differs by Node version and machine (CI's Node 24: inspect about 55 MB for
    // either file, read 137 MB), so the bounds are relative: ten times the cells cost inspect about nothing more,
    // and read, which keeps the cells, far more.
    expect(r.peak).toBeGreaterThan(80e6);
    expect(i.peak).toBeLessThan(r.peak / 2);
    expect(i.peak).toBeLessThan(s.peak + 16e6);
  }, 60_000);
});

describe("inspect: shared-formula masters (review F1)", () => {
  /** One sheet of `n` distinct shared-formula masters of `len` characters (at least 6), none of them shared by another cell. */
  function masters(n: number, len: number): Promise<Uint8Array> {
    const unit = "SUM(A1:B2)*C3+";
    const body = unit.repeat(Math.ceil(len / unit.length)).slice(0, len);
    const rows: string[] = [];
    for (let r = 1; r <= n; r++) {
      const tail = `+${String(r).padStart(5, "0")}`;
      rows.push(`<row r="${r}"><c r="A${r}"><f t="shared" ref="A${r}:B${r}" si="${r}">${body.slice(0, Math.max(0, len - tail.length))}${tail}</f><v>1</v></c></row>`);
    }
    const p = richParts({ rows: 1 });
    p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}><sheetData>${rows.join("")}</sheetData></worksheet>`);
    return zipParts(p);
  }

  /** Peak heap above the start while `fn` runs (as in the memory test above). */
  async function peakOf(fn: () => Promise<unknown>): Promise<number> {
    const gc = await exposeGc();
    gc();
    const before = process.memoryUsage().heapUsed;
    let max = before;
    const timer = setInterval(() => {
      const h = process.memoryUsage().heapUsed;
      if (h > max) max = h;
    }, 1);
    try {
      await fn();
    } finally {
      clearInterval(timer);
    }
    return Math.max(max, process.memoryUsage().heapUsed) - before;
  }

  it("120,000 masters of 600 characters (72 MB of formula text) cost inspect about what 120,000 short masters cost", async () => {
    const long = await masters(120_000, 600);
    const short = await masters(120_000, 6);
    const s = await peakOf(() => inspect(short));
    const l = await peakOf(() => inspect(long));
    console.log(`inspect, 120,000 shared-formula masters: 6 characters ${(s / 1e6).toFixed(0)} MB, 600 characters ${(l / 1e6).toFixed(0)} MB (peak heap)`);
    // Holding the masters' text would add at least 72 MB.
    expect(l).toBeLessThan(s + 36e6);
  }, 120_000);

  it("a small maxCellTextLength (the range of a copy's length straddles it) keeps no text: 60,000 masters of 998 characters at 1,000, and of 600 at 605", async () => {
    for (const [len, limit] of [
      [998, 1000],
      [600, 605],
    ] as const) {
      // Against masters of the same structure but 100 characters, whose copies also straddle their limit (102):
      // the same records, so holding the text would show as the difference (60,000 x (len - 100) bytes, 30 to 54 MB).
      // Reachable heap and external memory, sampled after a full collection (peaksOf below): what is kept, not garbage.
      const longFile = await masters(60_000, len);
      const shortFile = await masters(60_000, 100);
      const long = await peaksOf(() => inspect(longFile, { limits: { maxCellTextLength: limit } }), true);
      const short = await peaksOf(() => inspect(shortFile, { limits: { maxCellTextLength: 102 } }), true);
      const kept = long.heap + long.external;
      const base = short.heap + short.external;
      console.log(`inspect, 60,000 straddling masters (reachable after a collection): 100 characters at 102 ${(base / 1e6).toFixed(0)} MB, ${len} at ${limit} ${(kept / 1e6).toFixed(0)} MB`);
      expect(kept).toBeLessThan(base + 12e6);
    }
  }, 180_000);

  it("the reference records a straddling master keeps count against maxItems: past it, LIMIT_EXCEEDED with details.sharedFormulaReferences", async () => {
    // 1,500 distinct relative references in a master (7,892 characters, under Excel's 8,192), 20 masters, each shared by a copy.
    const master = Array.from({ length: 1500 }, (_, k) => `A${k + 1}`).join("+");
    const rows: string[] = [];
    for (let m = 0; m < 20; m++) rows.push(`<row r="${m + 1}"><c r="B${m + 1}"><f t="shared" ref="B${m + 1}:Z${m + 1}" si="${m}">${master}</f></c><c r="Z${m + 1}"><f t="shared" si="${m}"/></c></row>`);
    const p = richParts({ rows: 1 });
    p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}><sheetData>${rows.join("")}</sheetData></worksheet>`);
    const bytes = await zipParts(p);
    // The range of a copy's length straddles this limit, so the records are kept.
    const limits = { maxCellTextLength: master.length + 2000, maxItems: 10_000 };
    await expect(read(bytes, { limits })).resolves.toBeDefined();
    const err = await inspect(bytes, { limits }).then(() => undefined, (e: LimitError) => e);
    expect(err).toBeInstanceOf(LimitError);
    expect(err!.details).toMatchObject({ limit: "maxItems", max: 10_000, part: "xl/worksheets/sheet2.xml" });
    expect(err!.details?.["sharedFormulaReferences"]).toBeGreaterThan(0);
    // Under the default maxItems the same file is accepted, as by read.
    await expect(inspect(bytes, { limits: { maxCellTextLength: master.length + 2000 } })).resolves.toBeDefined();
  });

  /** One sheet of `n` cells, each a shared-formula master of its own `si` (the review's reproducer) or, with `plain`, an ordinary formula. */
  function distinctMasters(n: number, plain = false): Promise<Uint8Array> {
    const rows: string[] = [];
    for (let r = 1; r <= n; r++) rows.push(`<row r="${r}"><c r="A${r}"><f${plain ? "" : ` t="shared" si="${r}" ref="A1"`}>1</f></c></row>`);
    const p = richParts({ rows: 1 });
    p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}><sheetData>${rows.join("")}</sheetData></worksheet>`);
    return zipParts(p);
  }

  it("review 3: every live master counts against maxItems; 400,000 masters of their own si cost what 400,000 ordinary formulas cost", async () => {
    const limits = { maxCells: 1_000_000, maxItems: 100_000, maxCellTextLength: 1000 };
    const shared = await distinctMasters(400_000);
    const plain = await distinctMasters(400_000, true);
    const base = await peakOf(() => inspect(plain, { limits }));
    let err: LimitError | undefined;
    const tight = await peakOf(() => inspect(shared, { limits }).catch((e: LimitError) => (err = e)));
    console.log(`inspect, 400,000 formula cells: ordinary ${(base / 1e6).toFixed(0)} MB, each a master of its own si ${(tight / 1e6).toFixed(0)} MB (peak heap)`);
    expect(err).toBeInstanceOf(LimitError);
    expect(err!.details).toMatchObject({ limit: "maxItems", max: 100_000, part: "xl/worksheets/sheet2.xml" });
    expect(err!.details?.["sharedFormulaMasters"]).toBeGreaterThan(90_000);
    // Until the limit trips, 100,000 live masters cost a few hundred bytes each (their numbers, the si map).
    expect(tight).toBeLessThan(base + 32e6);
    // read accepts the file: the masters are its cells.
    await expect(read(shared, { limits })).resolves.toBeDefined();
  }, 180_000);

  it("review 3: a realistic sheet (50,000 rows x 10 shared-formula columns) passes under the default limits and maxItems 100,000, as read", async () => {
    const rows: string[] = [];
    for (let r = 1; r <= 50_000; r++) {
      let row = `<row r="${r}">`;
      for (let c = 0; c < 10; c++) {
        const col = String.fromCharCode(66 + c);
        row += r === 1 ? `<c r="${col}1"><f t="shared" ref="${col}1:${col}50000" si="${c}">A1*${c + 2}</f><v>1</v></c>` : `<c r="${col}${r}"><f t="shared" si="${c}"/><v>${r}</v></c>`;
      }
      rows.push(`${row}</row>`);
    }
    const p = richParts({ rows: 1 });
    p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}><sheetData>${rows.join("")}</sheetData></worksheet>`);
    const bytes = await zipParts(p);
    for (const limits of [undefined, { maxItems: 100_000 }]) {
      const r = await read(bytes, limits ? { limits } : {});
      const i = await inspect(bytes, limits ? { limits } : {});
      expect(i.sheets[1]!.cells).toBe(500_000);
      expect(i.sheets[1]!.dimension).toBe(r.workbook.sheets[1]!.dimension);
    }
  }, 120_000);

  it("review 3: masters without copies cost inspect about what they cost read (time ratio); past 8 Mi characters pending, about three times", async () => {
    const time = async (fn: () => Promise<unknown>): Promise<number> => {
      const t0 = performance.now();
      await fn();
      return performance.now() - t0;
    };
    // 6,000 x 998 characters stay under the pending-text budget; 30,000 x 998 go past it.
    for (const [n, bound] of [
      [6_000, 2],
      [30_000, 6],
    ] as const) {
      const file = await masters(n, 998);
      await read(file); // warm up
      for (const limits of [undefined, { maxCellTextLength: 1000 }]) {
        const o = limits ? { limits } : {};
        // Best of five: shared CI runners are noisy (Node 24 once took 109 ms against read's 62 for the same work).
        let r = Infinity;
        let i = Infinity;
        for (let k = 0; k < 5; k++) {
          r = Math.min(r, await time(() => read(file, o)));
          i = Math.min(i, await time(() => inspect(file, o)));
        }
        console.log(`${n} masters of 998 characters ${JSON.stringify(limits ?? {})}: read ${r.toFixed(0)} ms, inspect ${i.toFixed(0)} ms`);
        expect(i).toBeLessThan(bound * r);
      }
    }
  }, 300_000);

  it("review 3: redefining one si many times releases the replaced master's reference records", async () => {
    const master = Array.from({ length: 1500 }, (_, k) => `A${k + 1}`).join("+");
    const rows: string[] = [];
    for (let m = 1; m <= 80; m++) rows.push(`<row r="${m}"><c r="B${m}"><f t="shared" ref="B${m}:Z${m}" si="0">${master}</f></c></row>`);
    rows.push(`<row r="81"><c r="Z81"><f t="shared" si="0"/></c></row>`);
    const p = richParts({ rows: 1 });
    p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}><sheetData>${rows.join("")}</sheetData></worksheet>`);
    const bytes = await zipParts(p);
    // 1,501 records each: one live master fits 100,000; eighty counted together would not.
    const limits = { maxCellTextLength: master.length + 2000, maxItems: 100_000 };
    await expect(read(bytes, { limits })).resolves.toBeDefined();
    await expect(inspect(bytes, { limits })).resolves.toMatchObject({ format: "xlsx" });
  });

  /**
   * Peak heap and peak memory outside it (external, array buffers) above the start while `fn` runs. With
   * `retained`, a full collection runs before every sample (every 20 ms), so only what is still reachable
   * counts, not garbage the collector has yet to free (how much of that waits differs by Node version).
   */
  async function peaksOf(fn: () => Promise<unknown>, retained = false): Promise<{ heap: number; external: number }> {
    const gc = await exposeGc();
    gc();
    const before = process.memoryUsage();
    let heap = before.heapUsed;
    let external = before.external + before.arrayBuffers;
    const sample = (): void => {
      if (retained) gc();
      const m = process.memoryUsage();
      if (m.heapUsed > heap) heap = m.heapUsed;
      if (m.external + m.arrayBuffers > external) external = m.external + m.arrayBuffers;
    };
    const timer = setInterval(sample, retained ? 20 : 1);
    try {
      await fn();
    } finally {
      clearInterval(timer);
    }
    sample();
    return { heap: heap - before.heapUsed, external: external - before.external - before.arrayBuffers };
  }

  /** `rows` rows of a master in B (si 0, redefined on every row unless `once`) and a copy of it in C. */
  function redefined(rows: number, formula: string, once = false): Promise<Uint8Array> {
    const out: string[] = [];
    for (let r = 1; r <= rows; r++) {
      const master = !once || r === 1 ? `<c r="B${r}"><f t="shared" ref="B${r}" si="0">${formula}</f></c>` : "";
      out.push(`<row r="${r}">${master}<c r="C${r}"><f t="shared" si="0"/></c></row>`);
    }
    const p = richParts({ rows: 1 });
    p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}><sheetData>${out.join("")}</sheetData></worksheet>`);
    return zipParts(p);
  }

  it("review 4: a master redefined on every row, each followed by a copy, keeps nothing per redefinition (heap and external memory)", async () => {
    const formula = Array.from({ length: 200 }, (_, k) => `A${k + 1}`).join("+");
    const limits = { maxCellTextLength: 1000, maxItems: 100_000 };
    const many = await redefined(50_000, formula);
    const one = await redefined(50_000, formula, true);
    await expect(read(many, { limits })).resolves.toBeDefined();
    const base = await peaksOf(() => inspect(one, { limits }), true);
    const storm = await peaksOf(() => inspect(many, { limits }), true);
    console.log(`inspect, 50,000 copies (reachable after a collection): one master heap ${(base.heap / 1e6).toFixed(0)} MB external ${(base.external / 1e6).toFixed(0)} MB; redefined before each copy heap ${(storm.heap / 1e6).toFixed(0)} MB external ${(storm.external / 1e6).toFixed(0)} MB`);
    // Reachable memory, sampled after a full collection. Before the fix: about 250 MB external at 50,000 rows.
    expect(storm.heap).toBeLessThan(base.heap + 16e6);
    expect(storm.external).toBeLessThan(base.external + 16e6);
  }, 180_000);

  it("review 4: 300,000 redefinitions of one si with a short master cost what 300,000 ordinary formulas cost", async () => {
    const rows: string[] = [];
    const plain: string[] = [];
    for (let r = 1; r <= 300_000; r++) {
      rows.push(`<row r="${r}"><c r="B${r}"><f t="shared" ref="B${r}" si="0">A1</f></c></row>`);
      plain.push(`<row r="${r}"><c r="B${r}"><f>A1</f></c></row>`);
    }
    const file = (body: string[]) => {
      const p = richParts({ rows: 1 });
      p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}><sheetData>${body.join("")}</sheetData></worksheet>`);
      return zipParts(p);
    };
    const storm = await file(rows);
    const ordinary = await file(plain);
    const base = await peaksOf(() => inspect(ordinary));
    const many = await peaksOf(() => inspect(storm));
    console.log(`inspect, 300,000 formulas: ordinary heap ${(base.heap / 1e6).toFixed(0)} MB; one si redefined heap ${(many.heap / 1e6).toFixed(0)} MB`);
    expect(many.heap).toBeLessThan(base.heap + 16e6);
  }, 180_000);

  it("whether a shared copy resolves (and so whether a value-less cell counts) is decided as read decides it, for every maxCellTextLength", async () => {
    // A master in C3 shared down and across; copies near the sheet's edges grow longer (XFD1048576 vs A1).
    const master = Array.from({ length: 40 }, (_, k) => `A${k + 1}`).join("+");
    const cells = [`<c r="C3"><f t="shared" ref="C3:XFD1048576" si="0">${master}</f></c>`];
    for (const ref of ["D3", "C4", "AA30", "ZZ999", "AAA9999", "XFA1048000", "B2"]) cells.push(`<c r="${ref}"><f t="shared" si="0"/></c>`);
    const p = richParts({ rows: 1 });
    p.set("xl/worksheets/sheet2.xml", `<?xml version="1.0"?><worksheet ${NS}><sheetData><row r="1">${cells.join("")}</row></sheetData></worksheet>`);
    const bytes = await zipParts(p);
    for (const maxCellTextLength of [master.length - 1, master.length, 150, 170, 200, 260, 300, 400, 1_000_000]) {
      for (const maxCells of [12, 14, 100]) {
        const limits = { maxCellTextLength, maxCells };
        const r = await read(bytes, { limits }).then((x) => ({ sheet: x.workbook.sheets[1]!.dimension, n: x.workbook.sheets[1]!.rows.flat().filter((c) => c && (c.formula !== undefined || c.value !== undefined)).length }), (e: { code: string; details: unknown }) => ({ code: e.code, details: e.details }));
        const i = await inspect(bytes, { limits }).then((x) => ({ sheet: x.sheets[1]!.dimension, n: x.sheets[1]!.cells }), (e: { code: string; details: unknown }) => ({ code: e.code, details: e.details }));
        expect(i, JSON.stringify(limits)).toEqual(r);
      }
    }
  });
});

/** `global.gc`, made available at run time if node was not started with --expose-gc. */
async function exposeGc(): Promise<() => void> {
  const g = globalThis as { gc?: () => void };
  if (typeof g.gc === "function") return g.gc;
  const v8 = await import("node:v8");
  const vm = await import("node:vm");
  v8.setFlagsFromString("--expose-gc");
  return vm.runInNewContext("gc") as () => void;
}
