// Shared helpers for the packed-tarball checks (smoke-pack.mjs and
// consumer-ts.mjs): pack the package, install the tarball into a throwaway
// consumer, and write the TypeScript consumer fixture.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));

export const SUBPATHS = Object.keys(pkg.exports).filter((k) => k !== "./package.json");
const specifier = (sub) => (sub === "." ? pkg.name : `${pkg.name}/${sub.slice(2)}`);

// What each subpath must export. A string, number or boolean is checked by
// value and by literal type; FUNCTION means "a function", checked with typeof
// and against a function type.
export const FUNCTION = Symbol("function");
const expected = {
  ".": { VERSION: pkg.version },
  "./read": { read: FUNCTION, readSheetNames: FUNCTION, detectFormat: FUNCTION, inspect: FUNCTION },
  "./csv": { CSV_MIME: "text/csv;charset=utf-8", parseCsv: FUNCTION, readCsv: FUNCTION, toCsv: FUNCTION, toCsvBlob: FUNCTION },
  "./dom": { fromTable: FUNCTION, download: FUNCTION, DOWNLOAD_REVOKE_DELAY_MS: 40000 },
  "./worker": { exposeWorker: FUNCTION, createWorkerClient: FUNCTION },
  "./render": { createRenderSheet: FUNCTION, renderCell: FUNCTION, rangeAsTsv: FUNCTION },
  "./format": { formatValue: FUNCTION, formatCell: FUNCTION },
  "./import": { importDataset: FUNCTION, detectHeader: FUNCTION, parseNumber: FUNCTION, mapColumns: FUNCTION },
};

// A string only that subpath's code contains, so the tree-shaking check can
// tell whether a bundle kept it.
export const MARKERS = {
  "./read": "SHARED_FORMULA_UNRESOLVED",
  "./csv": "CSV_STRAY_QUOTE",
  "./dom": "[data-export-ignore]",
  "./worker": "javascript-excel/worker",
  "./render": "Not a RenderSheet",
  "./format": "x-sysdate",
  "./import": "DATE_ORDER_AMBIGUOUS",
};

const missing = SUBPATHS.filter((s) => !(s in expected));
if (missing.length) throw new Error(`no expectation for subpath ${missing.join(", ")}`);

export const CHECKS = SUBPATHS.flatMap((sub) =>
  Object.entries(expected[sub]).map(([name, value]) => ({ spec: specifier(sub), name, value })),
);

/** JS expression that is true when `expr` matches the expectation. */
export const runtimeCheck = (expr, value) =>
  value === FUNCTION ? `typeof ${expr} === "function"` : `${expr} === ${JSON.stringify(value)}`;

export const run = (cmd, args, cwd) => {
  try {
    return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    if (err.stdout) process.stdout.write(err.stdout);
    if (err.stderr) process.stderr.write(err.stderr);
    throw err;
  }
};
export const step = (msg) => console.log(`\n== ${msg}`);

/** `npm pack` the package into `work` and install the tarball into `work/consumer`. */
export function packAndInstall(work) {
  const packed = JSON.parse(run("npm", ["pack", "--json", "--pack-destination", work], pkgDir))[0];
  const tarball = join(work, packed.filename);
  const app = join(work, "consumer");
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "consumer", private: true }));
  run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", tarball], app);
  const installed = JSON.parse(
    readFileSync(join(app, "node_modules", pkg.name, "package.json"), "utf8"),
  );
  return { packed, app, installed };
}

/**
 * Model types under `exactOptionalPropertyTypes` (runTsc turns it on): every
 * optional model property is declared `prop?: T | undefined`, so a consumer
 * may pass an explicit `undefined`, as conditional object literals do.
 */
