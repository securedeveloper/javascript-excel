// JSE-63: ReadLimits.maxTotalTextLength, a per-call budget for repeated text. A string's first
// use is free; each further use is charged its length: a shared-string reference after the
// first, a header key in each data row after the first, a hyperlink target per link after the
// first (and, in the worker client, each copy the result posts; test/worker/total-text.test.ts).
import { describe, expect, it } from "vitest";
import { readCsv } from "../../src/csv";
import { LimitError } from "../../src/errors";
import { importDataset } from "../../src/import";
import { DEFAULT_READ_LIMITS, read } from "../../src/read";
import { toDatasetDetailed } from "../../src/dataset";
import { chargeCopies, ChunkedSet, TextBudget } from "../../src/internal/text-budget";
import { build } from "./build";

const MI = 1_048_576;

/** Shared string 0 used by `k` cells in column A of rows from..from+k-1. */
function sharedCells(k: number, opts: { from?: number } = {}): string {
  const from = opts.from ?? 1;
  const rows: string[] = [];
  for (let r = from; r < from + k; r++) rows.push(`<row r="${r}"><c r="A${r}" t="s"><v>0</v></c></row>`);
  return `<sheetData>${rows.join("")}</sheetData>`;
}

/** A header row of `n` cells all pointing at shared string 0, and one data row. */
function wideHeader(text: string, n: number): Promise<Uint8Array> {
  const head: string[] = [];
  const data: string[] = [];
  for (let c = 0; c < n; c++) {
    const col = colName(c);
    head.push(`<c r="${col}1" t="s"><v>0</v></c>`);
    data.push(`<c r="${col}2"><v>${c}</v></c>`);
  }
  return build({ sheets: [`<sheetData><row r="1">${head.join("")}</row><row r="2">${data.join("")}</row></sheetData>`], sharedStrings: [text] });
}

