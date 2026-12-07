import { describe, expect, it } from "vitest";
import { decodeRange, encodeCell, encodeCol, type RangeAddress } from "../../src/address";
import { toDataset } from "../../src/dataset";
import { MergeIndex, mergesCrossing, type MergeIndexCounter } from "../../src/internal/merge-index";
import { detectHeaderImpl } from "../../src/internal/import/header";
import { detectHeader } from "../../src/import";
import type { CellInput, Sheet } from "../../src/model";

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const range = (r1: number, c1: number, r2: number, c2: number): string => `${encodeCell({ row: r1, col: c1 })}:${encodeCell({ row: r2, col: c2 })}`;

describe("MergeIndex against the linear scans of 2.6.0", () => {
  it("answers covering, forEachCovered and startingAt like merges.find / merges.some / filter on 2,000 seeded merge sets", () => {
    for (let seed = 1; seed <= 2000; seed++) {
      const rand = rng(seed);
      const rows = 1 + Math.floor(rand() * 6);
      const cols = 1 + Math.floor(rand() * 10);
      const n = Math.floor(rand() * 9);
      const merges: RangeAddress[] = [];
      for (let i = 0; i < n; i++) {
        // overlaps, duplicates and single cells are all allowed
        const r1 = Math.floor(rand() * rows);
        const c1 = Math.floor(rand() * cols);
        merges.push(decodeRange(range(r1, c1, Math.min(rows + 1, r1 + Math.floor(rand() * 4)), c1 + Math.floor(rand() * 5))));
      }
      const top = Math.floor(rand() * 2);
      const bottom = top + rows - 1;
      const relevant = merges.filter((m) => m.start.row <= bottom && m.end.row >= top);
      const idx = new MergeIndex(relevant, top, bottom);
      for (let r = top; r <= bottom; r++) {
        for (let c = 0; c < cols + 6; c++) {
          const old = relevant.find((m) => r >= m.start.row && r <= m.end.row && c >= m.start.col && c <= m.end.col);
          expect(idx.covering(r, c)).toBe(old);
        }
        const from = Math.floor(rand() * 3);
        const to = from + Math.floor(rand() * cols);
        const got: number[] = [];
        idx.forEachCovered(r, from, to, (c) => got.push(c));
        const want: number[] = [];
        for (let c = from; c <= to; c++) {
          if (relevant.some((m) => r >= m.start.row && r <= m.end.row && c >= m.start.col && c <= m.end.col && (r !== m.start.row || c !== m.start.col))) want.push(c);
        }
        expect(got).toEqual(want);
        expect(idx.startingAt(r)).toEqual(relevant.filter((m) => m.start.row === r));
      }
    }
  });
});

// The 2.6.0 logic of header detection and multi-row titles, kept here to
// compare with: the merge lookups are the linear scans. detectHeader and
// toDataset must give the same result as the index-based code for every sheet.
describe("detectHeader and toDataset with merges", () => {
  function randomSheet(seed: number): Sheet<CellInput> {
    const rand = rng(seed * 7919);
    const rowsN = 2 + Math.floor(rand() * 8);
    const colsN = 1 + Math.floor(rand() * 6);
    const rows: CellInput[][] = [];
    for (let r = 0; r < rowsN; r++) {
      const row: CellInput[] = [];
      for (let c = 0; c < colsN; c++) {
        const x = rand();
        row.push(x < 0.25 ? null : x < 0.6 ? `T${r}${c}` : Math.floor(rand() * 100));
      }
      rows.push(row);
    }
    const merges: string[] = [];
    const n = Math.floor(rand() * 5);
    for (let i = 0; i < n; i++) {
      const r1 = Math.floor(rand() * rowsN);
      const c1 = Math.floor(rand() * colsN);
      merges.push(range(r1, c1, Math.min(rowsN + 3, r1 + Math.floor(rand() * 3)), c1 + Math.floor(rand() * 4)));
    }
    return { name: "S", rows, merges };
  }

  // GOLDEN_HASH is a hash of the detection and dataset results of the 2.6.0
  // code (the linear merge scans) for these seeded sheets.
  it("gives the results 2.6.0 gave for 2,000 seeded sheets", () => {
    let h = 0;
    for (let seed = 1; seed <= 2000; seed++) {
      const s = randomSheet(seed);
      const det = detectHeader(s);
      let ds: unknown;
      try {
        ds = toDataset(s as Sheet, { headerRow: det.rows[0]!, headerRows: det.rows.length });
      } catch (e) {
        ds = String(e);
      }
      const str = JSON.stringify([det, ds]);
      for (let i = 0; i < str.length; i++) h = (Math.imul(h, 31) + str.charCodeAt(i)) | 0;
    }
    expect(h).toBe(GOLDEN_HASH);
  });

  // Multi-row headers with gaps, with and without merges (group titles
  // written once over the first of their columns, as in CSV).
  it("gives the titles 2.6.0 gave for 2,000 seeded multi-row headers with gaps", () => {
    let h = 0;
    for (let seed = 1; seed <= 2000; seed++) {
      const s = randomSheet(seed + 100_000);
      if (seed % 3 === 0) delete s.merges;
      const headerRows = 2 + (seed % 3);
      let ds: unknown;
      try {
        ds = toDataset(s as Sheet, { headerRow: seed % 2, headerRows });
      } catch (e) {
        ds = String(e);
      }
      const str = JSON.stringify(ds);
      for (let i = 0; i < str.length; i++) h = (Math.imul(h, 31) + str.charCodeAt(i)) | 0;
    }
    expect(h).toBe(GOLDEN_HASH_MULTI);
  });
});

