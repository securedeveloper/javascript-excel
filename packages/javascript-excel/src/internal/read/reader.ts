/**
 * The xlsx-family reader behind javascript-excel/read (docs/api.md §5.2). Internal.
 */

import type { BinaryInput } from "../../binary";
import { excerpt } from "../excerpt";
import { FormatError } from "../../errors";
import type { Cell, DefinedName, DocProperties, RichText, Sheet, Workbook } from "../../model";
import type { ReadLimits, ReadOptions, ReadResult, SheetInfo } from "../../read";
import type { AbortSignalLike } from "../../signal";
import type { ExcelPartKind, ExcelWarning } from "../../warnings";
import { toBytes } from "../input";
import { openZip, type ZipEntryInfo } from "../zip/read";
import { ReadContext } from "./context";
import type { TextBudget } from "../text-budget";
import { relationshipKindOf, REPORTED_ANYWHERE, SCANNED_KINDS, scanPackageParts, UNSUPPORTED_RELATIONSHIPS } from "./scan";
import { ODS_MIME, OTHER_FORMATS, sniffContainer, WORKBOOK_FORMATS, workbookFormat, type FormatName, type WorkbookFormat } from "./formats";
import { DEFAULT_LIMITS } from "./limits";
import { Package, type Relationship } from "./opc";
import { ABORT_EVERY, DeferredStrings, MAX_ROWS, SheetParser } from "./sheet";
import { SharedStringsParser } from "./strings";
import { EMPTY_STYLES, StylesParser, type StyleTable } from "./styles";
import { CustomPropsParser, PropsParser, ThemeParser, WorkbookParser, type SheetEntry } from "./workbook";
import type { XmlHandler } from "./xml-reader";


function unsupported(format: string, message: string): FormatError {
  return new FormatError("UNSUPPORTED_FORMAT", message, { details: { format } });
}

function limitsOf(options: { limits?: Partial<ReadLimits> | undefined } | undefined): Required<ReadLimits> {
  const l: Required<ReadLimits> = { ...DEFAULT_LIMITS };
  const given = options?.limits;
  if (given) {
    for (const k of Object.keys(DEFAULT_LIMITS) as Array<keyof ReadLimits>) {
      const v = given[k];
      if (v === undefined) continue;
      if (typeof v !== "number" || !(v > 0)) throw new TypeError(`limits.${k} must be a positive number`);
      l[k] = v;
    }
  }
  return l;
}

function throwIfAborted(signal: AbortSignalLike | undefined): void {
  if (signal?.aborted) {
    if (signal.reason !== undefined) throw signal.reason;
    const err = new Error("The operation was aborted.");
    err.name = "AbortError";
    throw err;
  }
}

/** Opens the package and finds the workbook part, rejecting formats the reader has no decoder for. */
async function openPackage(
  bytes: Uint8Array,
  limits: Required<ReadLimits>,
  ctxOf: (zip: ReturnType<typeof openZip>) => ReadContext,
): Promise<{ pkg: Package; workbookPart: string; format: WorkbookFormat }> {
  const container = sniffContainer(bytes);
  if (container === "cfb") throw unsupported("cfb", `This is a ${OTHER_FORMATS.cfb.label}. Only .xlsx-family files can be read.`);
  if (container !== "zip") throw unsupported("unknown", "The input is not an .xlsx file (no zip signature).");
  const ctx = ctxOf(openZipChecked(bytes, limits));
  const pkg = new Package(ctx);
  const mimetype = pkg.part("mimetype");
  if (mimetype && (await ctx.text(mimetype)).trim().startsWith(ODS_MIME)) {
    throw unsupported("ods", `This is an ${OTHER_FORMATS.ods.label}. Only .xlsx-family files can be read.`);
  }
  await pkg.loadContentTypes();
  const rels = await pkg.rels("");
  const office = rels.find((r) => r.kind === "officeDocument" && !r.external && pkg.part(r.target));
  if (!office) throw new FormatError("NOT_XLSX", "The zip has no workbook part (no officeDocument relationship).");
  const format = workbookFormat(pkg.contentType(office.target), office.target);
  if (!format.decoder) throw unsupported(format.format, `This is a ${format.label}, which this version cannot read.`);
  return { pkg, workbookPart: office.target, format };
}

