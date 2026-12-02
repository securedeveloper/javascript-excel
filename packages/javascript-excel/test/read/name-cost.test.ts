// JSE-72 review: part-name canonicalisation must stay linear and abortable.
// Each hostile input is timed against a baseline of the same size whose names
// need no decoding, so the bounds hold on slow and fast machines alike.
import { describe, expect, it } from "vitest";
import { openZip } from "../../src/internal/zip/read";
import { read } from "../../src/read";
import { build } from "./build";

const CELL = '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const rels = (target: string) =>
  `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rS1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rX" Type="${REL}/image" Target="${target}"/></Relationships>`;

/** Limits wide enough for the big inputs here (the defaults refuse a 96 MB relationships part). */
const BIG = { maxEntryBytes: 256 * 1024 * 1024, maxRatio: 1e7 };

async function timed(bytes: Uint8Array, signal?: AbortSignal): Promise<number> {
  const t0 = performance.now();
  try {
    await read(bytes, { signal, limits: BIG });
  } catch (e) {
    if ((e as Error).message !== "stop") throw e;
  }
  return performance.now() - t0;
}

/** The faster of three runs, so one slow run (GC, a busy runner) does not decide. */
async function best(bytes: Uint8Array): Promise<number> {
  const times = [await timed(bytes), await timed(bytes), await timed(bytes)];
  return Math.min(...times);
}

// 2.4.0 read these in 33 ms and 125 ms; the PR at 46d55f2 took about 9.5 s for each.
describe("cost of decoding part names", () => {
  it("a 4 MB relationship target of invalid UTF-8 escapes costs about what a plain one does", async () => {
    const n = 1_400_000; // 4.2 MB of %E4
    const hostile = await build({ sheets: [CELL], override: { "xl/_rels/workbook.xml.rels": rels("%E4".repeat(n)) } });
    const plain = await build({ sheets: [CELL], override: { "xl/_rels/workbook.xml.rels": rels("abc".repeat(n)) } });
    const base = await best(plain);
    const t = await best(hostile);
    expect(t).toBeLessThan(5 * base + 500);
  }, 60_000);

  it("100 entries with 60 KB names of invalid UTF-8 escapes cost about what plain names do", async () => {
    const parts = (unit: string): Record<string, string> => Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`x${i}/${unit.repeat(20_000)}`, "x"]));
    const hostile = await build({ sheets: [CELL], parts: parts("%E4") });
    const plain = await build({ sheets: [CELL], parts: parts("abc") });
    const base = await best(plain);
    const t = await best(hostile);
    expect(t).toBeLessThan(5 * base + 500);
  }, 60_000);

  // Review 3: targets longer than any zip entry name (65,535 bytes) are never canonicalised.
  const manyRels = (target: string, n: number) =>
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rS1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/>${Array.from({ length: n }, (_, i) => `<Relationship Id="r${i}" Type="${REL}/image" Target="${target}"/>`).join("")}</Relationships>`;

  it("24 relationship targets of 4 MB of '%' cost about what plain ones do", async () => {
    const hostile = await build({ sheets: [CELL], override: { "xl/_rels/workbook.xml.rels": manyRels("%".repeat(4_000_000), 24) } });
    const plain = await build({ sheets: [CELL], override: { "xl/_rels/workbook.xml.rels": manyRels("a".repeat(4_000_000), 24) } });
    const base = await best(plain);
    const t = await best(hostile);
    expect(t).toBeLessThan(3 * base + 500);
    const r = await read(hostile, { limits: BIG });
    expect(r.warnings.map((w) => w.partKind)).toContain("invalidPartName");
  }, 120_000);

  it("one 16 MB target of '%': about the plain cost, and an abort lands promptly", async () => {
    const hostile = await build({ sheets: [CELL], override: { "xl/_rels/workbook.xml.rels": manyRels("%".repeat(16_000_000), 1) } });
    const plain = await build({ sheets: [CELL], override: { "xl/_rels/workbook.xml.rels": manyRels("a".repeat(16_000_000), 1) } });
    const base = await best(plain);
    expect(await best(hostile)).toBeLessThan(3 * base + 500);
    let start = 0;
    const signal = { get aborted() { return performance.now() - start > 5; }, reason: new Error("stop") } as unknown as AbortSignal;
    start = performance.now();
    const t = await timed(hostile, signal);
    expect(t).toBeLessThan(Math.max(100, base / 2));
  }, 120_000);

  it("an abort is honoured promptly while the zip's part names are indexed", async () => {
    const parts = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`x${i}/${"%E4".repeat(20_000)}`, "x"]));
    const bytes = await build({ sheets: [CELL], parts });
    // The zip's central directory is read in one synchronous step before any part (as in 2.4.0);
    // the abort must land within a few entries after it.
    let zipTime = Infinity;
    for (let k = 0; k < 3; k++) {
      const t0 = performance.now();
      openZip(bytes, { limits: { maxEntryBytes: 64 * 1024 * 1024 } });
      zipTime = Math.min(zipTime, performance.now() - t0);
    }
    const whole = await best(bytes);
    // A signal that reads as aborted from 1 ms after the start: checked inside synchronous steps too.
    // Best of three, like the times it is compared with (a single run is at the mercy of other test files).
    let t = Infinity;
    for (let k = 0; k < 3; k++) {
      let start = 0;
      const signal = {
        get aborted() {
          return performance.now() - start > 1;
        },
        reason: new Error("stop"),
      } as unknown as AbortSignal;
      start = performance.now();
      t = Math.min(t, await timed(bytes, signal));
    }
    expect(t).toBeLessThan(zipTime + Math.max(30, (whole - zipTime) / 2));
  }, 60_000);
});