const MODEL_FIXTURE = `
import type { Cell, Font, Style, Workbook } from ${JSON.stringify(pkg.name)};
import { cellText, sanitizeSheetName, toBlob, toUint8Array, validateSheetName, type SheetNameProblem } from ${JSON.stringify(pkg.name)};
const maybe = (on: boolean): true | undefined => (on ? true : undefined);
const font: Font = { bold: maybe(false), size: undefined, color: undefined, underline: undefined };
const style: Style = { font, fill: undefined, numFmt: undefined, protection: { locked: undefined } };
const cell: Cell = { value: 1, formula: undefined, style, hyperlink: { target: "https://example.com", tooltip: undefined } };
const wb: Workbook = {
  sheets: [{
    name: "S",
    rows: [[cell, undefined, "x"]],
    view: { freeze: { rows: 1, cols: undefined }, zoom: undefined },
    print: { fitTo: { width: 1, height: undefined }, margins: { left: undefined } },
    state: undefined,
  }],
  activeSheet: undefined,
  properties: { title: undefined, custom: undefined },
  calc: { fullCalcOnLoad: undefined },
};
void wb;
// The writer's declarations: BlobType resolves to the DOM Blob, and a DOM AbortSignal fits AbortSignalLike.
// (No async/await: TS 5.x bundler mode defaults to an ES5 target without the Promise constructor.)
function write(w: Workbook): [Promise<Blob>, Promise<Uint8Array>] {
  return [toBlob(w), toUint8Array(w, { signal: new AbortController().signal, sharedStrings: undefined })];
}
void write;
// Sheet features and helpers.
const features: Workbook = {
  definedNames: [{ name: "Rate", ref: "S!$A$1", sheet: undefined }],
  sheets: [{
    name: sanitizeSheetName("a/b"),
    rows: [[{ value: "x", hyperlink: { location: "S!A1", tooltip: undefined } }]],
    colProps: [{ width: "auto" }, { width: { wpx: 64 } }, undefined],
    rowProps: [{ height: 20, outlineLevel: undefined }],
    merges: ["A1:B1"],
    view: { freeze: { rows: 1 }, rightToLeft: undefined },
    print: { fitTo: { width: 1 }, orientation: "landscape" },
  }],
};
const sheetNameProblem: SheetNameProblem | null = validateSheetName("ok");
const plainText: string = cellText({ value: 1 }, { dateZone: "utc" });
function writeFeatures(): Promise<Uint8Array> {
  return toUint8Array(features, { hyperlinkSchemes: ["https"] });
}
void sheetNameProblem;
void plainText;
void writeFeatures;
// javascript-excel/dom: TableElement resolves to the DOM's HTMLTableElement.
import { download, fromTable, type FromTableOptions } from ${JSON.stringify(`${pkg.name}/dom`)};
const tableOptions: FromTableOptions = {
  styles: "computed",
  header: 2,
  autoWidth: { max: 40, sampleRows: undefined },
  hyperlinkSchemes: ["https"],
  onWarning: (w) => void w.code,
  cell: (el, ctx) => (ctx.header ? undefined : (el as HTMLTableCellElement).textContent ?? undefined),
};
function exportTable(t: HTMLTableElement): void {
  const sheet = fromTable(t, tableOptions);
  download(new Uint8Array(0), \`\${sheet.name}.xlsx\`);
}
void exportTable;
// Dataset builders (§4.3): T is inferred from data, so accessors are typed.
import { fromDataset, fromDatasets, toDataset, type ColumnDef, type DatasetResult } from ${JSON.stringify(pkg.name)};
interface Person { name: string; joined: Date; sales: { q1: number } }
const people: Person[] = [{ name: "Ada", joined: new Date(0), sales: { q1: 1 } }];
const show = false;
const personColumns: Array<ColumnDef<Person> | false> = [
  { title: "Name", key: "name", width: "auto" },
  show && { title: "Hidden", key: "name" },
  { title: "Sales", children: [{ title: "Q1", path: "sales.q1", numFmt: "#,##0.00", total: "sum" }] },
  { title: "Year", value: (p, { rowIndex }) => p.joined.getFullYear() + rowIndex, type: "number", total: ({ range }) => ({ formula: \`MAX(\${range})\` }) },
];
const datasetSheet = fromDataset({ columns: personColumns, data: people }, { freezeHeader: true, autoFilter: true, autoWidth: { max: 40 }, rowStyle: (p) => (p.name ? undefined : { fill: "FFFF00" }), onWarning: (w) => void w.ref });
const stacked = fromDatasets([{ data: people }, { data: [[1, 2]], offset: { rows: 2, cols: undefined } }, { data: [[3]], placement: "right" }, { data: [[4]], placement: undefined }], { gap: 1 });
// @ts-expect-error placement is 'below' or 'right'
fromDatasets([{ data: people, placement: "left" }]);
const imported: DatasetResult = toDataset(stacked, { headerRow: 0, values: "value" });
void datasetSheet;
void imported;
// The shared types are the same from the core entry and from /csv.
import type { AbortSignalLike as CoreSignal, BlobType as CoreBlob, ExcelWarning as CoreWarning } from ${JSON.stringify(pkg.name)};
import type { AbortSignalLike as CsvSignal, BlobType as CsvBlob, ExcelWarning as CsvWarning } from ${JSON.stringify(`${pkg.name}/csv`)};
declare const shared: [CoreSignal, CoreBlob, CoreWarning, CsvSignal, CsvBlob, CsvWarning];
const sameTypes: [CsvSignal, CsvBlob, CsvWarning, CoreSignal, CoreBlob, CoreWarning] = [shared[0], shared[1], shared[2], shared[3], shared[4], shared[5]];
void sameTypes;
`;

