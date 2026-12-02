/**
 * The package scan (JSE-72): walks the whole relationship graph from the
 * package root and classifies every part the model does not represent, and
 * lists the parts no relationship reaches. `read` uses it; it is kept in one
 * function so that other entry points can reuse it. Internal.
 */

import { FormatError } from "../../errors";
import type { ExcelPartKind } from "../../warnings";
import { partKey, type Package, type Relationship } from "./opc";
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
  ["webExtension", "Office web add-ins"],
]);

/**
 * Relationship kinds, lower case (relationship types compare
 * case-insensitively), that name a kind other than their own last segment.
 */
const RELATIONSHIP_ALIASES: ReadonlyMap<string, ExcelPartKind> = new Map<string, ExcelPartKind>([
  ["control", "activeX"],
  ["activexcontrolbinary", "activeX"],
  ["package", "embeddedPackage"],
  ["xlmacrosheet", "macrosheet"],
  ["xlintlmacrosheet", "macrosheet"],
  ["webextensiontaskpanes", "webExtension"],
  ["webextension", "webExtension"],
  // The VBA family: toolbars attached to a macro workbook and the project's signatures and data.
  ["attachedtoolbars", "vbaProject"],
  ["vbaprojectsignature", "vbaProject"],
  ["vbaprojectsignatureagile", "vbaProject"],
  ["vbaprojectsignaturev3", "vbaProject"],
  ["wordvbadata", "vbaProject"],
]);

/** UNSUPPORTED_RELATIONSHIPS keyed by lower-case kind. */
const RELATIONSHIP_KINDS: ReadonlyMap<string, ExcelPartKind> = new Map([...UNSUPPORTED_RELATIONSHIPS.keys()].map((k) => [k.toLowerCase(), k]));

/**
 * Content types (lower case) of active or embedded content: a part with one
 * of these is reported as its kind whatever relationship reaches it.
 */
const CONTENT_TYPES: ReadonlyMap<string, ExcelPartKind> = new Map<string, ExcelPartKind>([
  ["application/vnd.ms-office.activex+xml", "activeX"],
  ["application/vnd.ms-office.activex", "activeX"],
  ["application/vnd.openxmlformats-officedocument.oleobject", "oleObject"],
  ["application/vnd.ms-office.vbaproject", "vbaProject"],
  ["application/vnd.ms-office.vbaprojectsignature", "vbaProject"],
  ["application/vnd.ms-excel.attachedtoolbars", "vbaProject"],
  ["application/vnd.ms-excel.macrosheet+xml", "macrosheet"],
  ["application/vnd.ms-excel.intlmacrosheet+xml", "macrosheet"],
  ["application/vnd.ms-office.webextension+xml", "webExtension"],
  ["application/vnd.ms-office.webextensiontaskpanes+xml", "webExtension"],
  // Embedded Office documents (what Excel writes under xl/embeddings/ with a package relationship).
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "embeddedPackage"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "embeddedPackage"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "embeddedPackage"],
  ["application/vnd.openxmlformats-officedocument.presentationml.slideshow", "embeddedPackage"],
  ["application/vnd.ms-word.document.macroenabled.12", "embeddedPackage"],
  ["application/vnd.ms-excel.sheet.macroenabled.12", "embeddedPackage"],
  ["application/vnd.ms-excel.sheet.binary.macroenabled.12", "embeddedPackage"],
  ["application/vnd.ms-powerpoint.presentation.macroenabled.12", "embeddedPackage"],
  ["application/vnd.ms-powerpoint.slideshow.macroenabled.12", "embeddedPackage"],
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
  "macrosheet",
  "webExtension",
]);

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
   * the relationships part of a reached part, and entries whose name starts
   * with exactly `[trash]/` (Office's folder for discarded parts; any other
   * spelling is listed). Part names are matched in canonical form
   * (opc.ts `partKey`); an entry whose name is equivalent to an earlier
   * entry's is listed, since no relationship can reach it. A relationships
   * part that is not well-formed XML is listed, and the parts only it would
   * reach are listed too.
   */
  unreferenced: string[];
}

/**
 * The kind a relationship names, by its type alone: the last segment of the
 * type URI, compared without regard to case, or an alias (RELATIONSHIP_ALIASES).
 * customUI is matched on the whole type (`.../ui/extensibility`).
 */
export function relationshipKindOf(rel: Relationship): ExcelPartKind | undefined {
  const kind = rel.kind.toLowerCase();
  if (kind === "extensibility" && /\/ui\/extensibility$/i.test(rel.type)) return "customUI";
  return RELATIONSHIP_ALIASES.get(kind) ?? RELATIONSHIP_KINDS.get(kind);
}

/**
 * What a relationship and its target's content type make of a part; undefined
 * for parts the model reads or that need no report. A kind in REPORTED_ANYWHERE
 * wins: an active content type behind a passive or unknown relationship (an
 * `image` relationship to an OLE object) is reported by its content type.
 */
export function partKindOf(rel: Relationship, contentType: string | undefined): ExcelPartKind | undefined {
  const byRel = relationshipKindOf(rel);
  if (byRel !== undefined && REPORTED_ANYWHERE.has(byRel)) return byRel;
  const byType = contentType === undefined ? undefined : CONTENT_TYPES.get(contentType.toLowerCase().split(";")[0]!.trim());
  return byType ?? byRel;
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
const TRASH = "[trash]/";

export async function scanPackageParts(pkg: Package): Promise<PackageScan> {
  const ctx = pkg.ctx;
  const found: ScannedPart[] = [];
  const foundKeys = new Set<string>();
  /** Lower-case names of the parts accounted for. */
  const reached = new Set<string>([partKey("[Content_Types].xml")]);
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
    if (relsPart) reached.add(partKey(relsPart.name));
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
      const name = partKey(entry.name);
      if (reached.has(name)) continue;
      reached.add(name);
      queue.push(entry.name);
    }
  }
  const unreferenced: string[] = [];
  const shadowed = new Set(pkg.shadowed);
  const entries = ctx.zip.entries;
  for (let i = 0; i < entries.length; i++) {
    if ((i & ABORT_EVERY) === ABORT_EVERY) ctx.checkAbort();
    const e = entries[i]!;
    if (e.name.endsWith("/")) continue; // directory entries
    // Office 2007 and 2010 moved discarded parts to "[trash]/" (exactly so, at the root).
    if (e.name.startsWith(TRASH)) continue;
    if (!shadowed.has(e) && reached.has(partKey(e.name))) continue;
    unreferenced.push(e.name);
  }
  return { found, unreferenced };
}
