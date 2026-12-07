import { describe, expect, it, vi } from "vitest";

// Counts every read of a decoded merge range (and its start/end cells) made
// by the code under test, whatever its structure: a per-cell scan of the
// merges reads them millions of times, an index reads each about log(merges) times (its sort), hence the factor 64. The
// trap throws past the limit, so a quadratic implementation fails fast.
const work = vi.hoisted(() => ({ n: 0, limit: Infinity }));

vi.mock("../../src/address", async (importActual) => {
  const actual = await importActual<typeof import("../../src/address")>();
  const count = <T extends object>(o: T): T =>
    new Proxy(o, {
      get(t, k, rcv) {
        if (++work.n > work.limit) throw new Error(`merge work exceeded ${work.limit}`);
        const v = Reflect.get(t, k, rcv);
        return typeof v === "object" && v !== null ? count(v) : v;
      },
    });
  return { ...actual, decodeRange: (ref: string) => count(actual.decodeRange(ref)) };
});

import { encodeCol } from "../../src/address";
import { toDataset } from "../../src/dataset";
import { detectHeader } from "../../src/import";
import type { CellInput, Sheet } from "../../src/model";

function manyMerges(count: number, rows: number, cols: number): string[] {
  const merges: string[] = [];
  for (let i = 0; i < count; i++) {
    const r = i % rows;
    const c = (i * 7) % (cols - 8);
    merges.push(`${encodeCol(c)}${r + 1}:${encodeCol(c + 1 + (i % 4))}${r + 1}`);
  }
  return merges;
}

describe("merge reads in import code", () => {
  it("detectHeader: 25 rows x 16,384 columns with 50,000 merges reads merges <= 64 x (cells + merges) times", () => {
    const rows: CellInput[][] = [];
    for (let r = 0; r < 25; r++) rows.push(new Array<CellInput>(16_384).fill(null));
    rows[0]![0] = "h";
    const sheet = { name: "S", rows, merges: manyMerges(50_000, 25, 16_384), dimension: "A1:XFD25" } as Sheet<CellInput>;
    work.n = 0;
    work.limit = 64 * (25 * 16_384 + 50_000);
    expect(detectHeader(sheet).rows).toEqual([0]);
    expect(work.n).toBeLessThanOrEqual(work.limit);
  });

  it("toDataset: a 3-row header over 2,000 columns with 50,000 merges reads merges <= 64 x (cells + merges) times", () => {
    const cols = 2_000;
    const rows: CellInput[][] = [];
    for (let r = 0; r < 3; r++) rows.push(new Array<CellInput>(cols).fill(r === 2 ? 1 : `h${r}`));
    const sheet = { name: "S", rows, merges: manyMerges(50_000, 3, cols) } as Sheet<CellInput>;
    work.n = 0;
    work.limit = 64 * (3 * cols + 50_000);
    expect(toDataset(sheet as Sheet, { headerRows: 3 }).columns.length).toBe(cols);
    expect(work.n).toBeLessThanOrEqual(work.limit);
  });
});