function openZipChecked(bytes: Uint8Array, limits: Required<ReadLimits>): ReturnType<typeof openZip> {
  return openZip(bytes, {
    limits: {
      maxInputBytes: limits.maxInputBytes,
      maxEntries: limits.maxEntries,
      maxEntryBytes: limits.maxEntryBytes,
      maxTotalBytes: limits.maxTotalBytes,
      maxRatio: limits.maxRatio,
    },
  });
}

async function parseWorkbook(pkg: Package, part: string): Promise<WorkbookParser> {
  const ctx = pkg.ctx;
  const wb = new WorkbookParser(ctx.limits.maxSheets, part, () => ctx.checkAbort(), (n) => ctx.charge(n), ctx.limits.maxCellTextLength);
  await ctx.parse(pkg.part(part)!, wb);
  return wb;
}

/** Detects the file format from the bytes. Never throws for unreadable input. */
export async function detectFormatImpl(bytes: Uint8Array): Promise<FormatName> {
  const container = sniffContainer(bytes);
  if (container !== "zip") return container;
  try {
    const ctx = new ReadContext(openZipChecked(bytes, DEFAULT_LIMITS), DEFAULT_LIMITS, undefined, undefined, undefined);
    const pkg = new Package(ctx);
    const mimetype = pkg.part("mimetype");
    if (mimetype && (await ctx.text(mimetype)).trim().startsWith(ODS_MIME)) return "ods";
    if (!pkg.part("[Content_Types].xml")) return "zip";
    await pkg.loadContentTypes();
    const rels = await pkg.rels("");
    const office = rels.find((r) => r.kind === "officeDocument" && !r.external && pkg.part(r.target));
    if (office) return workbookFormat(pkg.contentType(office.target), office.target).format;
    // No package relationships: fall back to the content types alone.
    for (const t of pkg.overrideTypes) {
      const f = WORKBOOK_FORMATS.find((w) => w.contentType === t);
      if (f) return f.format;
    }
    return "zip";
  } catch {
    return "zip";
  }
}

/** Lists the worksheets (name, index, visibility) without parsing any sheet. */
export async function readSheetNamesImpl(
  bytes: Uint8Array,
  options?: { limits?: Partial<ReadLimits> | undefined; signal?: AbortSignalLike | undefined },
): Promise<SheetInfo[]> {
  const limits = limitsOf(options);
  throwIfAborted(options?.signal);
  const { pkg, workbookPart } = await openPackage(bytes, limits, (zip) => new ReadContext(zip, limits, options?.signal, undefined, undefined));
  const wb = await parseWorkbook(pkg, workbookPart);
  const rels = await pkg.rels(workbookPart);
  const listed = await worksheetsOf(pkg.ctx, wb.sheets, rels);
  return listed.map((s, index) => ({ name: s.entry.name, index, state: s.entry.state }));
}

interface ListedSheet {
  entry: SheetEntry;
  rel: Relationship | undefined;
  bookIndex: number;
}

/**
 * The worksheets among the workbook's sheet entries, with their relationships,
 * in book order. Relationships are looked up by id in a map built once (the
 * first relationship of an id wins, as a linear search found it), so this is
 * linear in sheets plus relationships (JSE-52). The signal is consulted per
 * entry. `other` is called, in book order, for each entry whose relationship
 * is not a worksheet (chart, dialog and macro sheets).
 */
export async function worksheetsOf(ctx: ReadContext, sheets: SheetEntry[], rels: Relationship[], other?: (rel: Relationship) => void): Promise<ListedSheet[]> {
  const byId = new Map<string, Relationship>();
  for (let i = 0; i < rels.length; i++) {
    if ((i & ABORT_EVERY) === ABORT_EVERY) ctx.checkAbort();
    const r = rels[i]!;
    if (!byId.has(r.id)) byId.set(r.id, r);
  }
  const out: ListedSheet[] = [];
  for (let bookIndex = 0; bookIndex < sheets.length; bookIndex++) {
    const pause = ctx.step();
    if (pause) await pause;
    const entry = sheets[bookIndex]!;
    const rel = entry.relId ? byId.get(entry.relId) : undefined;
    if (rel && rel.kind !== "worksheet") {
      other?.(rel);
      continue;
    }
    out.push({ entry, rel, bookIndex });
  }
  return out;
}