/**
 * CSV API usage: option and result types resolve, the result is typed, and a
 * Blob-or-structural return type is usable without DOM types.
 */
const READ_FIXTURE = `
import { read, readSheetNames, detectFormat, DEFAULT_READ_LIMITS, type ReadResult, type ReadOptions, type ReadLimits, type DetectedFormat } from ${JSON.stringify(`${pkg.name}/read`)};
const ropts: ReadOptions = { sheets: ["Sheet1", 0], styles: true, dates: "date", dateZone: "utc", richText: undefined, rawText: true, limits: { maxCells: 10 }, signal: undefined, onWarning: (w) => void w.code };
const pending: Promise<ReadResult> = read(new Uint8Array(0), ropts);
const lim: number = (DEFAULT_READ_LIMITS satisfies Readonly<ReadLimits>).maxRatio;
// A complete ReadLimits object written for 2.0 (before maxXmlTokenLength) still compiles.
const full20: ReadLimits = { maxInputBytes: 1, maxEntries: 1, maxEntryBytes: 1, maxTotalBytes: 1, maxRatio: 1, maxXmlDepth: 1, maxCells: 1, maxSharedStrings: 1, maxWarnings: 1 };
const tokenMax: number = DEFAULT_READ_LIMITS.maxXmlTokenLength;
// A complete ReadLimits object written for 2.1 (before maxSheets) still compiles.
const full21: ReadLimits = { maxInputBytes: 1, maxEntries: 1, maxEntryBytes: 1, maxTotalBytes: 1, maxRatio: 1, maxXmlDepth: 1, maxXmlTokenLength: 1, maxCells: 1, maxSharedStrings: 1, maxWarnings: 1 };
const sheetsMax: number = DEFAULT_READ_LIMITS.maxSheets;
const itemsMax: number = DEFAULT_READ_LIMITS.maxItems;
const itemsLimited: ReadOptions = { limits: { maxItems: 1000 } };
void itemsMax; void itemsLimited;
const sheetNamesLimited: Promise<unknown> = readSheetNames(new Uint8Array(0), { limits: { maxSheets: 5 } });
void full20; void tokenMax; void full21; void sheetsMax; void sheetNamesLimited;
// A complete ReadLimits object written for 2.2 (before maxCellTextLength) still compiles.
const full22: ReadLimits = { maxInputBytes: 1, maxEntries: 1, maxEntryBytes: 1, maxTotalBytes: 1, maxRatio: 1, maxXmlDepth: 1, maxXmlTokenLength: 1, maxSheets: 1, maxCells: 1, maxItems: 1, maxSharedStrings: 1, maxWarnings: 1 };
const cellTextMax: number = DEFAULT_READ_LIMITS.maxCellTextLength;
const cellTextLimited: ReadOptions = { limits: { maxCellTextLength: 32_767 } };
void full22; void cellTextMax; void cellTextLimited;
// A complete ReadLimits object written for 2.3 (before maxColumns) still compiles.
const full23: ReadLimits = { maxInputBytes: 1, maxEntries: 1, maxEntryBytes: 1, maxTotalBytes: 1, maxRatio: 1, maxXmlDepth: 1, maxXmlTokenLength: 1, maxSheets: 1, maxCells: 1, maxItems: 1, maxSharedStrings: 1, maxCellTextLength: 1, maxWarnings: 1 };
const columnsMax: number = DEFAULT_READ_LIMITS.maxColumns;
const columnsLimited: ReadOptions = { limits: { maxColumns: 256 } };
void full23; void columnsMax; void columnsLimited;
import { inspect, type InspectOptions, type InspectResult, type InspectedSheet, type InspectFormat } from ${JSON.stringify(`${pkg.name}/read`)};
const iopts: InspectOptions = { limits: { maxColumns: 256, maxCells: 1_000_000 }, signal: undefined };
const checked: Promise<InspectResult> = inspect(new Uint8Array(0), iopts);
checked.then((r) => { const f: InspectFormat = r.format; const s: InspectedSheet | undefined = r.sheets[0]; const kinds: string[] = r.partKinds; const n: number = r.cells + r.parts + r.inflatedBytes + r.sharedStrings + (s?.cells ?? 0); const code: string | undefined = r.warnings[0]?.code; void f; void kinds; void n; void code; }, () => {});
import { importDataset, type DroppedIssues, type ImportDatasetResult } from ${JSON.stringify(`${pkg.name}/import`)};
const imp: Promise<ImportDatasetResult> = importDataset("a", { maxIssues: 10, limits: { maxCellTextLength: 100 } });
imp.then((r) => { const d: DroppedIssues | undefined = r.meta.droppedIssues; void d; }, () => {});
const fmt: Promise<DetectedFormat> = detectFormat(new ArrayBuffer(0));
const names: Promise<Array<{ name: string; index: number; state: "visible" | "hidden" | "veryHidden" }>> = readSheetNames(new Uint8Array(0));
pending.then((r) => { const v = r.workbook.sheets[0]?.rows[0]?.[0]?.value; const t: string | undefined = r.workbook.sheets[0]?.rows[0]?.[0]?.type; const raw: string | undefined = r.workbook.sheets[0]?.rows[0]?.[0]?.rawText; void v; void t; void raw; }, () => {});
void lim; void fmt; void names;
`;