function colName(c: number): string {
  let s = "";
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** `m` hyperlinks on A1..Am through relationship rId1 (target `target`), plus `distinct` links with their own targets. */
function hyperlinks(target: string, m: number, opts: { location?: string; distinct?: number } = {}): Promise<Uint8Array> {
  const links: string[] = [];
  const rows: string[] = [];
  const distinct = opts.distinct ?? 0;
  for (let i = 1; i <= m + distinct; i++) {
    rows.push(`<row r="${i}"><c r="A${i}"><v>${i}</v></c></row>`);
    const id = i <= m ? "rId1" : `rX${i}`;
    links.push(`<hyperlink ref="A${i}" r:id="${id}"${opts.location !== undefined ? ` location="${opts.location}"` : ""}/>`);
  }
  const rels: Array<[string, string, string, boolean?]> = [["rId1", "hyperlink", target, true]];
  for (let i = m + 1; i <= m + distinct; i++) rels.push([`rX${i}`, "hyperlink", `https://example.com/${i}`, true]);
  return build({ sheets: [`<sheetData>${rows.join("")}</sheetData><hyperlinks>${links.join("")}</hyperlinks>`], sheetRels: { 0: rels } });
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

/** Passes at `charge` and refuses at `charge - 1` with value `charge` (the last charge is the one that crosses). */
async function exactCharge(run: (max: number) => Promise<unknown>, charge: number): Promise<void> {
  await expect(run(charge)).resolves.toBeDefined();
  const err = await rejection(run(charge - 1));
  expect(err).toBeInstanceOf(LimitError);
  expect(err).toMatchObject({ code: "LIMIT_EXCEEDED", details: { limit: "maxTotalTextLength", value: charge, max: charge - 1 } });
}

const limit = { code: "LIMIT_EXCEEDED", details: { limit: "maxTotalTextLength", max: 256 * MI } };

describe("maxTotalTextLength: option and default", () => {
  it("defaults to 256 Mi characters", () => {
    expect(DEFAULT_READ_LIMITS.maxTotalTextLength).toBe(256 * MI);
  });

  it("must be a positive number; Infinity turns it off", async () => {
    const bytes = await build({ sheets: [sharedCells(3)], sharedStrings: ["x"] });
    for (const bad of [0, -1, Number.NaN, "5" as unknown as number, null as unknown as number]) {
      await expect(read(bytes, { limits: { maxTotalTextLength: bad } })).rejects.toThrow(new TypeError("limits.maxTotalTextLength must be a positive number"));
      await expect(importDataset(bytes, { limits: { maxTotalTextLength: bad } })).rejects.toThrow(new TypeError("limits.maxTotalTextLength must be a positive number"));
      await expect(importDataset("a\n1", { limits: { maxTotalTextLength: bad } })).rejects.toThrow(new TypeError("limits.maxTotalTextLength must be a positive number"));
      await expect(readCsv("a\n1", { maxTotalTextLength: bad })).rejects.toThrow(new TypeError("maxTotalTextLength must be a positive number"));
    }
    await expect(read(bytes, { limits: { maxTotalTextLength: Number.POSITIVE_INFINITY } })).resolves.toBeDefined();
    await expect(readCsv("a\n1", { maxTotalTextLength: Number.POSITIVE_INFINITY })).resolves.toBeDefined();
  });
});

describe("maxTotalTextLength: the ticket's reproducers refuse at the defaults (JSE-63)", () => {
  it("a 1,000-cell header on one 1 Mi shared string: read and importDataset refuse fast", { timeout: 60_000 }, async () => {
    const bytes = await wideHeader("S".repeat(MI), 1000);
    const t0 = performance.now();
    await expect(read(bytes)).rejects.toMatchObject(limit);
    await expect(importDataset(bytes)).rejects.toMatchObject(limit);
    // 2.6.0: importDataset took 76 s and 1 GB; refused after 257 cells now. Generous bound for a loaded machine.
    expect(performance.now() - t0).toBeLessThan(10_000);
  });

  it("the 300-column variant refuses too (299 Mi of repeats)", { timeout: 60_000 }, async () => {
    await expect(importDataset(await wideHeader("S".repeat(MI), 300))).rejects.toMatchObject(limit);
  });

  it("with Infinity the read is as before: every header cell holds the one string", { timeout: 60_000 }, async () => {
    const text = "S".repeat(MI);
    const { workbook } = await read(await wideHeader(text, 1000), { limits: { maxTotalTextLength: Number.POSITIVE_INFINITY } });
    const row = workbook.sheets[0]!.rows[0]!;
    expect(row).toHaveLength(1000);
    expect(row.every((c) => c!.type === "string" && c!.value === text)).toBe(true);
  });

  it("one 15 M-character relationship target behind 10,000 hyperlinks: read refuses; with Infinity it is as before", { timeout: 120_000 }, async () => {
    // Varied characters, so the rels part stays under maxRatio.
    let seed = 1;
    const chars = new Array<string>(15_000_000 - 20);
    for (let i = 0; i < chars.length; i++) {
      seed = (seed * 1_103_515_245 + 12_345) >>> 0;
      chars[i] = String.fromCharCode(97 + (seed >>> 16) % 26);
    }
    const target = `https://example.com/${chars.join("")}`;
    const bytes = await hyperlinks(target, 10_000);
    await expect(read(bytes)).rejects.toMatchObject(limit);
    const { workbook } = await read(bytes, { limits: { maxTotalTextLength: Number.POSITIVE_INFINITY } });
    const rows = workbook.sheets[0]!.rows;
    expect(rows).toHaveLength(10_000);
    expect(rows.every((r) => (r![0]!.hyperlink as { target?: string } | undefined)?.target === target)).toBe(true);
  });
});

describe("maxTotalTextLength: the charge model is exact", () => {
  it("a shared string of length L used by k cells charges (k - 1) * L", async () => {
    const L = 1000;
    const bytes = await build({ sheets: [sharedCells(5)], sharedStrings: ["x".repeat(L), "other"] });
    await exactCharge((max) => read(bytes, { limits: { maxTotalTextLength: max } }), 4 * L);
  });

  it("the deferred path (maxRows) is charged the same as the eager one", async () => {
    const L = 1000;
    const bytes = await build({ sheets: [sharedCells(5)], sharedStrings: ["x".repeat(L), "other"] });
    await exactCharge((max) => read(bytes, { maxRows: 100, limits: { maxTotalTextLength: max } }), 4 * L);
    // Rows past maxRows take no string and are not charged.
    await exactCharge((max) => read(bytes, { maxRows: 3, limits: { maxTotalTextLength: max } }), 2 * L);
  });

  it("the first use is free once per read, across sheets", async () => {
    const L = 700;
    const bytes = await build({ sheets: [sharedCells(2), sharedCells(3)], sharedStrings: ["y".repeat(L)] });
    await exactCharge((max) => read(bytes, { limits: { maxTotalTextLength: max } }), 4 * L);
    await exactCharge((max) => read(bytes, { maxRows: 10, limits: { maxTotalTextLength: max } }), 4 * L);
    // Only the second sheet read: its first cell is the first use.
    await exactCharge((max) => read(bytes, { sheets: [1], limits: { maxTotalTextLength: max } }), 2 * L);
  });

  it("rich-text shared strings are charged their text length, with runs and plain", async () => {
    const sst = '<si><r><t>ab</t></r><r><rPr><b/></rPr><t xml:space="preserve">cde  </t></r></si>';
    const bytes = await build({ sheets: [sharedCells(3)], sharedStrings: sst });
    await exactCharge((max) => read(bytes, { limits: { maxTotalTextLength: max } }), 2 * 7);
    await exactCharge((max) => read(bytes, { richText: "plain", limits: { maxTotalTextLength: max } }), 2 * 7);
    await exactCharge((max) => read(bytes, { maxRows: 5, limits: { maxTotalTextLength: max } }), 2 * 7);
  });

  it("inline strings, distinct shared strings and missing indexes charge nothing", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>same text</t></is></c><c r="B${i + 1}" t="s"><v>${i}</v></c><c r="C${i + 1}" t="s"><v>999</v></c></row>`);
    const bytes = await build({ sheets: [`<sheetData>${rows.join("")}</sheetData>`], sharedStrings: Array.from({ length: 20 }, (_, i) => `s${i}`) });
    await expect(read(bytes, { limits: { maxTotalTextLength: 1 } })).resolves.toBeDefined();
    await expect(read(bytes, { maxRows: 50, limits: { maxTotalTextLength: 1 } })).resolves.toBeDefined();
  });

  it("a hyperlink target of length L used by m links charges (m - 1) * L, with or without a location", async () => {
    const target = "https://example.com/" + "p".repeat(80);
    const L = target.length;
    await exactCharge(async (max) => read(await hyperlinks(target, 4, { distinct: 3 }), { limits: { maxTotalTextLength: max } }), 3 * L);
    await exactCharge(async (max) => read(await hyperlinks(target, 4, { location: "Sheet1!A1" }), { limits: { maxTotalTextLength: max } }), 3 * L);
    await expect(read(await hyperlinks(target, 1, { distinct: 5 }), { limits: { maxTotalTextLength: 1 } })).resolves.toBeDefined();
  });

  it("dataset keys: a deduplicated key is charged its length once; per data row only a key's length past 256 (CSV)", async () => {
    // Ordinary titles, even repeated in every row, cost nothing.
    const plain = "abc,de\n1,2\n3,4\n5,6\n";
    await expect(importDataset(plain, { limits: { maxTotalTextLength: 1 } })).resolves.toBeDefined();
    // Two 300-character titles that are equal (the second key is title_2, 302 characters) and a short one, over 3 rows:
    // 302 for building title_2, then 2 rows x ((300 - 256) + (302 - 256)).
    const t = "t".repeat(300);
    const csv = `${t},${t},ab\n1,2,3\n4,5,6\n7,8,9\n`;
    await exactCharge((max) => importDataset(csv, { limits: { maxTotalTextLength: max } }), 302 + 2 * (44 + 46));
    // Short duplicates: a,a_2,a_3 over 3 rows charge only the two built keys.
    await exactCharge((max) => importDataset("a,a,a\n1,2,3\n4,5,6\n7,8,9\n", { limits: { maxTotalTextLength: max } }), 3 + 3);
    // readCsv itself takes every field from the text once.
    await expect(readCsv(csv, { maxTotalTextLength: 1 })).resolves.toBeDefined();
  });

  it("the dataset alone refuses the 1,000-title reproducer (titles that are one 1 Mi string, not shared strings)", () => {
    const text = "S".repeat(MI);
    const header = Array.from({ length: 1000 }, () => ({ type: "string" as const, value: text }));
    const data = Array.from({ length: 1000 }, (_, i) => ({ type: "number" as const, value: i }));
    const sheet = { name: "S", rows: [header, data] };
    const budget = new TextBudget(DEFAULT_READ_LIMITS.maxTotalTextLength);
    const t0 = performance.now();
    expect(() => toDatasetDetailed(sheet, {}, { maxCells: DEFAULT_READ_LIMITS.maxCells, text: budget })).toThrow(expect.objectContaining({ details: expect.objectContaining({ limit: "maxTotalTextLength" }) }));
    // Refused while the keys are built: about 256 of the 999 copies.
    expect(budget.used).toBeGreaterThan(256 * MI);
    expect(budget.used).toBeLessThan(258 * MI);
    expect(performance.now() - t0).toBeLessThan(10_000);
  });

  it("an xlsx import charges the read and the keys against one budget", async () => {
    const L = 50;
    // Two equal 300-character inline titles (keys t and t_2), then 6 data rows that all use shared string 0 (length L).
    const t = "t".repeat(300);
    const rows = [`<row r="1"><c r="A1" t="inlineStr"><is><t>${t}</t></is></c><c r="B1" t="inlineStr"><is><t>${t}</t></is></c></row>`];
    for (let r = 2; r <= 7; r++) rows.push(`<row r="${r}"><c r="A${r}" t="s"><v>0</v></c></row>`);
    // The read: 5 repeats of the shared string. The dataset: t_2 built (302), then 5 rows x (44 + 46).
    const charge = 5 * L + 302 + 5 * (44 + 46);
    const bytes = await build({ sheets: [`<sheetData>${rows.join("")}</sheetData>`], sharedStrings: ["v".repeat(L)] });
    await exactCharge((max) => importDataset(bytes, { header: 0, limits: { maxTotalTextLength: max } }), charge);
    // The deferred read (maxRows) charges the same.
    await exactCharge((max) => importDataset(bytes, { header: 0, maxRows: 10, limits: { maxTotalTextLength: max } }), charge);
  });

  it("a realistic shape (10 text columns, half distinct, half from a 50-value list) charges only its category repeats", { timeout: 60_000 }, async () => {
    // The 1,000,000-row size of this shape is measured outside the suite (docs/api.md §5.2); here 2,000
    // rows check the formula: each category value after its first cell (the short keys add nothing).
    const head = ["Customer name", "Email", "Street", "Order ID", "Note", "Status", "Region", "Segment", "Channel", "Product line"];
    const cats = Array.from({ length: 50 }, (_, i) => `Category ${i} ${"x".repeat(i % 7)}`);
    const sst: string[] = [];
    const index = new Map<string, number>();
    const at = (t: string): number => {
      let i = index.get(t);
      if (i === undefined) index.set(t, (i = sst.push(t) - 1));
      return i;
    };
    const rows = [head.map(at)];
    const n = 2000;
    let expected = 0;
    const used = new Set<string>();
    for (let r = 0; r < n; r++) {
      const cells = [`Customer ${r}`, `user${r}@example.com`, `${r} Main Street`, `ORD-${r}`, `note ${r}`].map(at);
      for (let c = 0; c < 5; c++) {
        const t = cats[(r * 7 + c * 13) % 50]!;
        if (used.has(t)) expected += t.length;
        else used.add(t);
        cells.push(at(t));
      }
      rows.push(cells);
    }
    const xml = rows.map((cells) => `<row>${cells.map((i) => `<c t="s"><v>${i}</v></c>`).join("")}</row>`).join("");
    const bytes = await build({ sheets: [`<sheetData>${xml}</sheetData>`], sharedStrings: sst });
    await exactCharge((max) => read(bytes, { limits: { maxTotalTextLength: max } }), expected);
    // Distinct titles of ordinary length: the keys add nothing.
    await exactCharge((max) => importDataset(bytes, { header: 0, limits: { maxTotalTextLength: max } }), expected);
  });

  it("multi-row titles: a joined title is a new string, charged its full length as each column's title is built", async () => {
    // CSV: "Q1" filled from the left over Jan, Feb, Mar gives "Q1 / Jan", … (8 characters each).
    const csv = "Q1,,\nJan,Feb,Mar\n1,2,3\n4,5,6\n";
    await exactCharge((max) => importDataset(csv, { header: { row: 0, rows: 2 }, limits: { maxTotalTextLength: max } }), 3 * 8);
    // xlsx: "Group" merged over A1:C1 above a, b, c; column D has only its own text (one part, not charged).
    const xml =
      '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Group</t></is></c></row>' +
      '<row r="2"><c r="A2" t="inlineStr"><is><t>a</t></is></c><c r="B2" t="inlineStr"><is><t>b</t></is></c><c r="C2" t="inlineStr"><is><t>c</t></is></c><c r="D2" t="inlineStr"><is><t>d</t></is></c></row>' +
      '<row r="3"><c r="A3"><v>1</v></c><c r="D3"><v>2</v></c></row></sheetData><mergeCells count="1"><mergeCell ref="A1:C1"/></mergeCells>';
    const bytes = await build({ sheets: [xml] });
    await exactCharge((max) => importDataset(bytes, { header: { row: 0, rows: 2 }, limits: { maxTotalTextLength: max } }), 3 * "Group / a".length);
  });

  it("multi-row titles: a 1 Mi title merged over 1,000 columns is refused while the titles are built (review probe)", { timeout: 60_000 }, async () => {
    const n = 1000;
    const big = "S".repeat(MI - 10);
    const r2: string[] = [];
    const r3: string[] = [];
    for (let c = 0; c < n; c++) {
      r2.push(`<c r="${colName(c)}2" t="inlineStr"><is><t>c${c}</t></is></c>`);
      r3.push(`<c r="${colName(c)}3"><v>${c}</v></c>`);
    }
    const xml = `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${big}</t></is></c></row><row r="2">${r2.join("")}</row><row r="3">${r3.join("")}</row></sheetData><mergeCells count="1"><mergeCell ref="A1:${colName(n - 1)}1"/></mergeCells>`;
    const bytes = await build({ sheets: [xml] });
    const t0 = performance.now();
    // 2.6.0 and the first cut of this budget: accepted, 1,048,572,890 key characters, 59 s, +1 GB.
    const err = await rejection(importDataset(bytes, { header: { row: 0, rows: 2 } }));
    expect(err).toMatchObject(limit);
    // Refused at the 257th title: the value is at most one title past the budget.
    expect((err as LimitError).details!["value"]).toBeLessThan(256 * MI + MI);
    expect(performance.now() - t0).toBeLessThan(10_000);
  });
});

describe("chargeCopies (the worker's walk)", () => {
  it("charges each repeated value once per extra reference, across Set chunks", () => {
    const shared = { richText: [{ text: "r".repeat(10) }] };
    const root = Array.from({ length: 50 }, (_, i) => ({ type: "string", value: `v${i % 5}`, rich: shared, own: {} }));
    const byChunk = (chunk: number): number => {
      const b = new TextBudget(Number.MAX_SAFE_INTEGER);
      chargeCopies(root, b, undefined, chunk);
      return b.used;
    };
    // "string" 49 times more (6 each), v0..v4 45 times more (2 each); the shared object is walked once.
    const expected = 49 * 6 + 45 * 2;
    expect(byChunk(1 << 23)).toBe(expected);
    expect(byChunk(7)).toBe(expected);
    expect(byChunk(1)).toBe(expected);
  });

  it("walks more than 2^24 objects (V8's cap on one Set) without a RangeError", { timeout: 300_000 }, () => {
    const n = (1 << 24) + 1000;
    const root = new Array<object>(n);
    for (let i = 0; i < n; i++) root[i] = {};
    const b = new TextBudget(256 * MI);
    expect(() => chargeCopies(root, b)).not.toThrow();
    expect(b.used).toBe(0);
  });

  it("ChunkedSet holds more than one chunk", () => {
    const set = new ChunkedSet<number>(3);
    for (let i = 0; i < 10; i++) set.add(i);
    expect(set.size).toBe(10);
    for (let i = 0; i < 10; i++) expect(set.has(i)).toBe(true);
    expect(set.has(10)).toBe(false);
  });
});