/**
 * One UNSUPPORTED_PART warning per kind of part the model does not represent
 * (`seen` holds the kinds already reported). Consults the signal every 4,096
 * relationships (JSE-52).
 */
export function warnUnsupportedParts(ctx: Pick<ReadContext, "checkAbort" | "warn">, rels: Relationship[], part: string, seen: Set<string>): void {
  for (let i = 0; i < rels.length; i++) {
    if ((i & ABORT_EVERY) === ABORT_EVERY) ctx.checkAbort();
    const r = rels[i]!;
    // By relationship type, case-insensitively, with the aliases (xlMacrosheet is a macro sheet, JSE-72).
    const kind = relationshipKindOf(r);
    const what = kind === undefined ? undefined : UNSUPPORTED_RELATIONSHIPS.get(kind);
    if (kind && what && !seen.has(kind)) {
      seen.add(kind);
      ctx.warn("UNSUPPORTED_PART", `The workbook contains ${what}, which are not read.`, { part: r.external ? part : r.target, partKind: kind });
    }
  }
}

/**
 * After the sheets (JSE-72): the kinds in REPORTED_ANYWHERE that the
 * workbook's and the read sheets' relationships did not already report,
 * wherever the package scan found them, then one `externalTarget` warning
 * for all non-hyperlink relationships that point, or may point, outside the
 * package, whatever their kind (JSE-85), one `invalidPartName` warning
 * for all names OPC forbids and one `unreferencedPart` warning for all parts
 * no relationship reaches, each listing every name in `parts`.
 */
async function warnScannedParts(pkg: Package, seen: Set<string>): Promise<void> {
  const ctx = pkg.ctx;
  const scan = await scanPackageParts(pkg);
  for (const f of scan.found) {
    if (!REPORTED_ANYWHERE.has(f.kind) || seen.has(f.kind)) continue;
    seen.add(f.kind);
    const what = SCANNED_KINDS.get(f.kind) ?? UNSUPPORTED_RELATIONSHIPS.get(f.kind)!;
    ctx.warn("UNSUPPORTED_PART", `The workbook contains ${what}, which are not read.`, { part: f.part, partKind: f.kind });
  }
  const ext = scan.external;
  if (ext.count > 0) {
    const first = ext.parts[0]!;
    const message =
      ext.count === 1
        ? `The package has 1 relationship to a target outside the file (in "${excerpt(first)}"); it is not read or fetched, but Excel may fetch it when the file is opened.`
        : `The package has ${ext.count} relationships to targets outside the file (in ${ext.parts.length} relationships part${ext.parts.length === 1 ? "" : "s"}; first in "${excerpt(first)}"); they are not read or fetched, but Excel may fetch them when the file is opened.`;
    ctx.warn("UNSUPPORTED_PART", message, { part: first, partKind: "externalTarget", parts: ext.parts, relationshipTypes: ext.types });
  }
  const bad = scan.forbidden;
  if (bad.length > 0) {
    const first = bad[0]!;
    const message =
      bad.length === 1
        ? `The package uses a part name or relationship target that OPC forbids (in "${excerpt(first)}"); it is not read.`
        : `The package uses ${bad.length} part names or relationship targets that OPC forbids (first in "${excerpt(first)}"); they are not read.`;
    ctx.warn("UNSUPPORTED_PART", message, { part: first, partKind: "invalidPartName", parts: bad });
  }
  const n = scan.unreferenced.length;
  if (n > 0) {
    const first = scan.unreferenced[0]!;
    const message =
      n === 1
        ? `The package contains 1 part that no relationship refers to ("${excerpt(first)}"), which is not read.`
        : `The package contains ${n} parts that no relationship refers to (first: "${excerpt(first)}"), which are not read.`;
    ctx.warn("UNSUPPORTED_PART", message, { part: first, partKind: "unreferencedPart", parts: scan.unreferenced });
  }
}

