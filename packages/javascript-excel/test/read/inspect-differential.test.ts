// JSE-71: inspect refuses everything read refuses, under the same limits, and
// reports every part kind read reports. Checked over the repository's
// fixtures, the conformance corpus and generated hostile files, under the
// default limits, a tight set and each hostile file's own limits.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isExcelError, toUint8Array } from "../../src/index";
import { inspect, read, type ReadLimits } from "../../src/read";
import { ALL } from "../conformance/corpus";
import { checkPair, describeError, LESS, outcome, TIGHT } from "./inspect-check";
import { hostileFiles } from "./inspect-files";

interface Case {
  name: string;
  bytes: Uint8Array;
  limits: Array<Partial<ReadLimits> | undefined>;
}

async function corpus(): Promise<Case[]> {
  const cases: Case[] = [];
  const fixtures = join(__dirname, "../fixtures");
  for (const dir of ["read", "import/xlsx"]) {
    for (const f of readdirSync(join(fixtures, dir)).filter((n) => n.endsWith(".xlsx"))) {
      cases.push({ name: `fixture ${dir}/${f}`, bytes: new Uint8Array(readFileSync(join(fixtures, dir, f))), limits: [undefined, TIGHT] });
    }
  }
  for (const entry of ALL) {
    if (entry.heavy) continue;
    cases.push({ name: `conformance ${entry.id}`, bytes: await toUint8Array(entry.workbook(), entry.options), limits: [undefined, TIGHT] });
  }
  for (const h of hostileFiles()) {
    cases.push({ name: `hostile: ${h.name}`, bytes: await h.bytes(), limits: h.limits ? [undefined, h.limits, TIGHT] : [undefined, TIGHT] });
  }
  return cases;
}

describe("inspect vs read: the differential test", () => {
  it("over the fixtures, the conformance corpus and the hostile files: read refuses => inspect refuses the same way; read reports a part kind => inspect reports it", async () => {
    const cases = await corpus();
    const tally = { files: cases.length, runs: 0, "both-refuse": 0, "inspect-only": 0, "both-accept": 0, lessOptionRuns: 0 };
    const inspectOnly: string[] = [];
    for (const c of cases) {
      for (const limits of c.limits) {
        const label = `${c.name} [${limits === undefined ? "default limits" : JSON.stringify(limits)}]`;
        const options = limits === undefined ? {} : { limits };
        const i = await outcome(inspect(c.bytes, options));
        const verdict = checkPair(label, await outcome(read(c.bytes, options)), i);
        tally.runs++;
        tally[verdict]++;
        if (verdict === "inspect-only") inspectOnly.push(`${label}: ${describeError(i.err)}`);
        for (const more of LESS) {
          const r = await outcome(read(c.bytes, { ...more, ...options }));
          tally.lessOptionRuns++;
          if (r.err !== undefined) expect(i.err, `${label} with ${JSON.stringify(more)}: read threw ${describeError(r.err)}`).toBeDefined();
        }
      }
    }
    console.log(`inspect differential: ${JSON.stringify(tally)}\ninspect refused, read accepted:\n  ${inspectOnly.join("\n  ")}`);
    // No false positives: every fixture and corpus file read accepts, inspect accepts.
    expect(inspectOnly.filter((l) => !l.startsWith("hostile:"))).toEqual([]);
    expect(tally.files).toBeGreaterThan(80);
    expect(tally["both-refuse"]).toBeGreaterThan(40);
    expect(tally["both-accept"]).toBeGreaterThan(40);
  }, 120_000);

  it("the hostile files are refused by inspect under their limits", async () => {
    for (const h of hostileFiles()) {
      if (/^(kind:|xlsm|xltm|xltx|macro sheet|external link|connections|OLE object|query table|everything at once|malformed \(optional\))/.test(h.name)) continue;
      const i = await outcome(inspect(await h.bytes(), h.limits ? { limits: h.limits } : {}));
      expect(i.err, h.name).toBeDefined();
      expect(isExcelError(i.err), `${h.name}: ${describeError(i.err)}`).toBe(true);
    }
  });

  it("every DOCTYPE file is refused with XML_DTD_FORBIDDEN or, where it breaks the markup read checks, XML_MALFORMED", async () => {
    for (const h of hostileFiles().filter((f) => f.name.startsWith("DTD"))) {
      const i = await outcome(inspect(await h.bytes()));
      expect((i.err as { code?: string }).code, h.name).toMatch(/^XML_(DTD_FORBIDDEN|MALFORMED)$/);
    }
  });

  it("every kind the package scan reports (JSE-72) is reported by read and, the same, by inspect", async () => {
    const want = ["activeX", "embeddedPackage", "customUI", "webExtension", "unreferencedPart", "invalidPartName", "macrosheet", "vbaProject", "externalTarget"];
    const seen = new Set<string>();
    for (const h of hostileFiles().filter((f) => f.name.startsWith("kind:"))) {
      const bytes = await h.bytes();
      const [r, i] = [await read(bytes), await inspect(bytes)];
      const unsupported = r.warnings.filter((w) => w.code === "UNSUPPORTED_PART");
      expect(i.warnings, h.name).toEqual(unsupported);
      expect(i.partKinds, h.name).toEqual([...new Set(unsupported.map((w) => w.partKind))]);
      for (const k of i.partKinds) seen.add(k);
      const orphan = unsupported.find((w) => w.partKind === "unreferencedPart");
      if (orphan) expect(i.warnings.find((w) => w.partKind === "unreferencedPart")!.parts).toEqual(orphan.parts);
      const external = unsupported.find((w) => w.partKind === "externalTarget");
      if (external) expect(external).toMatchObject({ parts: ["xl/drawings/_rels/drawing1.xml.rels"], relationshipTypes: ["http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"] });
    }
    for (const k of want) expect([...seen], k).toContain(k);
  });

  it("equivalent part names: inspect throws ZIP_INVALID as read does", async () => {
    const h = hostileFiles().find((f) => f.name.startsWith("equivalent part names"))!;
    const bytes = await h.bytes();
    const r = await outcome(read(bytes));
    expect((r.err as { code?: string }).code).toBe("ZIP_INVALID");
    const i = await outcome(inspect(bytes));
    expect((i.err as { code?: string; details?: unknown }).code).toBe("ZIP_INVALID");
    expect((i.err as { details?: unknown }).details).toEqual((r.err as { details?: unknown }).details);
  });

  it("the part kinds files report what read reports", async () => {
    for (const h of hostileFiles().filter((f) => /^(xlsm|xltm|macro sheet|external link|connections|OLE object|query table|everything)/.test(f.name))) {
      const bytes = await h.bytes();
      const [r, i] = [await read(bytes), await inspect(bytes)];
      const kinds = r.warnings.filter((w) => w.code === "UNSUPPORTED_PART").map((w) => w.partKind);
      expect(i.partKinds, h.name).toEqual(kinds);
      expect(kinds.length, h.name).toBeGreaterThan(4);
    }
  });
});
