// The check behind the inspect differential and fuzz tests (JSE-71).
import { expect } from "vitest";
import { isExcelError } from "../../src/index";
import type { InspectResult, ReadLimits, ReadOptions, ReadResult } from "../../src/read";

export interface Outcome<T> {
  ok?: T;
  err?: unknown;
}

export async function outcome<T>(p: Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: await p };
  } catch (err) {
    return { err };
  }
}

export function describeError(err: unknown): string {
  const e = err as { name?: string; code?: string; message?: string };
  return `${e.name}/${e.code ?? "-"}: ${e.message}`;
}

/**
 * The guarantee for one file and one set of limits, against read with its
 * default options: read throws => inspect throws the same class, code and
 * details; read succeeds => inspect reports exactly read's UNSUPPORTED_PART
 * warnings and the same sheets, or refuses the file (a check read does not make).
 */
export function checkPair(label: string, r: Outcome<ReadResult>, i: Outcome<InspectResult>): "both-refuse" | "inspect-only" | "both-accept" {
  if (r.err !== undefined) {
    expect(i.err, `${label}: read threw ${describeError(r.err)}; inspect accepted`).toBeDefined();
    // The one documented exception (docs/api.md §5.2.1): inspect's own budget for shared-formula reference
    // records may refuse with maxItems before an error read gives later in the file.
    if ((i.err as { details?: Record<string, unknown> }).details?.["sharedFormulaReferences"] !== undefined) return "inspect-only";
    const re = r.err as { constructor: unknown; code?: string; details?: unknown };
    const ie = i.err as { constructor: unknown; code?: string; details?: unknown };
    if (!isExcelError(r.err)) {
      // TypeError for invalid limits, or a non-ExcelError from the platform: the same kind.
      expect(ie.constructor, label).toBe(re.constructor);
      return "both-refuse";
    }
    expect(ie.constructor, `${label}: ${describeError(i.err)} vs ${describeError(r.err)}`).toBe(re.constructor);
    expect(ie.code, `${label}: ${describeError(i.err)} vs ${describeError(r.err)}`).toBe(re.code);
    expect(ie.details, label).toEqual(re.details);
    return "both-refuse";
  }
  if (i.err !== undefined) {
    expect(isExcelError(i.err), `${label}: inspect threw ${describeError(i.err)}`).toBe(true);
    return "inspect-only";
  }
  const read = r.ok!;
  const got = i.ok!;
  const unsupported = read.warnings.filter((w) => w.code === "UNSUPPORTED_PART");
  expect(got.warnings, label).toEqual(unsupported);
  for (const w of unsupported) expect(got.partKinds, label).toContain(w.partKind);
  expect(got.sheets.map((s) => [s.name, s.state, s.dimension]), label).toEqual(read.workbook.sheets.map((s) => [s.name, s.state ?? "visible", s.dimension]));
  return "both-accept";
}

/** Read options that read less than the defaults: what read refuses with them, inspect refuses too. */
export const LESS: ReadOptions[] = [{ styles: false }, { formulas: false }, { sheets: [0] }, { richText: "plain", dates: "serial", rawText: true, dateZone: "utc" }];

export const TIGHT: Partial<ReadLimits> = {
  maxEntryBytes: 64 * 1024,
  maxTotalBytes: 512 * 1024,
  maxRatio: 40,
  maxXmlDepth: 12,
  maxXmlTokenLength: 600,
  maxSheets: 6,
  maxCells: 400,
  maxItems: 200,
  maxSharedStrings: 100,
  maxCellTextLength: 64,
  maxColumns: 8,
  maxWarnings: 5,
};