/** Internal options, not part of the public API yet. */
export interface InternalReadOptions {
  /**
   * Keep the bytes of every part the reader did not parse (drawings, comments,
   * VBA, custom XML, ...), keyed by part name, so a later writer can carry
   * them through unchanged. Counted against the zip limits like any read.
   */
  retainParts?: boolean;
  /**
   * "master": a cell that shares a formula carries the master's text, not its
   * own shifted copy (JSE-62). Which cells have a formula, and the warnings,
   * are unchanged. For importDataset, which uses only the values.
   */
  sharedFormulaText?: "shifted" | "master";
  /**
   * false: the criteria of a sheet's autofilter are not read (JSE-99), so
   * nothing is counted for them. For importDataset, which does not use them.
   */
  autoFilterCriteria?: boolean;
  /**
   * inspect (JSE-71): the read runs as always, with every check, but keeps no
   * cells and no shared strings; what inspect reports is collected here.
   */
  inspect?: InspectSink;
  /**
   * The call's maxTotalTextLength budget (JSE-63), when the read is one step
   * of a call that charges more against it (importDataset, the worker client).
   * Otherwise the read has its own, from `limits`.
   */
  text?: TextBudget;
}

/** What a read for inspect collects (internal/read/inspect.ts). */
export interface InspectSink {
  /** Set once the package is open. */
  ctx?: ReadContext;
  pkg?: Package;
  format?: WorkbookFormat;
  /** Every UNSUPPORTED_PART warning, before the warning cap. */
  unsupported: ExcelWarning[];
  /** Parts whose XML was malformed and skipped (BROKEN_OPTIONAL_PART): not read to their end. */
  broken: Set<string>;
  /** From the first part on (ReadContext): a sniffer for every part parsed as XML, and every relationship part parsed. */
  sniff: NonNullable<ReadContext["sniff"]>;
  relsParsed: NonNullable<ReadContext["relsParsed"]>;
  /** Items in the shared strings table. */
  sharedStrings: number;
  /** Per listed worksheet, in order: its part and the cells it has. */
  sheets: Array<{ part: string | undefined; cells: number }>;
}

export interface InternalReadResult extends ReadResult {
  /** Unparsed parts, with `retainParts`. */
  parts?: Map<string, Uint8Array>;
}