const WORKER_FIXTURE = `
import { createWorkerClient, exposeWorker, type WorkerClient } from ${JSON.stringify(`${pkg.name}/worker`)};
declare const domWorker: Worker;
const client: WorkerClient = createWorkerClient(domWorker);
const ac = new AbortController();
const bytes: Promise<Uint8Array> = client.write({ sheets: [{ name: "S", rows: [[1]] }] }, { signal: ac.signal, onProgress: (p) => void p.ratio, transfer: undefined });
const fromWorker = client.read(new Uint8Array(0), { transfer: true, onWarning: (w) => void w.code });
const asText: Promise<string> = client.toCsv([["a"]]);
void bytes; void fromWorker; void asText; void exposeWorker;
import { importDataset as importFile, parseDate, type ImportLocale } from ${JSON.stringify(`${pkg.name}/import`)};
const meterLocale: ImportLocale = { decimal: ",", group: ".", dateOrder: "DMY", twoDigitYearPivot: 30 };
const twoDigit: Date | undefined = parseDate("31.10.26", { order: "DMY", zone: undefined, twoDigitYearPivot: 30 });
void importFile("d\\n31.10.26", { locale: meterLocale }); void twoDigit;
`;

const RENDER_FIXTURE = `
import { createRenderSheet, edge, hasStoredRowHeight, rangeAsTsv, renderCell, rowAt, setRowHeights, sheetSettings, type RenderCell, type RenderFormatter, type RenderOptions, type RenderSheet } from ${JSON.stringify(`${pkg.name}/render`)};
import { resolveColor, type Cell as RCell, type Workbook as RWorkbook } from ${JSON.stringify(pkg.name)};
declare const book: RWorkbook<RCell>;
const renderFmt: RenderFormatter = (cell, o) => ({ text: String(cell.value ?? ""), align: o.locale ? "right" : undefined });
const renderOpts: RenderOptions = { format: renderFmt, locale: "de-DE", margin: { rows: 10, cols: undefined }, hyperlinkSchemes: ["https"] };
const rs: RenderSheet = createRenderSheet(book, 0, renderOpts);
const rc: RenderCell | null = renderCell(rs, 0, 0);
const bg: string | undefined = rc?.style.background.kind === "solid" ? rc.style.background.color : undefined;
const where: { row: number; col: number } = edge(rs, { row: 0, col: 0 }, "down");
const tsv: string = rangeAsTsv(rs, { start: where, end: where }, { values: "raw" });
const frozen: number = sheetSettings(rs).freeze.rows + rowAt(rs, 100);
const grew: boolean = setRowHeights(rs, [[0, 40]]) && !hasStoredRowHeight(rs, 0);
void grew;
const argb: string = resolveColor({ theme: 4, tint: 0.4 }, { theme: book.theme, indexedColors: book.indexedColors });
void bg; void tsv; void frozen; void argb;
`;

