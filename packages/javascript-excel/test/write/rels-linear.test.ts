import { describe, expect, it } from "vitest";
import { Rels } from "../../src/internal/write/package";

describe("Rels.add", () => {
  it("gives sequential ids, reuses an identical relationship and does at most 2 map operations per add", () => {
    const rels = new Rels();
    const N = 100_000;
    const ids: string[] = [];
    const t0 = performance.now();
    for (let i = 0; i < N; i++) ids.push(rels.add("t", `target-${i}`));
    for (let i = 0; i < N; i++) expect(rels.add("t", `target-${i}`)).toBe(ids[i]);
    expect(performance.now() - t0).toBeLessThan(5_000);
    expect(ids[0]).toBe("rId1");
    expect(ids[N - 1]).toBe(`rId${N}`);
    expect(rels.size).toBe(N);
    expect(rels.ops).toBeLessThanOrEqual(2 * 2 * N);
  });

  it("tells type, target and external apart, and the first id wins", () => {
    const rels = new Rels();
    const a = rels.add("t", "x");
    expect(rels.add("t", "x", true)).not.toBe(a);
    expect(rels.add("u", "x")).not.toBe(a);
    expect(rels.add("t", "y")).not.toBe(a);
    expect(rels.add("t", "x")).toBe(a);
    expect(rels.add("t", "x", true)).toBe("rId2");
    expect(rels.add("t\0x", "")).toBe("rId5");
    expect(rels.add("t", "\0x")).toBe("rId6");
  });
});