const GOLDEN_HASH = 162517036;
const GOLDEN_HASH_MULTI = 408449809;

describe("MergeIndex work", () => {
  it("stays within 4 x (cells + merges) for 25 rows x 16,384 columns with 50,000 merges", () => {
    const rows = 25;
    const cols = 16_384;
    const count = 50_000;
    const merges: RangeAddress[] = [];
    const rand = rng(42);
    for (let i = 0; i < count; i++) {
      const r = Math.floor(rand() * rows);
      const c = Math.floor(rand() * (cols - 1));
      merges.push({ start: { row: r, col: c }, end: { row: Math.min(rows - 1, r + (i % 3 === 0 ? 1 : 0)), col: Math.min(cols - 1, c + 1 + (i % 4)) } });
    }
    const counter: MergeIndexCounter = { n: 0 };
    const idx = new MergeIndex(merges, 0, rows - 1, counter);
    let covered = 0;
    for (let r = 0; r < rows; r++) {
      idx.forEachCovered(r, 0, cols - 1, () => covered++);
      idx.startingAt(r);
    }
    expect(covered).toBeGreaterThan(0);
    expect(counter.n).toBeLessThanOrEqual(4 * (rows * cols + count));
  });

  it("multi-row header titles read each cell a bounded number of times at 16,384 columns", () => {
    const cols = 16_384;
    let reads = 0;
    const upper = new Array<CellInput>(cols).fill(null);
    const lower = new Array<CellInput>(cols).fill("x");
    upper[0] = "G"; // one group title over all the empty cells to its right
    const rows = new Proxy([upper, lower, ["v"]] as CellInput[][], {
      get(t, k, rcv) {
        if (typeof k === "string" && /^\d+$/.test(k)) reads++;
        return Reflect.get(t, k, rcv);
      },
    });
    const sheet = { name: "S", rows } as unknown as Sheet;
    const res = toDataset(sheet, { headerRows: 2 });
    expect(res.columns[100]!.title).toBe("G / x");
    // 2.6.0 scanned back to the group title for every column: about cols^2 / 2 reads here.
    expect(reads).toBeLessThanOrEqual(40 * cols);
  });
});

describe("MergeIndex consults the abort check every 4,096 steps (review of 2.7.0)", () => {
  const stop = (): never => {
    throw Object.assign(new Error("stop"), { name: "AbortError" });
  };

  it("while the merges are placed in rows (constructor)", () => {
    const merges = Array.from({ length: 10_000 }, (_, i) => decodeRange(range(i, 0, i, 1)));
    const counter: MergeIndexCounter = { n: 0 };
    expect(() => new MergeIndex(merges, 0, 10_000, counter, stop)).toThrow("stop");
    expect(counter.n).toBeLessThanOrEqual(4096);
  });

  it("while a row's segments are built", () => {
    // 10,000 one-cell merges in row 0: placing them costs 10,000 steps, then building the row's segments as many again.
    const merges = Array.from({ length: 10_000 }, (_, i) => decodeRange(range(0, i, 0, i)));
    let armed = false;
    const counter: MergeIndexCounter = { n: 0 };
    const index = new MergeIndex(merges, 0, 0, counter, () => {
      if (armed) stop();
    });
    armed = true;
    const before = counter.n;
    expect(() => index.covering(0, 5)).toThrow("stop");
    // The row's merges are counted in one step before they are sorted (10,000), then the check comes within 4,096 more.
    expect(counter.n - before).toBeLessThanOrEqual(10_000 + 4096);
  });

  it("while the merge references are decoded, and through detectHeader and toDataset of importDataset", async () => {
    const refs = Array.from({ length: 10_000 }, (_, i) => range(i, 0, i, 1));
    let calls = 0;
    expect(() => mergesCrossing(refs, 0, 20_000, () => (++calls === 1 ? stop() : undefined))).toThrow("stop");
    const sheet: Sheet<CellInput> = { name: "S", rows: [["a", "b"], ["c", "d"], [1, 2]], merges: refs };
    let checks = 0;
    detectHeaderImpl(sheet, {}, () => void checks++);
    expect(checks).toBeGreaterThan(0);
    const { importDataset } = await import("../../src/import");
    const { toUint8Array } = await import("../../src/write");
    const bytes = await toUint8Array({ sheets: [{ name: "S", rows: Array.from({ length: 30 }, (_, r) => [`t${r}`, r]), merges: Array.from({ length: 12 }, (_, i) => range(i, 0, i, 1)) }] });
    let reads = 0;
    const signal = {
      get aborted(): boolean {
        return ++reads > 1_000_000;
      },
    };
    // A signal that never fires: the import completes, and the signal was consulted.
    await expect(importDataset(bytes, { signal, header: { row: 0, rows: 2 } })).resolves.toBeDefined();
    expect(reads).toBeGreaterThan(0);
  });
});