const FORMAT_FIXTURE = `
import { formatCell, formatValue, type FormatOptions, type FormattedValue } from ${JSON.stringify(`${pkg.name}/format`)};
const fopts: FormatOptions = { locale: "de-DE", date1904: undefined, dateZone: "utc", generalWidth: 11, indexedColors: undefined };
const shown: FormattedValue = formatValue(1234.5, "#,##0.00", fopts);
const fromCell: string = formatCell({ value: 45306, style: { numFmt: 14 } }).text;
const red: string | undefined = formatValue(-1, "0;[Red]-0").color;
const align: "left" | "center" | "right" = shown.align;
void fromCell; void red; void align;
`;

const CSV_FIXTURE = `
import { parseCsv, readCsv, toCsv, toCsvBlob, type CsvParseResult, type CsvWriteOptions } from ${JSON.stringify(`${pkg.name}/csv`)};
const parsed: CsvParseResult = parseCsv("a,b\\r\\n1,2\\r\\n", { delimiter: "auto", inferTypes: true, mode: undefined });
const parsedLimited: CsvParseResult = parseCsv("a", { maxCellTextLength: 10, maxFieldBytes: 30 });
void parsedLimited;
const parsedNarrow: CsvParseResult = parseCsv("a", { maxColumns: 256 });
void parsedNarrow;
const first: string | number | boolean | Date | object | undefined = parsed.rows[0]?.[0];
const opts: CsvWriteOptions = { delimiter: ";", bom: undefined, escapeFormulas: true, dates: (d: Date) => d.toISOString() };
const text: string = toCsv([["x", 1, true, null, undefined, { value: 2, formula: "A1*2" }]], opts);
const size: number = toCsvBlob([["x"]]).size;
const later: Promise<CsvParseResult> = readCsv(text, { encoding: "utf-8", signal: undefined, delimiterCandidates: [";", ",", "\\t"] as const });
void first; void size; void later;
`;

/**
 * The TypeScript consumer fixture. Each export is assigned to its literal
 * type, so a missing declaration (`any`, TS7016 under --strict) or a wrong
 * type fails the check. The same source is written as .mts (node16/nodenext
 * ESM), .cts (node16/nodenext CJS) and .ts (bundler).
 */
export function writeTypeFixture(app) {
  const typed =
    CHECKS.map(
      ({ spec, name, value }, i) =>
        `import { ${name} as v${i} } from ${JSON.stringify(spec)};\n` +
        `const t${i}: ${value === FUNCTION ? "(...args: never[]) => unknown" : JSON.stringify(value)} = v${i};\nvoid t${i};`,
    ).join("\n") +
    "\n" +
    MODEL_FIXTURE +
    CSV_FIXTURE +
    RENDER_FIXTURE +
    FORMAT_FIXTURE +
    READ_FIXTURE +
    WORKER_FIXTURE;
  writeFileSync(join(app, "esm.mts"), typed);
  writeFileSync(join(app, "cjs.cts"), typed);
  writeFileSync(join(app, "bundler.ts"), typed);
}

/** Module resolution modes a consumer must be able to use (see docs/api.md). */
export const TS_MODES = [
  { label: "node16", args: ["--module", "node16", "--moduleResolution", "node16", "esm.mts", "cjs.cts"] },
  { label: "nodenext", args: ["--module", "nodenext", "--moduleResolution", "nodenext", "esm.mts", "cjs.cts"] },
  { label: "bundler", args: ["--module", "esnext", "--moduleResolution", "bundler", "bundler.ts"] },
];

/** Path to the `tsc` binary of the TypeScript package installed at `tsDir`. */
export function tscBin(tsPkgJsonPath) {
  // TypeScript 7 no longer exports `bin/tsc` through its exports map, so use
  // the package's own `bin` field.
  const tsPkg = JSON.parse(readFileSync(tsPkgJsonPath, "utf8"));
  return { tsc: join(dirname(tsPkgJsonPath), tsPkg.bin.tsc), version: tsPkg.version };
}

/** Type-check the fixture in `app` with `tsc` under one resolution mode. */
export function runTsc(tsc, app, mode) {
  return run(process.execPath, [tsc, "--strict", "--exactOptionalPropertyTypes", "--noEmit", "--pretty", "false", ...mode.args], app);
}