/** Reads an .xlsx-family file into the model. */
export async function readImpl(input: BinaryInput, options?: ReadOptions, internal?: InternalReadOptions): Promise<InternalReadResult> {
  const o = options ?? {};
  const limits = limitsOf(o);
  checkEnum("dates", o.dates, ["date", "serial"]);
  checkEnum("dateZone", o.dateZone, ["local", "utc"]);
  checkEnum("richText", o.richText, ["runs", "plain"]);
  if (o.rawText !== undefined && typeof o.rawText !== "boolean") throw new TypeError(`rawText must be a boolean, got ${typeof o.rawText}`);
  if (o.maxRows !== undefined && (!Number.isInteger(o.maxRows) || o.maxRows < 0)) throw new TypeError(`maxRows must be a non-negative integer, got ${String(o.maxRows)}`);
  throwIfAborted(o.signal);
  const bytes = await toBytes(input, "read");
  throwIfAborted(o.signal);
  let ctx!: ReadContext;
  const { pkg, workbookPart, format } = await openPackage(bytes, limits, (zip) => {
    ctx = new ReadContext(zip, limits, o.signal, o.onWarning, o.onProgress, internal?.text);
    if (internal?.inspect) {
      ctx.sniff = internal.inspect.sniff;
      ctx.relsParsed = internal.inspect.relsParsed;
    }
    return ctx;
  });
  ctx.progress({ phase: "unzip", ratio: 0.02 });
  const inspect = internal?.inspect;
  if (inspect) {
    inspect.ctx = ctx;
    inspect.pkg = pkg;
    inspect.format = format;
    ctx.tap = (w) => {
      if (w.code === "UNSUPPORTED_PART") inspect.unsupported.push(w);
      else if (w.code === "BROKEN_OPTIONAL_PART" && w.part !== undefined) inspect.broken.add(w.part);
    };
  }

  const wbp = await parseWorkbook(pkg, workbookPart);
  const wbRels = await pkg.rels(workbookPart);
  const seen = new Set<string>();
  const warnUnsupported = (rels: Relationship[], part: string): void => warnUnsupportedParts(ctx, rels, part, seen);
  if (format.macros) {
    seen.add("vbaProject");
    ctx.warn("UNSUPPORTED_PART", `The workbook is a ${format.label}; its VBA macros are not read or run.`, { part: workbookPart, partKind: "vbaProject" });
  }
  warnUnsupported(wbRels, workbookPart);

  // Styles, theme, shared strings.
  const relOf = (kind: string): Relationship | undefined => wbRels.find((r) => r.kind === kind && !r.external);
  let styles: StyleTable = EMPTY_STYLES;
  const stylesRel = relOf("styles");
  if (stylesRel) {
    const entry = pkg.part(stylesRel.target);
    if (!entry) ctx.warn("MISSING_PART", `The styles part ${excerpt(stylesRel.target)} is missing; default styles were used.`, { part: stylesRel.target, partKind: "styles" });
    else {
      const sp = new StylesParser(o.styles !== false, (n) => ctx.charge(n));
      await ctx.parse(entry, sp);
      styles = sp.result();
    }
  }
  ctx.progress({ phase: "styles", ratio: 0.05 });

  let theme: Workbook["theme"];
  const themeRel = relOf("theme");
  if (themeRel && o.styles !== false) {
    const entry = pkg.part(themeRel.target);
    if (!entry) ctx.warn("MISSING_PART", `The theme part ${excerpt(themeRel.target)} is missing; the default theme applies.`, { part: themeRel.target, partKind: "theme" });
    else {
      const tp = new ThemeParser();
      if (await optional(ctx, entry.name, "theme", () => ctx.parse(entry, tp))) theme = tp.result();
    }
  }

  let sst: Array<string | RichText> = [];
  // With maxRows, shared strings are decoded after the sheets, and only up to
  // the highest index the read rows use (JSE-20). Without it, nothing changes.
  const deferred = o.maxRows !== undefined ? new DeferredStrings() : undefined;
  let sstEntry: ReturnType<typeof pkg.part>;
  const sstRel = relOf("sharedStrings");
  if (sstRel) {
    const entry = pkg.part(sstRel.target);
    if (!entry) ctx.warn("MISSING_PART", `The shared strings part ${excerpt(sstRel.target)} is missing; cells that use it are empty.`, { part: sstRel.target, partKind: "sharedStrings" });
    else if (deferred) sstEntry = entry;
    else {
      const sp = new SharedStringsParser(o.richText ?? "runs", limits.maxSharedStrings, Infinity, (n) => ctx.charge(n), limits.maxCellTextLength, !inspect);
      await ctx.parse(entry, sp);
      sst = sp.strings;
      if (inspect) inspect.sharedStrings = sp.count;
    }
  }

  // maxTotalTextLength (JSE-63): which shared strings a cell has taken already (the first use is free).
  const sstSeen = new Uint8Array(sst.length);
  // And which relationships a hyperlink has taken (the first link through one is free).
  const linked = new Set<Relationship>();

  const properties = await readProperties(pkg, ctx);

  // Sheets.
  const listed = await worksheetsOf(ctx, wbp.sheets, wbRels, (rel) => warnUnsupported([rel], workbookPart));
  const wanted = selector(o.sheets);
  let totalBytes = 0;
  for (let i = 0; i < listed.length; i++) {
    const s = listed[i]!;
    if (s.rel && wanted(s.entry.name, i)) totalBytes += pkg.part(s.rel.target)?.size ?? 0;
  }
  totalBytes ||= 1;
  let doneBytes = 0;
  const sheets: Array<Sheet<Cell>> = [];
  const done = (parser: SheetParser, part: ZipEntryInfo | undefined, sheet: Sheet<Cell>): void => {
    sheets.push(sheet);
    inspect?.sheets.push({ part: part?.name, cells: parser.cellCount });
  };
  for (let i = 0; i < listed.length; i++) {
    const pause = ctx.step();
    if (pause) await pause;
    const { entry, rel } = listed[i]!;
    const parser = new SheetParser(entry.name, entry.state, ctx, styles, {
      formulas: o.formulas !== false,
      sharedFormulaText: internal?.sharedFormulaText ?? "shifted",
      dates: o.dates ?? "date",
      dateZone: o.dateZone ?? "local",
      richText: o.richText ?? "runs",
      rawText: o.rawText === true,
      date1904: wbp.date1904,
      maxRows: o.maxRows ?? MAX_ROWS,
      keepCells: !inspect,
      autoFilterCriteria: internal?.autoFilterCriteria !== false,
    }, rel?.target ?? workbookPart);
    parser.sharedStrings = sst;
    parser.sharedStringsSeen = sstSeen;
    parser.linkedRelationships = linked;
    if (inspect) parser.sharedStringCount = inspect.sharedStrings;
    parser.deferred = deferred;
    const part = rel ? pkg.part(rel.target) : undefined;
    if (!part) {
      ctx.warn("MISSING_PART", `The part for sheet "${excerpt(entry.name)}" is missing; the sheet is empty.`, { sheet: entry.name, partKind: "worksheet" });
      done(parser, part, parser.finish([]));
      continue;
    }
    if (!wanted(entry.name, i)) {
      done(parser, part, parser.finish([]));
      continue;
    }
    const sheetRels = await pkg.rels(part.name);
    warnUnsupported(sheetRels, part.name);
    const base = doneBytes;
    ctx.progress({ phase: "parse", sheet: entry.name, ratio: 0.1 + 0.9 * (base / totalBytes) });
    let read = 0;
    await ctx.parse(part, parser, (n) => {
      read += n;
      ctx.progress({ phase: "parse", sheet: entry.name, ratio: 0.1 + 0.9 * (Math.min(base + read, totalBytes) / totalBytes) });
    });
    doneBytes += part.size;
    done(parser, part, parser.finish(sheetRels));
  }
  await warnScannedParts(pkg, seen);

  // The table counts as read either way, so it's never listed as an unparsed part.
  if (sstEntry && deferred && deferred.cells.length === 0) ctx.consumed.add(sstEntry.name);
  if (deferred && deferred.cells.length > 0) {
    if (sstEntry) {
      const sp = new SharedStringsParser(o.richText ?? "runs", limits.maxSharedStrings, deferred.maxIndex + 1, (n) => ctx.charge(n), limits.maxCellTextLength);
      await ctx.parse(sstEntry, sp);
      sst = sp.strings;
    }
    deferred.resolve(sst, (ref, sheet, part, index) =>
      ctx.warn("INVALID_SHARED_STRING", `Cell ${ref} refers to shared string ${index}, which does not exist; the cell was left empty.`, { part, sheet, ref }),
      () => ctx.checkAbort(),
      ctx.totalText,
    );
  }

  // Defined names: print areas and titles go to their sheets; the rest stay workbook names.
  const bookToSheet = new Map<number, number>();
  listed.forEach((s, i) => bookToSheet.set(s.bookIndex, i));
  const definedNames: DefinedName[] = [];
  for (const d of wbp.definedNames) {
    const pause = ctx.step();
    if (pause) await pause;
    const local = d.sheet === undefined ? undefined : bookToSheet.get(d.sheet);
    if (d.sheet !== undefined && local === undefined) continue; // refers to a sheet that is not a worksheet
    const sheet = local === undefined ? undefined : sheets[local];
    if (d.name === "_xlnm._FilterDatabase") continue; // implied by sheet.autoFilter
    if (sheet && d.name === "_xlnm.Print_Area") {
      (sheet.print ??= {}).printArea = refsOnly(d.ref);
      continue;
    }
    if (sheet && d.name === "_xlnm.Print_Titles") {
      const titles: { rows?: string; cols?: string } = {};
      for (const part of refsOnly(d.ref).split(",")) {
        if (/^\d+:\d+$/.test(part)) titles.rows = part;
        else if (/^[A-Za-z]+:[A-Za-z]+$/.test(part)) titles.cols = part;
      }
      if (Object.keys(titles).length) (sheet.print ??= {}).printTitles = titles;
      continue;
    }
    const out: DefinedName = { ...d };
    if (local === undefined) delete out.sheet;
    else out.sheet = local;
    definedNames.push(out);
  }

  const workbook: Workbook<Cell> = { sheets };
  if (wbp.activeTab !== undefined) {
    const active = bookToSheet.get(wbp.activeTab);
    if (active !== undefined && active !== 0) workbook.activeSheet = active;
  }
  if (wbp.date1904) workbook.date1904 = true;
  if (properties) workbook.properties = properties;
  if (definedNames.length) workbook.definedNames = definedNames;
  if (theme) workbook.theme = theme;
  if (styles.indexedColors) workbook.indexedColors = styles.indexedColors;
  if (wbp.fullCalcOnLoad !== undefined) workbook.calc = { fullCalcOnLoad: wbp.fullCalcOnLoad };
  const result: InternalReadResult = { workbook, warnings: ctx.warnings };
  if (internal?.retainParts) {
    const parts = new Map<string, Uint8Array>();
    for (const name of pkg.partNames) {
      if (ctx.consumed.has(name)) continue;
      parts.set(name, await ctx.zip.read(name, o.signal));
    }
    result.parts = parts;
  }
  ctx.progress({ phase: "parse", ratio: 1 });
  return result;
}

