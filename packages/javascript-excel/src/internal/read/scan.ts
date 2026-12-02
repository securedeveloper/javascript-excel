/**
 * The package scan (JSE-72): walks the whole relationship graph from the
 * package root and classifies every part the model does not represent, and
 * lists the parts no relationship reaches. Shared by `read` and `inspect`.
 * Internal.
 */

import { FormatError } from "../../errors";
import type { ExcelPartKind } from "../../warnings";
import type { Package, Relationship } from "./opc";
import { ABORT_EVERY } from "./sheet";

/**
 * Relationship kinds (the type URI's last segment) of parts the model does not
 * represent, with the words the UNSUPPORTED_PART message uses for them.
 */
export const UNSUPPORTED_RELATIONSHIPS: ReadonlyMap<ExcelPartKind, string> = new Map<ExcelPartKind, string>([
  ["drawing", "drawings (charts, images, shapes)"],
  ["vmlDrawing", "legacy drawings (VML)"],
  ["comments", "comments"],
  ["threadedComment", "threaded comments"],
  ["pivotTable", "pivot tables"],
  ["pivotCacheDefinition", "pivot caches"],
  ["table", "tables (ListObjects)"],
  ["oleObject", "embedded OLE objects"],
  ["ctrlProp", "form controls"],
  ["image", "images"],
  ["vbaProject", "VBA macros"],
  ["externalLink", "external links"],
  ["connections", "data connections"],
  ["queryTable", "query tables"],
  ["slicer", "slicers"],
  ["slicerCache", "slicer caches"],
  ["timeline", "timelines"],
  ["chartsheet", "chart sheets"],
  ["dialogsheet", "dialog sheets"],
  ["macrosheet", "macro sheets"],
]);

/** Words for the kinds the scan adds (since 2.5). `unreferencedPart` has its own message. */
export const SCANNED_KINDS: ReadonlyMap<ExcelPartKind, string> = new Map<ExcelPartKind, string>([
  ["activeX", "ActiveX controls"],
  ["embeddedPackage", "embedded packages (files such as documents embedded in the workbook)"],
  ["customUI", "custom ribbon UI (customUI)"],
]);

/**
 * Kinds `read` reports wherever the scan finds them: on any sheet (also one
 * left out by `sheets`) and under any part (a drawing, a table, ...). These are
 * active or embedded content and links out of the file. The other kinds
 * (drawings, images, comments, tables, pivots, ...) are reported, as before
 * 2.5, from the workbook's and the read sheets' own relationships only.
 */
export const REPORTED_ANYWHERE: ReadonlySet<ExcelPartKind> = new Set<ExcelPartKind>([
  "activeX",
  "embeddedPackage",
  "customUI",
  "oleObject",
  "vbaProject",
  "externalLink",
  "connections",
  "queryTable",
]);

const ACTIVEX_CONTENT_TYPE = "application/vnd.ms-office.activex";

/** One part (or external target) of a kind the model does not represent. */
export interface ScannedPart {
  kind: ExcelPartKind;
  /** The part, as the relationship names it; for an external target, the part whose relationship it is. */
  part: string;
  /** The part whose relationship found it ('' for the package root). */
  source: string;
  /** The relationship points outside the package (TargetMode="External"). */
  external: boolean;
}

export interface PackageScan {
  /**
   * Every part of a kind the model does not represent, once per kind and part,
   * in breadth-first order from the package root (root relationships, then the
   * workbook's, then each sheet's in workbook order, then deeper parts).
   */
  found: ScannedPart[];
  /**
   * Parts no relationship reaches, in zip order. Not listed: `[Content_Types].xml`,
   * the relationships part of a reached part, and Office's `[trash]/` folder.
   * A relationships part that is not well-formed XML is listed, and the parts
   * only it would reach are listed too.
   */
  unreferenced: string[];
}

/** What a relationship and its target's content type make of a part; undefined for parts the model reads or that need no report. */
export function partKindOf(rel: Relationship, contentType: string | undefined): ExcelPartKind | undefined {
  if (rel.kind === "control" || rel.kind === "activeXControlBinary") return "activeX";
  if (rel.kind === "package") return "embeddedPackage";
  if (rel.kind === "extensibility" && /\/ui\/extensibility$/i.test(rel.type)) return "customUI";
  const kind = rel.kind as ExcelPartKind;
  if (UNSUPPORTED_RELATIONSHIPS.has(kind)) return kind;
  // A relationship of another kind (or of a kind made up for the purpose) to an ActiveX part.
  if (contentType !== undefined && contentType.toLowerCase().startsWith(ACTIVEX_CONTENT_TYPE)) return "activeX";
  return undefined;
}

/**
 * Walks the relationship graph of `pkg` from the package root, breadth first.
 * Reads only relationships parts (each at most once per read, through the
 * zip and XML limits of `pkg.ctx`, without marking them consumed) and the
 * content types already loaded; never inflates the parts it classifies.
 * Consults the signal per part and every 4,096 relationships. A relationships
 * part that is not well-formed XML is treated as unreferenced instead of
 * failing the read; limit and DTD errors are thrown as anywhere else.
 */
export async function scanPackageParts(pkg: Package): Promise<PackageScan> {
  const ctx = pkg.ctx;
  const found: ScannedPart[] = [];
  const foundKeys = new Set<string>();
  /** Lower-case names of the parts accounted for. */
  const reached = new Set<string>(["[content_types].xml"]);
  const queue: string[] = [""];
  for (let q = 0; q < queue.length; q++) {
    const pause = ctx.step();
    if (pause) await pause;
    const source = queue[q]!;
    let rels: Relationship[];
    try {
      rels = await pkg.rels(source, { peek: true });
    } catch (err) {
      if (err instanceof FormatError && err.code === "XML_MALFORMED") continue;
      throw err;
    }
    const relsPart = pkg.part(pkg.relsPartOf(source));
    if (relsPart) reached.add(relsPart.name.toLowerCase());
    for (let i = 0; i < rels.length; i++) {
      if ((i & ABORT_EVERY) === ABORT_EVERY) ctx.checkAbort();
      const rel = rels[i]!;
      const kind = partKindOf(rel, rel.external ? undefined : pkg.contentType(rel.target));
      if (kind) {
        const part = rel.external ? source || pkg.relsPartOf(source) : rel.target;
        const key = `${kind}\u0000${part.toLowerCase()}`;
        if (!foundKeys.has(key)) {
          foundKeys.add(key);
          found.push({ kind, part, source, external: rel.external });
        }
      }
      if (rel.external) continue;
      const entry = pkg.part(rel.target);
      if (!entry) continue;
      const name = entry.name.toLowerCase();
      if (reached.has(name)) continue;
      reached.add(name);
      queue.push(entry.name);
    }
  }
  const unreferenced: string[] = [];
  const names = pkg.partNames;
  for (let i = 0; i < names.length; i++) {
    if ((i & ABORT_EVERY) === ABORT_EVERY) ctx.checkAbort();
    const name = names[i]!;
    const lower = name.toLowerCase();
    if (reached.has(lower) || lower.startsWith("[trash]/")) continue;
    unreferenced.push(name);
  }
  return { found, unreferenced };
}