function checkEnum(name: string, v: unknown, allowed: string[]): void {
  if (v !== undefined && !allowed.includes(v as string)) throw new TypeError(`${name} must be one of ${allowed.map((a) => `'${a}'`).join(", ")}`);
}

function selector(sheets: Array<string | number> | undefined): (name: string, index: number) => boolean {
  if (!sheets) return () => true;
  if (!Array.isArray(sheets)) throw new TypeError("sheets must be an array of names or indices");
  const byName = new Set<string>();
  const byIndex = new Set<number>();
  for (const s of sheets) {
    if (typeof s === "number") byIndex.add(s);
    else if (typeof s === "string") byName.add(s.toLowerCase());
    else throw new TypeError("sheets must contain names or indices");
  }
  return (name, index) => byIndex.has(index) || byName.has(name.toLowerCase());
}

/** "'My Sheet'!$A$1:$F$40" -> "A1:F40"; several areas keep their commas. */
function refsOnly(ref: string): string {
  return ref
    .split(",")
    .map((p) => {
      const bang = p.lastIndexOf("!");
      return (bang === -1 ? p : p.slice(bang + 1)).replace(/\$/g, "").trim();
    })
    .join(",");
}

/** Parses an optional part; on a format problem, warns BROKEN_OPTIONAL_PART and returns false. */
async function optional(ctx: ReadContext, part: string, partKind: ExcelPartKind, fn: () => Promise<void>): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (err) {
    if (err instanceof FormatError && err.code === "XML_MALFORMED") {
      ctx.warn("BROKEN_OPTIONAL_PART", `${excerpt(part)} is not well-formed XML and was skipped.`, { part, partKind });
      return false;
    }
    throw err;
  }
}

async function readProperties(pkg: Package, ctx: ReadContext): Promise<DocProperties | undefined> {
  const rels = await pkg.rels("");
  const props: DocProperties = {};
  for (const [kind, partKind] of [
    ["core-properties", "coreProperties"],
    ["metadata/core-properties", "coreProperties"],
    ["extended-properties", "extendedProperties"],
  ] as const) {
    const rel = rels.find((r) => (r.kind === kind || r.type.endsWith(`/${kind}`)) && !r.external);
    const entry = rel ? pkg.part(rel.target) : undefined;
    if (!entry) continue;
    const handler: XmlHandler = new PropsParser(props, ctx.limits.maxCellTextLength);
    await optional(ctx, entry.name, partKind, () => ctx.parse(entry, handler));
  }
  const customRel = rels.find((r) => r.kind === "custom-properties" && !r.external);
  const custom = customRel ? pkg.part(customRel.target) : undefined;
  if (custom) {
    const cp = new CustomPropsParser((n) => ctx.charge(n), ctx.limits.maxCellTextLength);
    if (await optional(ctx, custom.name, "customProperties", () => ctx.parse(custom, cp)) && cp.items.length) props.custom = cp.items;
  }
  return Object.keys(props).length ? props : undefined;
}
