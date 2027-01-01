# javascript-excel 2.0: API design

Status: **approved** (2026-11-16). This is the design that implementation follows. §12 records the decisions taken in review. Any change to the design is made by editing this document in a PR.

Conventions in this document:

- `[to verify]` marks an OOXML or platform fact that must be checked against ECMA-376 or a real file before the code relies on it. Most were resolved by the manual check in [conformance.md](conformance.md), which names the corpus file that checks each one and records the result. That check was done in Excel for Mac on 2026-11-17; Excel for Windows and Apple Numbers were not checked by hand. Facts it confirmed say *(confirmed in Excel for Mac, 2026-11-17)*.
- `[placeholder, set in JSE-n]` marks a number that has not been measured. The task named sets it.
- `JSE-n` names the implementation task of this rewrite that owns a decision (JSE-2 zip and model, JSE-3 writer, JSE-4 sheet features, JSE-5 CSV, JSE-6 reader, JSE-7 DOM, JSE-8 performance and worker, JSE-9 conformance).
- ECMA-376 references are to Part 1 (Fundamentals and Markup Language Reference), 5th edition, transitional schema, unless stated otherwise.

## Contents

1. [Goals, non-goals, out of scope](#1-goals-non-goals-out-of-scope)
2. [Entry points](#2-entry-points)
3. [Data model](#3-data-model)
4. [Builders and helpers](#4-builders-and-helpers)
5. [Write, read, CSV, DOM, worker, import, format and render APIs](#5-write-read-csv-dom-worker-import-format-and-render-apis)
6. [Zip codec](#6-zip-codec)
7. [Errors and warnings](#7-errors-and-warnings)
8. [Security model](#8-security-model)
9. [Versioning, compatibility, runtime support](#9-versioning-compatibility-runtime-support)
10. [Worked examples](#10-worked-examples)
11. [Appendix: OOXML reference tables](#11-appendix-ooxml-reference-tables)
12. [Design decisions](#12-design-decisions)
13. [Roadmap beyond 2.0](#13-roadmap-beyond-20)

---

## 1. Goals, non-goals, out of scope

### Goals

1. **Read and write `.xlsx`** (Office Open XML SpreadsheetML, transitional) **and `.csv`** (RFC 4180) from one typed model.
2. **100% TypeScript**, strict mode, with the public types as the primary documentation.
3. **Zero runtime dependencies.** Zip container and CRC-32 in-house; deflate/inflate through the platform's `CompressionStream` / `DecompressionStream`.
4. **Runs everywhere modern JS runs:** browsers, Web Workers, Node. No framework dependency, and no access to `window`, `document` or any other global at import time (SSR-safe).
5. **Tree-shakable:** a writer-only user never ships the reader, the CSV code or the DOM code (§2).
6. **Safe on untrusted input:** the reader enforces zip-bomb, XML and memory limits by default (§8).
7. **Serve the consumers:** dataset export (`{ columns, data }`), HTML table export, file import back to `{ columns, data }`, and a future read-only viewer that needs styles, merges, sizes, freeze panes, number formats and formula text with cached values.
8. **Faithful output:** files open in Excel (Windows and Mac), LibreOffice, Numbers and Google Sheets without a repair prompt.

### Non-goals for 2.0

The first two are later phases (§13), not permanent exclusions.

- **Lossless round-trip of arbitrary files.** `write(read(file))` keeps everything in the model below. Parts the model does not cover (charts, drawings, pivots, comments, and so on) are dropped, with a warning on read. There is no "pass unknown parts through" mode in 2.0; preserving unknown parts is planned for 2.x.
- **Formula evaluation.** Formulas are stored as text with their cached values. Evaluation is a separate, later module (3.x).
- **A synchronous API.** All file I/O is `async` (§6).
- **Pixel-exact layout.** Column widths, auto-width and row heights use the spec's character-width formulas, not font metrics.
- **Compatibility with the 1.x API.** 2.0 is a rewrite. The 1.x constructor that took injected `jszip` / `saveAs` instances is gone.

### Out of scope for 2.0

The project's end goal is to read, write and view every kind of Excel and CSV file. Everything below is therefore a **phase boundary, not a permanent non-goal**: §13 places each item in a later phase, and 2.0's design must not close the door on any of them.

| Feature | Notes |
|---|---|
| `.xls` (BIFF8, Excel 97–2003) | The reader detects it and throws `UNSUPPORTED_FORMAT`. |
| `.xlsb` (binary workbook) | Detected, `UNSUPPORTED_FORMAT`. |
| `.ods` (OpenDocument) | Detected, `UNSUPPORTED_FORMAT`. |
| Charts, images, drawings, shapes | Dropped on read with a warning. |
| Pivot tables, slicers, timelines | Dropped on read with a warning. |
| Macros (`.xlsm` VBA projects) | An `.xlsm` file is read as a workbook without its VBA part; the writer never produces `.xlsm`. |
| Encrypted or password-protected files | Detected (they are CFB containers, not zip), `UNSUPPORTED_FORMAT`. |
| Formula evaluation | Stored formulas and cached values only. |
| Also not in 2.0 (planned later) | Data validation, conditional formatting, comments/notes, Excel tables (ListObjects), sheet/workbook protection, sparklines, external links, streaming row-by-row reader and writer. |

---

## 2. Entry points

One npm package, `javascript-excel`, with subpath exports. `package.json` declares `"sideEffects": false`. Every module is free of top-level side effects, so bundlers can drop anything not imported.

| Entry | Exports | Pulls in | Tree-shaking intent |
|---|---|---|---|
| `javascript-excel` | Model types; address, date, colour and style helpers; `fromDataset`, `fromDatasets`, `toDataset`; xlsx writer: `toUint8Array`, `toBlob`; error classes and `isExcelError` | Zip writer, XML writer | The default "build a file" path. No reader, no CSV, no DOM. |
| `javascript-excel/read` | `read`, `readSheetNames`, `detectFormat`, `inspect`, `ReadOptions`, `ReadLimits`, `DEFAULT_READ_LIMITS`, `InspectOptions`, `InspectResult` | Zip reader, XML pull tokenizer | Only apps that open files pay for the reader. |
| `javascript-excel/csv` | `parseCsv`, `readCsv`, `toCsv`, `toCsvBlob`, option types | Nothing from the xlsx code | CSV-only apps ship a few kB of CSV code and the model types. |
| `javascript-excel/dom` | `fromTable`, `download` | DOM APIs, called only inside functions | The only module that touches `document`. Safe to import during SSR; calling it without a DOM throws `ENVIRONMENT_UNSUPPORTED`. |
| `javascript-excel/worker` | `exposeWorker` (worker side), `createWorkerClient` (main-thread side) | Writer and reader, inside the worker only | Moves big jobs off the main thread. Main-thread code that imports only `createWorkerClient` does not ship the engine. |
| `javascript-excel/import` | `importDataset`, `detectHeader`, `inferColumnTypes`, `coerceColumns`, `parseNumber`, `parseDate`, `mapColumns`, `applyMapping`, option and result types | Reader and CSV reader | Importing user files into `{ columns, data }` (§5.6). Apps that only write never load it. |
| `javascript-excel/format` | `formatValue`, `formatCell`, `FormatOptions`, `FormattedValue` | Format-code parser and renderer; locale data from `Intl` | Only apps that show formatted values (viewers, previews) pay for it. |
| `javascript-excel/render` | `createRenderSheet` and its geometry, cell, navigation and copy functions (§5.8) | Nothing from the reader or writer; number formatting only through the `format` option | Only viewers pay for it. |

Rules:

- Deep imports (`javascript-excel/dist/...`) are not part of the API, and the `exports` map blocks them.
- Both ESM and CJS builds ship. Because of the dual-package hazard, `instanceof ExcelError` can fail when ESM and CJS copies are mixed in one app, so the documented check is `isExcelError(err)` or `err.code` (§7).
- Types are exported from the entry that uses them. Shared model types are re-exported from every entry, so `import type { Workbook } from 'javascript-excel/read'` works.

---

## 3. Data model

### 3.1 Principles

- **Plain data, no classes.** A `Workbook` is a tree of plain objects, arrays, strings, numbers, booleans and `Date`s. It is therefore `structuredClone`-able and can be sent to a worker with `postMessage`. Behaviour lives in free functions.
- **One model for read and write.** The writer accepts loose input (`CellInput`). The reader returns the normalised form (`Cell`), which is also valid writer input.
- **Zero-based indices, A1 strings for references.** `rows[0][0]` is cell `A1`. Ranges and references in the model are A1 strings (`'A1:C3'`). Helpers convert between them (§4.1).
- **Sparse by design.** `rows` and each row's cells are arrays that may have holes. A hole is "no cell".
- **Unknown fields are ignored** by the writer, so the model can grow in minor releases (§9).
- **Optional means `undefined` is allowed:** every optional property is declared `prop?: T | undefined`, so consumers with `exactOptionalPropertyTypes` can pass an explicit `undefined`, which the writer treats as absent. Declarations below omit the `| undefined` for brevity.

### 3.2 Workbook

```ts
/** C is the cell type: CellInput for writer input, Cell for reader output. */
export interface Workbook<C = CellInput> {
  sheets: Sheet<C>[];                 // at least one sheet (NO_SHEETS otherwise)
  /** Index into `sheets` of the sheet shown when the file opens. Default 0. Must not be hidden. */
  activeSheet?: number;
  /** Use the 1904 date system (workbookPr/@date1904). Default false (1900 system). */
  date1904?: boolean;
  properties?: DocProperties;
  definedNames?: DefinedName[];
  /** Workbook default font, used for fonts[0] in styles.xml and for width maths. Default Calibri 11. */
  defaultFont?: Font;
  /** Reader output only: theme colours and fonts, for resolving theme colours (§3.5.6). Ignored on write in 2.0. */
  theme?: Theme;
  /** Reader output only: a custom indexed palette from styles.xml/colors, if the file has one. */
  indexedColors?: string[];           // ARGB, index 0..63
  /** Calculation flags (calcPr). */
  calc?: { fullCalcOnLoad?: boolean | 'auto' }; // write default 'auto', see §5.1
}

export interface DocProperties {
  // docProps/core.xml (Dublin Core and OPC core properties)
  title?: string;
  subject?: string;
  creator?: string;
  keywords?: string;
  description?: string;
  lastModifiedBy?: string;
  category?: string;
  created?: Date;                      // write default: now
  modified?: Date;                     // write default: now
  // docProps/app.xml (extended properties)
  company?: string;
  manager?: string;
  application?: string;                // write default 'javascript-excel'
  // docProps/custom.xml. An array (not an object keyed by name) so file-supplied names are never object keys.
  // On write, each name is 1 to 255 characters, unique ignoring case, and holds no character XML 1.0 cannot
  // store (U+0000 to U+001F other than TAB, LF and CR; U+FFFE; U+FFFF; a lone surrogate): INVALID_PROPERTY.
  custom?: Array<{ name: string; value: string | number | boolean | Date }>;
}

export interface DefinedName {
  name: string;                        // e.g. 'TaxRate', '_xlnm.Print_Area'
  /** Formula text without '=': "'Sheet 1'!$A$1:$B$4" */
  ref: string;
  /** Sheet index when the name is local to a sheet (localSheetId). */
  sheet?: number;
  hidden?: boolean;
  comment?: string;
}
```

**Defined names** follow Excel's rules (`INVALID_DEFINED_NAME` otherwise): the name starts with a letter, `_` or `\`, continues with letters, digits, `.`, `_`, `\` or `?`, is at most 255 characters, and is not a cell reference (`A1`, `XFD1048576`), an R1C1 reference or `R`/`C` on its own. Names are unique per scope (workbook, or `sheet`), case-insensitively, and `ref` is formula text, not validated further. Names starting with `_xlnm.` are reserved for the writer.

Print areas, print titles and the autofilter database are defined names in OOXML (`_xlnm.Print_Area`, `_xlnm.Print_Titles`, `_xlnm._FilterDatabase`). The model exposes them as sheet properties (§3.6, §3.7). The writer generates those defined names, and the reader maps them back and does not repeat them in `definedNames`.

### 3.3 Sheet

```ts
export interface Sheet<C = CellInput> {
  /** Validated on write, see "Sheet names" below. */
  name: string;
  /** rows[r][c]; both levels may be sparse. Max 1,048,576 rows x 16,384 columns. */
  rows: Array<Array<C | undefined> | undefined>;
  /** Per-row properties, indexed like `rows`. */
  rowProps?: Array<RowProps | undefined>;
  /** Per-column properties, index 0 = column A. */
  colProps?: Array<ColumnProps | undefined>;
  /** Merged ranges, A1 strings: ['A1:C1']. Must not overlap. */
  merges?: string[];
  autoFilter?: string;                 // range, e.g. 'A1:F1'
  /** Reader output only: the criteria stored with autoFilter (§3.6). Absent when no column is filtered and no sort is stored. Ignored on write. */
  autoFilterState?: AutoFilterState;
  view?: SheetView;
  print?: PrintSetup;
  state?: 'visible' | 'hidden' | 'veryHidden';  // default 'visible'
  tabColor?: Color;
  /** Default column width in characters (sheetFormatPr/@defaultColWidth). */
  defaultColWidth?: number;
  /** Default row height in points (sheetFormatPr/@defaultRowHeight). */
  defaultRowHeight?: number;
  /** Style applied under column, row and cell styles on write (§3.5.7). Not produced by the reader. */
  defaultStyle?: Style;
  /** Reader output only: the used range computed from the cells read, e.g. 'A1:F120'. */
  dimension?: string;
}

export interface RowProps {
  height?: number;                     // points, 0..409
  hidden?: boolean;
  style?: Style;
  outlineLevel?: number;               // 0..7
  collapsed?: boolean;
}

export interface ColumnProps {
  width?: ColumnWidth;
  hidden?: boolean;
  style?: Style;
  outlineLevel?: number;               // 0..7
  collapsed?: boolean;
}

/**
 * number or { wch } = width in characters, as Excel's UI shows it (8.43 is the Calibri 11 default).
 * { wpx }           = width in pixels at 96 dpi.
 * 'auto'            = estimated by the writer from the column's text.
 * Reader output is always a number in characters.
 */
export type ColumnWidth = number | { wch: number } | { wpx: number } | 'auto';
```

**Column width conversion** (ECMA-376 §18.3.1.13, `col/@width`). The file stores the width including padding. With the maximum digit width `MDW` of the default font:

- characters to file width: `width = Truncate((wch * MDW + 5) / MDW * 256) / 256`
- pixels to file width: `width = Truncate(((wpx - 5) / MDW) * 100 + 0.5) / 100`, then the formula above
- file width to pixels (reader): `wpx = Truncate(((256 * width + Truncate(128 / MDW)) / 256) * MDW)`

`MDW = 7` px for Calibri 11, the default font. With it, the formula turns Excel's default 8.43 characters into `width="9.140625"`, the value Excel files carry for default-width columns (unit-tested). Excel shows the widths the model asks for, in characters *(confirmed in Excel for Mac, 2026-11-17; conformance.md, `13-columns-rows`)*. Pixel widths depend on the platform and were not checked. The writer uses `MDW = 7` whatever the default font is `[to verify for other default fonts]`. The model's character unit is the one Excel's UI shows. The maximum width is 255 characters.

- **`'auto'`** measures `cellText()` of every cell in the column (the widest line; East Asian wide characters and emoji count two), adds 2 characters of padding and clamps the result to 8.43..60 characters. 60 is a readability choice made in JSE-4, not a measurement. It writes `bestFit="1"`. Number formats and fonts are not taken into account.
- **Width 0** also writes `hidden="1"`, as Excel does for a zero-width column. A row `height` of 0 likewise hides the row.
- **Columns without `colProps`** get no `<col>` element, unless the sheet has a `defaultStyle`, which is written as a `<col>` covering those columns through `XFD`. Consecutive columns with identical properties share one `<col min max>`. Column and row styles are written on `<col style>` and `<row s customFormat>` as well as being merged into the cells (§3.5.7).
- Every `colProps` and `rowProps` field is validated (`INVALID_SHEET_PROPERTY`): widths 0..255 characters, heights 0..409 points, `outlineLevel` 0..7, booleans. `sheetFormatPr` carries the default sizes and the highest outline levels.

**Sheet names.** The writer throws `INVALID_SHEET_NAME` unless the name:

- is 1 to 31 characters long. Excel counts code points: it accepts 30 x's and 😀, which is 31 code points and 32 UTF-16 units *(confirmed in Excel for Mac, 2026-11-17; conformance.md, 17-workbook)*. `validateSheetName`, the writer and `sanitizeSheetName` count code points too (from 2.0.0-beta.1; before, they counted UTF-16 units and rejected such names);
- contains none of `\ / ? * [ ] :`;
- contains no character XML 1.0 cannot store: U+0000 to U+001F other than TAB, LF and CR, U+FFFE, U+FFFF, or a surrogate that is not part of a pair (since 2.8.0; `problem: 'forbidden-char'`, and the message names the character as `U+hhhh`). The file has no escape for them in a sheet name: before 2.8.0 the writer dropped them, so `'A\u0001'` was written as `A`, next to a sheet `A` as a second `A`, `'\u0001'` as an empty name, and a print area or autofilter of such a sheet pointed at a name the file did not have. TAB, LF, CR, U+007F to U+009F and characters outside the Basic Multilingual Plane (as surrogate pairs) are accepted and written unchanged;
- does not start or end with an apostrophe `'`;
- is not `History`, which Excel reserves: renaming a tab to it gives "History is a reserve word" *(confirmed in Excel for Mac, 2026-11-17; conformance.md, 17-workbook)*. The check ignores case (`history`, `HISTORY`); only `History` itself was tried in Excel.

Names must be unique, compared case-insensitively (`DUPLICATE_SHEET_NAME`). `sanitizeSheetName()` (§4.6) makes any string valid.

### 3.4 Cells

```ts
/** What the writer accepts in a cell slot. */
export type CellInput = CellValue | Cell | null | undefined;

/** Bare values. A string is always text, even when it starts with '='. Only `Cell.formula` makes a formula. */
export type CellValue = string | number | boolean | Date | CellErrorValue | RichText;

export interface CellErrorValue { error: ErrorCode }
export interface RichText { richText: RichTextRun[] }
export interface RichTextRun { text: string; font?: Font }

export type ErrorCode =
  | '#NULL!' | '#DIV/0!' | '#VALUE!' | '#REF!' | '#NAME?' | '#NUM!' | '#N/A';

export type CellType = 'string' | 'number' | 'boolean' | 'date' | 'error' | 'richText' | 'empty';

export interface Cell {
  /** Literal value, or the cached result when `formula` is set. null/undefined = empty (styled if `style` is set). */
  value?: CellValue | null;
  /** Formula text without the leading '='. A leading '=' is accepted on write and stripped. */
  formula?: string;
  /** Array formula (CSE) range, e.g. 'D1:D3'; set on the anchor cell only. The range starts at this cell; written in normal form. */
  arrayRef?: string;
  /**
   * Reader: always set; describes `value` (for formulas, the cached value).
   * Writer: optional. If set, it must match `value` (INVALID_CELL otherwise). It is a check, not a coercion.
   */
  type?: CellType;
  /** Reader output with ReadOptions.rawText only: the <v> text of a number or ISO-date cell as stored, e.g. '50.30'. Ignored on write. */
  rawText?: string;
  style?: Style;
  hyperlink?: Hyperlink;
}

export type Hyperlink =
  | string                                         // external URL, shorthand for { target }
  | { target: string; tooltip?: string }           // external: http(s), mailto, ...
  | { location: string; tooltip?: string };        // internal: "'Sheet 2'!A1" or a defined name
```

How each value is written:

| Input | SpreadsheetML | Notes |
|---|---|---|
| `string` | `t="s"` (shared string) or `t="inlineStr"` | Text, never parsed. Max 32,767 characters (`STRING_TOO_LONG`). |
| `number` | `t="n"` | Must be finite (`INVALID_NUMBER` for `NaN`, `±Infinity`). |
| `boolean` | `t="b"` | |
| `Date` | `t="n"` + date `numFmt` | Converted to a serial (§3.4.1). If the cell has no `numFmt`, built-in id 14 is used. |
| `{ error }` | `t="e"` | Only the seven codes above. Other `#...` strings are not accepted in 2.0 `[to verify: how newer Excel errors such as #SPILL! are stored in files; no file saved by Excel 365 has been checked yet]`. |
| `{ richText }` | shared string with `<r>` runs | |
| `Cell` with `formula` | `<f>` + cached `<v>` when `value` is set | §3.4.2 |
| `null` / `undefined` / hole | no `<c>`, or a styled empty `<c>` if the `Cell` has a `style` | |

Text encoding follows ECMA-376 `ST_Xstring`: characters not allowed in XML 1.0, and `\r`, which XML parsers turn into `\n`, are written as `_xHHHH_`. Text that already contains `_xHHHH_` literally is escaped as `_x005F_xHHHH_`. The reader reverses both. Leading and trailing whitespace is kept with `xml:space="preserve"`.

The reader returns each cell as a `Cell` with `type` set. Bare values are never returned. `cellText(cell)` (§4.5) gives the plain text of any cell.

#### 3.4.1 Dates

Excel stores dates as serial numbers. The writer converts `Date` to a serial and the reader converts back, both in the time zone set by `dateZone` (default `'local'`, see §12 Q2).

- **1900 system** (default): serial 1 = 1900-01-01. Excel treats 1900 as a leap year, so serial 60 is the non-existent 1900-02-29 and every serial from 61 onwards is offset by one. The writer writes dates from 1900-03-01 onwards with the epoch 1899-12-30, and earlier dates with epoch 1899-12-31, which matches Excel. The reader returns serial 60 as a number with warning `INVALID_DATE_SERIAL`. Serials from 0 to below 1 are Excel's day 0 ("1900-01-00"), which is how time-only values such as 0.5 (12:00) are stored. `serialToDate` returns them on 1899-12-31, and `serialToDate(60)` returns 1900-03-01; flagging serial 60 is the reader's job.
- **1904 system** (`date1904: true`): serial 0 = 1904-01-01.
- Range: 1899-12-31 (1904 system: 1904-01-01) to 9999-12-31. Outside it, or for an invalid `Date`, the writer throws `INVALID_DATE`. 1899-12-31 is Excel's day 0 ("1900-01-00"), where time-only values live as serials 0 to below 1. `serialToDate` returns them on that day, so `dateToSerial` accepts it too and time-only cells round-trip.
- Fractions are times of day; the writer keeps millisecond precision.

**Date detection on read.** A numeric cell is returned as `type: 'date'` with a `Date` value when its number format is a date or time format:

- built-in ids 14–22, 45 and 47 (46 is `[h]:mm:ss`, an elapsed time);
- built-in ids 27–36 and 50–58 (locale-dependent East Asian date formats). Excel for Mac in de-DE displays them as dates *(confirmed in Excel for Mac, 2026-11-17)*; in an East Asian locale `[to verify: not tried; conformance.md, 11-number-formats-locale]`;
- custom codes that, after removing quoted literals, backslash escapes and bracketed sections other than the elapsed-time tokens `[h]`, `[m]`, `[s]`, contain a date/time token (`y`, `m`, `d`, `h`, `s`, `AM/PM`, `A/P`, `e`, `g`, `b`) `[to verify against more real-world files; the reader tests cover the common codes]`.

Elapsed-time formats (`[h]:mm:ss`) are durations, not dates. The reader returns them as `type: 'number'` and leaves formatting to the caller. With `ReadOptions.dates: 'serial'`, no conversion happens and date cells come back as `type: 'number'`.

#### 3.4.2 Formulas

- `formula` is stored verbatim in `<f>`, after the leading `=` is stripped and the text is XML-escaped. The library does not parse or validate it.
- `value` on a formula cell is the **cached result**, written to `<v>`. Excel recalculates on open. LibreOffice, by default, and file previewers, mail previews and the future viewer show the cached value, so callers should supply one when they know it. `fromDataset` totals compute it (§4.3).
- When any formula cell has no cached value and `calc.fullCalcOnLoad` is `'auto'` (the default), the writer sets `calcPr/@fullCalcOnLoad="1"`.
- Functions added after Excel 2007 must carry the `_xlfn.` prefix in the file (for example `_xlfn.XLOOKUP`), or Excel shows `#NAME?`. In 2.0 the writer stores text verbatim and the reader returns it verbatim, prefix included (§12 Q11). A later 2.x minor adds opt-in auto-prefixing for post-2007 functions, plus a reader option that strips the prefixes for display.
- **Shared formulas** (`<f t="shared">`): the reader expands them into per-cell formula text by shifting relative A1 references (§12 Q6). A master formula longer than 8,192 characters (Excel's own formula limit) is not expanded: in `read` the cells that share it keep their cached values with `SHARED_FORMULA_UNRESOLVED` (since 2.4). A shifted copy longer than `maxCellTextLength` is not built either: that cell keeps its cached value with the same warning, and the read goes on (§5.2). **Array formulas** come back as `formula` plus `arrayRef` on the anchor cell; the other cells of the range carry only cached values. Dynamic-array metadata (`metadata.xml`) is not modelled.
- **Array formulas on write** (`arrayRef`): one A1 cell or two joined by `:`, in either case, with or without `$`, corners in any order. The range's top-left cell must be the formula's own cell, as Excel writes it; otherwise the writer throws `INVALID_REF` with `details: { sheet, ref }` (`ref` is the cell), and LibreOffice would drop such a cell. The range is written in normal form: upper case, no `$`, top-left corner first (`$b$2:a1` on `A1` is written as `A1:B2`). A one-part input stays one part and a two-part input stays two parts (`A1:A1` is written as `A1:A1`). The other cells of the range are written as given in the model. Up to 2.7.4 the writer wrote the text as given.
- Maximum formula length is 8,192 characters (Excel limit). The writer does not enforce it.

### 3.5 Style

One canonical style model, used for cells, rows, columns, rich-text runs and the defaults. Every field is optional. The writer deduplicates complete styles into `cellXfs` (one `xf` per distinct style).

```ts
export interface Style {
  font?: Font;
  fill?: Fill;
  border?: Border;
  alignment?: Alignment;
  numFmt?: NumFmt;
  protection?: { locked?: boolean; hidden?: boolean }; // only takes effect once sheet protection exists (later)
}
```

#### 3.5.1 Font

```ts
export interface Font {
  name?: string;                       // 'Calibri'
  size?: number;                       // points
  color?: Color;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean | 'single' | 'double' | 'singleAccounting' | 'doubleAccounting'; // true = 'single'
  strike?: boolean;
  vertAlign?: 'superscript' | 'subscript' | 'baseline';
  /** Font family class: 0 n/a, 1 Roman, 2 Swiss, 3 Modern, 4 Script, 5 Decorative. */
  family?: number;
  charset?: number;
  scheme?: 'major' | 'minor' | 'none';
  outline?: boolean;                   // Mac-only rendering
  shadow?: boolean;                    // Mac-only rendering
  condense?: boolean;
  extend?: boolean;
}
```

In rich-text runs the writer emits `rFont` instead of `name`, as `CT_RPrElt` requires.

#### 3.5.2 Fill

```ts
/** A string is shorthand for a solid fill in that colour: fill: 'FFFF00'. */
export type Fill = string | PatternFill | GradientFill;

export interface PatternFill {
  type?: 'pattern';
  pattern: PatternType;
  /** Pattern colour. For 'solid' this is the cell colour (OOXML puts a solid fill in fgColor). */
  fgColor?: Color;
  bgColor?: Color;
}

export type PatternType =
  | 'none' | 'solid' | 'mediumGray' | 'darkGray' | 'lightGray'
  | 'darkHorizontal' | 'darkVertical' | 'darkDown' | 'darkUp' | 'darkGrid' | 'darkTrellis'
  | 'lightHorizontal' | 'lightVertical' | 'lightDown' | 'lightUp' | 'lightGrid' | 'lightTrellis'
  | 'gray125' | 'gray0625';            // ST_PatternType, all 19 values

export interface GradientFill {
  type: 'gradient';
  gradient: 'linear' | 'path';
  degree?: number;                     // linear only
  left?: number; right?: number; top?: number; bottom?: number; // path only, 0..1
  stops: Array<{ position: number; color: Color }>;           // position 0..1
}
```

The writer always reserves `fills[0] = none` and `fills[1] = gray125`, which Excel requires. User fills start at index 2.

#### 3.5.3 Border

```ts
export interface Border {
  left?: BorderSide;
  right?: BorderSide;
  top?: BorderSide;
  bottom?: BorderSide;
  diagonal?: BorderSide;
  diagonalUp?: boolean;
  diagonalDown?: boolean;
}

export interface BorderSide {
  style: BorderStyle;
  color?: Color;                       // default: automatic (black)
}

/** ST_BorderStyle, all 14 values. */
export type BorderStyle =
  | 'none' | 'thin' | 'medium' | 'thick' | 'double' | 'hair'
  | 'dotted' | 'dashed' | 'dashDot' | 'dashDotDot'
  | 'mediumDashed' | 'mediumDashDot' | 'mediumDashDotDot' | 'slantDashDot';
```

Each side is independent, with its own style and colour. The writer emits the sides in schema order (`left`, `right`, `top`, `bottom`, `diagonal`), because Excel rejects out-of-order elements. `borderAll(side)` (§4.4) builds the common "all four sides" border (issue #34).

#### 3.5.4 Alignment

```ts
export interface Alignment {
  horizontal?: 'general' | 'left' | 'center' | 'right' | 'fill' | 'justify' | 'centerContinuous' | 'distributed';
  vertical?: 'top' | 'center' | 'bottom' | 'justify' | 'distributed';
  wrapText?: boolean;
  shrinkToFit?: boolean;
  /** Indent level, in steps of about three character widths. Excel shows it for left, right and distributed. */
  indent?: number;                     // Excel UI caps at 250 (confirmed in Excel for Mac, 2026-11-17)
  /** Degrees, -90..90, positive = counter-clockwise; or 'vertical' for stacked text. */
  rotation?: number | 'vertical';
  readingOrder?: 'context' | 'ltr' | 'rtl';
  justifyLastLine?: boolean;
}
```

Mapping to `CT_CellAlignment`:

| Model | OOXML |
|---|---|
| `rotation: 0..90` | `textRotation="0".."90"` |
| `rotation: -1..-90` | `textRotation="91".."180"` (that is, `90 - rotation`) |
| `rotation: 'vertical'` | `textRotation="255"` |
| `readingOrder: 'context' / 'ltr' / 'rtl'` | `readingOrder="0" / "1" / "2"` |

#### 3.5.5 Number formats

```ts
/** number = built-in format id (0..163); string = format code. */
export type NumFmt = number | string;
```

- **Numbers are built-in ids.** The writer emits `numFmtId` with no `<numFmt>` element. Ids that the spec does not define, or defines only per locale, are accepted but render differently by locale (§11.2).
- **Strings are custom codes**, written as `<numFmt>` with ids allocated from 164 upward, one per distinct code. The one exception is `'General'`, which maps to id 0. The writer does not map other strings to built-in ids, because a built-in id such as 14 renders in the user's locale while the string `'mm-dd-yy'` should render literally (§12 Q5).
- The reader returns built-in ids as numbers and custom codes as strings, so `read` then `write` keeps formats unchanged.
- `BUILTIN_NUM_FMTS` exports the spec table (§11.2), `isDateFormat(fmt)` the detection rule from §3.4.1.
- `javascript-excel/format` (§5.7) renders number formats: `1234.5` with `#,##0.00` shows as `1,234.50` (§12 Q14).

#### 3.5.6 Colour

```ts
/**
 * string: 'RRGGBB', 'AARRGGBB', '#RRGGBB' or '#AARRGGBB' (case-insensitive) = { rgb }.
 * The writer normalises to upper-case ARGB, with alpha FF when omitted.
 */
export type Color =
  | string
  | { rgb: string }                    // ARGB 'FF336699'
  | { theme: number; tint?: number }   // theme colour index 0..11, tint -1..1
  | { indexed: number }                // legacy palette 0..63, 64 = system foreground, 65 = system background (confirmed in Excel for Mac, 2026-11-17)
  | { auto: true };                    // automatic colour
```

All four forms map one to one to `CT_Color` attributes (`rgb`, `theme` + `tint`, `indexed`, `auto`), and the reader returns the same form the file used. The reader returns object forms only, never the string shorthand. Notes:

- **Alpha.** Excel ignores the alpha byte of `rgb`; the writer still writes it.
- **Theme index order.** The index refers to the theme's `clrScheme` with the first two pairs swapped: 0 = `lt1` (Background 1), 1 = `dk1` (Text 1), 2 = `lt2`, 3 = `dk2`, 4–9 = `accent1`–`accent6`, 10 = `hlink`, 11 = `folHlink` *(confirmed in Excel for Mac, 2026-11-17; conformance.md, `12-colours`)*.
- **Tint** is applied to the HSL luminance as in ECMA-376 §18.8.19 (`CT_Color/@tint`).
- **Resolving.** `resolveColor(color, { theme, indexedColors })` (§4.4) returns a concrete ARGB string. It uses the file's theme and palette, or the defaults (the Office theme and the standard 64-colour palette) when the file has none. The viewer and `fromTable` need it.
- On write, theme colours refer to the default Office theme that the writer embeds as `xl/theme/theme1.xml`. Custom themes are not written in 2.0.

```ts
export interface Theme {
  /** ARGB in clrScheme order: dk1, lt1, dk2, lt2, accent1..6, hlink, folHlink. */
  colors: string[];
  majorFont?: string;                  // latin typeface
  minorFont?: string;
}
```

#### 3.5.7 Style resolution on write

A cell's written style is a deep merge, with later layers winning field by field:

`sheet.defaultStyle` → `colProps[c].style` → `rowProps[r].style` → `cell.style`

`font`, `alignment`, `protection` and each `border` side merge by field. `fill` and `numFmt` replace as a whole. Excel itself does not inherit like this: each cell's `xf` is complete, and row and column styles only apply to cells created later. The writer therefore resolves each cell's full style. It also writes the row and column styles themselves (`row/@s`, `col/@style`), so new cells typed in Excel pick them up (§12 Q4).

The reader does the reverse: `cell.style` is the cell's own complete `xf`, and `rowProps`/`colProps` carry the row and column styles. It does not try to factor shared parts back out. Cells that use the same `xf` share one frozen (`Object.freeze`) `Style` object (§12 Q8). To change a style, copy it first: `{ ...cell, style: mergeStyles(cell.style, change) }`. A cell whose `xf` is the default (index 0) has no `style`.

### 3.6 Sheet view, freeze panes, RTL, autofilter, merges, hyperlinks

```ts
export interface SheetView {
  /** Frozen panes: rows above and columns left of the split stay visible. */
  freeze?: { rows?: number; cols?: number };
  rightToLeft?: boolean;               // sheetView/@rightToLeft: column A on the right
  showGridLines?: boolean;             // default true
  showRowColHeaders?: boolean;         // default true
  zoom?: number;                       // percent, 10..400
  activeCell?: string;                 // 'B2'
  selection?: string;                  // 'B2:D5'
}
```

- `freeze: { rows: 1 }` writes `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>`, with `xSplit`, `topLeftCell` and `activePane` adjusted when `cols` is set. The reader reads only `state="frozen"` or `"frozenSplit"` panes into `freeze`; plain split panes are ignored with a warning.
- `rightToLeft` flips the sheet. It is separate from `alignment.readingOrder`, which sets text direction per cell.
- `autoFilter: 'A1:F1'` writes `<autoFilter ref>` and the hidden defined name `_xlnm._FilterDatabase`, local to the sheet. Filter criteria are read (below), not written.
- `autoFilterState` (reader output only, since 2.8.0) holds the criteria stored with the worksheet's own autofilter, so a viewer can mark the filtered columns and pre-check the file's values. It is absent when no column is filtered and no sort is stored. The writer ignores it: a read-then-write keeps the range and the hidden rows and drops the criteria. Filters of tables are not read. Nothing is evaluated: the rows the filter hides are the file's hidden rows (`rowProps`).

  ```ts
  export interface AutoFilterState {
    columns: AutoFilterColumn[];       // one entry per filtered column, ascending by col
    sort?: Array<{ col: number; descending: boolean }>;  // the stored sort, in order of priority
  }
  export type AutoFilterColumn = { col: number } & (  // sheet column, 0 = A (the range's first column + colId)
    | { kind: 'values'; values: string[]; blanks: boolean;
        dates?: Array<{ year: number; month?: number; day?: number }> }
    | { kind: 'custom'; and: boolean;  // 1 or 2 conditions
        conditions: Array<{ operator: 'equal' | 'notEqual' | 'greaterThan' | 'greaterThanOrEqual'
                                      | 'lessThan' | 'lessThanOrEqual'; value: string }> }
    | { kind: 'top10'; top: boolean; percent: boolean; value: number }
    | { kind: 'dynamic'; type: string }   // ST_DynamicFilterType: 'today', 'aboveAverage', 'Q1', 'M12', ...
    | { kind: 'other' }                   // filtered, criteria not modelled
  );
  ```

  The accepted form is fixed, and a column outside it is reported as `{ col, kind: 'other' }`, never with a partial list: per `filterColumn`, exactly one of `filters` (`filter@val` values, `@blank`, and `dateGroupItem`s grouped by year, month or day, in the Gregorian calendar; at most 10,000 values and date groups together, the size of Excel's own list), `customFilters` (one or two `customFilter`s with the six operators above, `@and`), `top10` (`@top`, `@percent`, a numeric `@val`) or `dynamicFilter` (a `@type` from the schema's list). Colour and icon filters, date groups by hour, minute or second, other calendars, an `extLst`, any unknown or misplaced element, a second criterion, and a second `filterColumn` for the same column all give `'other'`. A `filterColumn` whose `colId` is missing, not a non-negative integer or outside the range is ignored; one without a criterion (button settings only) gives no entry. `sort` comes from the `sortState` inside the autofilter: conditions by value on a single column inside the range, at most 64 (Excel's limit); anything else there (more conditions, a multi-column or out-of-range reference, a sort by colour, icon or custom list, a left-to-right sort) drops `sort` only. Values are kept as stored: XML entities are decoded, `_xHHHH_` escapes are not (as for other attribute text). If a sheet has more than one `<autoFilter>`, the last one with a range gives both `autoFilter` and `autoFilterState`. An autofilter range that is not an A1 range (such as `'B:E'`) gives no criteria. On read, each column entry, value, date group, condition and sort condition counts one item against `maxItems` as it is taken, and each value's text counts against `maxCellTextLength` (§5.2); `inspect` checks and counts them the same way without keeping them, and `importDataset` does not read them.
- `merges`: the writer throws `OVERLAPPING_MERGE` when ranges overlap, which Excel would otherwise repair. Values in covered cells (every cell but the top-left) are written as given. Excel keeps them hidden.
- `view.activeCell` and `view.selection` write a `<selection>` element, in the active pane when panes are frozen (the active cell defaults to the pane's top-left cell). `zoom` writes `zoomScale` and `zoomScaleNormal`.
- `tabColor` takes any `Color` and is written in `sheetPr`.
- Hyperlinks are set per cell (`Cell.hyperlink`). The writer collects them into `<hyperlinks>`. External targets go to the sheet's relationships (`xl/worksheets/_rels/sheetN.xml.rels`, one relationship per distinct URL) with `TargetMode="External"`. Internal locations use `@location`. The cell's value is the display text, and the cell keeps its own style (no automatic blue underline). External targets must have a scheme in `WriteOptions.hyperlinkSchemes`, matched case-insensitively (default `http`, `https`, `mailto`). URLs without a scheme (relative paths), and URLs with control characters, throw `INVALID_HYPERLINK`. A hyperlink in a file whose `ref` spans a range is attached to its top-left cell, with warning `HYPERLINK_RANGE_REDUCED`.

### 3.7 Print setup

```ts
export interface PrintSetup {
  orientation?: 'portrait' | 'landscape';
  /** ST paper size code, e.g. 1 = Letter, 9 = A4. */
  paperSize?: number;
  /** Fit to N pages wide / tall; 0 = automatic. Sets sheetPr/pageSetUpPr/@fitToPage. */
  fitTo?: { width?: number; height?: number };
  scale?: number;                      // percent, 10..400; ignored when fitTo is set
  margins?: { left?: number; right?: number; top?: number; bottom?: number; header?: number; footer?: number }; // inches
  center?: { horizontal?: boolean; vertical?: boolean };
  gridLines?: boolean;
  headings?: boolean;
  /** Written as the _xlnm.Print_Area defined name. */
  printArea?: string;                  // 'A1:F40'
  /** Written as _xlnm.Print_Titles. Rows '1:2', columns 'A:B'. */
  printTitles?: { rows?: string; cols?: string };
  /** Raw header/footer strings with Excel's &-codes, e.g. '&CPage &P of &N'. */
  header?: { odd?: string; even?: string; first?: string };
  footer?: { odd?: string; even?: string; first?: string };
}
```

"Fit to width" is `fitTo: { width: 1 }`. A `fitTo` side that is omitted is written as 0 (automatic). Excel's own default for a missing attribute is 1, so the writer always writes both. `<pageMargins>` is always written, with Excel's "Normal" margins (0.7, 0.7, 0.75, 0.75, 0.3, 0.3 inches) for any side not given. `<pageSetup>`, `<printOptions>` and `<headerFooter>` are written only when set. An even header or footer sets `differentOddEven`, and a first-page one sets `differentFirst`.

---

## 4. Builders and helpers

All helpers are pure functions exported from `javascript-excel`.

### 4.1 Addresses

```ts
export interface CellAddress { row: number; col: number }       // zero-based
export interface RangeAddress { start: CellAddress; end: CellAddress }

export function encodeCol(col: number): string;                  // 0 -> 'A', 16383 -> 'XFD'
export function decodeCol(letters: string): number;
export function encodeCell(a: CellAddress): string;              // { row: 0, col: 1 } -> 'B1'
export function decodeCell(ref: string): CellAddress;            // accepts '$B$1'
export function encodeRange(r: RangeAddress): string;
export function decodeRange(ref: string): RangeAddress;          // 'A1:C3'; 'A1' = single cell
```

Out-of-bounds or malformed refs throw `INVALID_REF`.

### 4.2 Cell access

```ts
export function getCell<C>(sheet: Sheet<C>, ref: string | CellAddress): C | undefined;
export function setCell<C>(sheet: Sheet<C>, ref: string | CellAddress, cell: C): void;   // mutates sheet.rows
export function cellText(cell: CellInput, options?: { dateZone?: 'local' | 'utc' }): string; // rich text joined, errors as '#N/A', dates ISO 8601, formulas as their cached value
```

### 4.3 `fromDataset`: the `{ columns, data }` shape

This is the main builder. It serves react-data-export's dataset export and any vanilla or Vue user.

```ts
export function fromDataset<T>(dataset: Dataset<T>, options?: DatasetOptions<T>): Sheet;

/** Several blocks stacked on one sheet (replaces the old xSteps/ySteps). */
export function fromDatasets(
  blocks: Array<DatasetBlock<any>>,                // Dataset & { placement?: 'below' | 'right'; offset?: { rows?: number; cols?: number } }
  options?: DatasetOptions<any> & { gap?: number }, // empty rows (or columns, for 'right') between blocks, default 1
): Sheet;

export interface Dataset<T> {
  /** Falsy entries are skipped (conditional columns). Omitted: inferred from the keys of the first object row. */
  columns?: Array<ColumnDef<T> | null | false | undefined>;
  /** Objects (picked by key/path/value) or arrays (picked by index). */
  data: readonly T[];
}

export type ColumnDef<T> = LeafColumn<T> | GroupColumn<T>;

export interface GroupColumn<T> {
  /** Header group: its title spans its leaf columns (a merged header cell). */
  title: string | RichText | Cell;
  headerStyle?: Style;
  children: Array<ColumnDef<T> | null | false | undefined>;
}

export interface LeafColumn<T> {
  title?: string | RichText | Cell;    // header cell; default: key/path, or '' for value/index accessors
  // Accessor: use exactly one. With none: array rows use the leaf position, object rows throw INVALID_COLUMN.
  /** Own property name, taken literally ('a.b' is a key containing a dot). */
  key?: string;
  /** Path into nested data: 'a.b', 'items[0].name', "a['x.y']". */
  path?: string;
  /** Computed value. */
  value?: (row: T, ctx: { rowIndex: number }) => CellInput;
  /** Array rows: index into the row. */
  index?: number;

  /** Coerce data cells (see the table below). Default 'auto': take values as they are. */
  type?: 'auto' | 'string' | 'number' | 'boolean' | 'date' | 'datetime';
  numFmt?: NumFmt;
  style?: Style;                       // data cells of this column
  headerStyle?: Style;                 // overrides options.headerStyle
  width?: ColumnWidth | 'auto';
  hidden?: boolean;
  /** Totals row entry for this column. */
  total?: ColumnTotal; // 'sum' | 'average' | 'count' | 'min' | 'max' | CellInput | ((ctx: { range: string; values: CellValue[] }) => CellInput)
}

export interface DatasetOptions<T> {
  name?: string;                       // sheet name, default 'Sheet1'; an invalid name throws (§12 Q19)
  origin?: string;                     // top-left cell of the block, default 'A1'
  header?: boolean;                    // write header rows, default true
  headerStyle?: Style;                 // default { font: { bold: true } }
  freezeHeader?: boolean;              // freeze all header rows, default false
  autoFilter?: boolean;                // last header row through last data row (totals excluded), default false
  autoWidth?: boolean | AutoWidthOptions; // default false
  rightToLeft?: boolean;
  totals?: { label?: string; style?: Style }; // label goes in the first leaf column if it has no total
  rowStyle?: (row: T, rowIndex: number) => Style | undefined;
  onWarning?: (w: ExcelWarning) => void;
}

export interface AutoWidthOptions {
  min?: number;                        // characters, default 8.43 (Excel default)
  max?: number;                        // characters, default 60 (a readability choice made in JSE-4, not a measurement); cap 255
  sampleRows?: number;                 // rows measured, default all (JSE-8: measuring every row of 1M cells cost no more than run-to-run noise)
}
```

Behaviour:

- **Header groups.** The header depth is the deepest `children` nesting. A group's title is merged across its leaf columns. A leaf that sits higher than the deepest level is merged down to the last header row (rowspan). Example: `[{ title: 'Name', key: 'name' }, { title: 'Q1', children: [{ title: 'Jan', key: 'jan' }, { title: 'Feb', key: 'feb' }] }]` gives `A1:A2` merged ("Name"), `B1:C1` merged ("Q1"), and "Jan" and "Feb" in row 2.
- **Cells.** An accessor may return a bare value or a full `Cell` (`{ value, style, formula, hyperlink }`). Styles merge as data layer, then `column.style`, then `rowStyle(row)`, then the cell's own style. `numFmt` goes into the column style.
- **Path accessor safety.** Paths read own properties only. The segments `__proto__`, `prototype` and `constructor` throw `INVALID_COLUMN`.
- **Coercion by `type`:**

  | `type` | Accepts | Unconvertible values |
  |---|---|---|
  | `'string'` | anything; `String(v)`, dates as ISO 8601 | — |
  | `'number'` | numbers; strings that fully match a plain decimal or exponent number (no thousands separators, no locale) | written as text, warning `COERCION_FAILED` |
  | `'boolean'` | booleans; `'true'`/`'false'` in any case | written as text, warning |
  | `'date'` | `Date`; ISO 8601 strings; numbers taken as epoch milliseconds | written as text, warning; default `numFmt` 14 |
  | `'datetime'` | as `'date'` | default `numFmt` 22 |

  Non-finite numbers (`NaN`, `±Infinity`) become empty cells with warning `NON_FINITE_NUMBER`, whatever the `type`.
- **Auto width** measures `cellText()` of the header and data cells per column. East Asian wide characters count as two, and a 2-character padding is added; the result is clamped to `[min, max]`. It is an estimate without font metrics. Header-group titles do not widen their leaf columns.
- **Totals.** If any column has `total`, one row follows the data. The built-ins write `SUBTOTAL(109|101|103|105|104, range)` formulas: sum, average, count (`COUNTA`), min, max. Unlike `SUM`, `SUBTOTAL` ignores rows hidden by the autofilter. Each formula gets a **cached value** that the builder computes from the data, so viewers and LibreOffice show the right number without recalculating. The function form receives the column's data range (`'C2:C101'`) and values.
- **Freeze and filter** refer to the actual header rows, so they work with `origin` and header groups.
- **Shared style objects.** Cells of a column share one style object, and banded rows share one merged object per column and `rowStyle` object. The writer's identity cache therefore resolves each distinct style once, however many rows there are. Only a cell's own style makes a new object. As with reader output (§12 Q8), copy a style before editing it.
- **Inferred columns.** Without `columns`, object rows give one column per key of the first object (title = key). Array rows give one column per index and **no header row**.
- **Header styles** layer `options.headerStyle`, then the column's or group's `headerStyle`, then the style of a `Cell` title. A leaf's default title is its `key` or `path`, else `''`.
- **Totals details.**
  - Dates count as their serials.
  - `average` with no numbers caches `#DIV/0!`; `min`/`max` with no numbers cache 0.
  - `count` is `COUNTA` (every non-empty cell, including `''`), and its cell drops the column's number format.
  - A totals cell is styled with the column style, then `totals.style`, then its own style.
  - With no data rows there is no range, so built-ins write their value without a formula.
  - Any other string, such as `'n/a'`, is a literal cell.
- **`fromDatasets`.** The first block starts at `origin` (plus `offset.rows`). Each later block is placed by its `placement`. A *row of blocks* is a `'below'` block (or the first block) and the `'right'` blocks that follow it.
  - **`'below'`** (the default): the block starts `gap` empty rows below the lowest row used by the previous row of blocks (totals included), or `offset.rows` rows when given. `offset.cols` shifts it right of the origin. Without `'right'` blocks, this is the previous block's last row, as before.
  - **`'right'`**: the block starts on the previous block's top row, `gap` empty columns after the previous block's last used column (its widest row, header groups and totals included). `offset.cols` adds to that, and `offset.rows` moves the block down from that top row. A first block with `'right'` starts at the origin.
  - So a `'below'` block after `'right'` blocks starts below the lowest block of that row, and blocks never overlap. Negative offsets can still make them overlap, as before.
  - Freeze and filter use the first block that has header rows. A column's width is the first explicit width, or the widest auto measurement across blocks. Gap rows are holes in `rows`.

```ts
/** Inverse direction, for import: a sheet back to { columns, data }. */
export function toDataset(sheet: Sheet<Cell> | Sheet, options?: ToDatasetOptions): DatasetResult;

export interface ToDatasetOptions {
  headerRow?: number | false;          // zero-based row index, default 0; false = keys are column letters
  range?: string;                      // default: sheet.dimension, else the used range
  values?: 'value' | 'cell';           // 'value' (default): CellValue (a formula gives its cached value); 'cell': the full Cell
  skipTotals?: 'auto' | boolean;       // drop a trailing totals row; default 'auto' (see below)
  headerRows?: number;                 // header rows from headerRow on, flattened into one title; default 1
  join?: string;                       // joins the parts of a multi-row title; default ' / '
}
export interface DatasetResult { columns: Array<{ title: string; key: string }>; data: Array<Record<string, unknown>> }
```

`toDataset` builds keys from header text (trimmed), deduplicated with `_2`, `_3` suffixes; an empty header gives the column letter. Empty cells are `null`, rows with no values are skipped, and with `values: 'cell'` a bare value is returned as `{ value }`. It also accepts a builder-made `Sheet`, so `toDataset(fromDataset(ds))` gives the flat data back.

**Totals rows.** With `skipTotals: 'auto'` (the default), the last data row is dropped when it contains at least one formula and every formula in it is `SUBTOTAL(…)`. That is the totals row `fromDataset` writes, and a label such as "Total" may sit next to the formulas. So `toDataset(read(write(fromDataset(ds))))` returns the data rows only. `true` always drops the last row, and `false` keeps every row. A sheet whose genuine last data row is all `SUBTOTAL` formulas needs `skipTotals: false`. Rows are **null-prototype objects** (`Object.create(null)`), so a header named `__proto__` from an untrusted file is just a key.

**Multi-row headers.** With `headerRows: n`, the title of each column joins the text of rows `headerRow` to `headerRow + n - 1` with `join`, skipping empty parts. Merged cells are expanded first, so a group title merged over three columns prefixes all three ("Q1 / Jan", "Q1 / Feb", "Q1 / Mar"), and a title merged down through the header rows appears once ("Name"). That reads back the header groups `fromDataset` writes. Without merges (always the case in CSV), a group title is written once, over the first of its columns (`Name,Q1,` over `,Jan,Feb`). So an empty, unmerged cell in an upper header row takes the nearest non-empty cell to its left in the same row, when the column has text in a lower header row: that gives "Q1 / Jan", "Q1 / Feb", and `toCsv` of header groups reads back with the original titles. The fill never starts left of the table's first column (a leading empty cell over "Name" stays empty), never crosses a merged cell (a real merge already gives the extent), and skips columns with no text in the lower rows. Data starts after the last header row. Header detection, type inference and column mapping are in `javascript-excel/import` (§5.6).

### 4.4 Style and colour helpers

```ts
export function mergeStyles(...styles: Array<Style | undefined>): Style;   // the §3.5.7 merge
export function borderAll(side: BorderSide): Border;                     // same side on left/right/top/bottom
export function resolveColor(color: Color, ctx?: { theme?: Theme; indexedColors?: string[] }): string; // ARGB
export const BUILTIN_NUM_FMTS: Readonly<Record<number, string>>;
export function isDateFormat(fmt: NumFmt): boolean;
```

### 4.5 Dates

```ts
export function dateToSerial(d: Date, opts?: { date1904?: boolean; dateZone?: 'local' | 'utc' }): number;
export function serialToDate(serial: number, opts?: { date1904?: boolean; dateZone?: 'local' | 'utc' }): Date;
```

### 4.6 Names

```ts
/** Replaces forbidden characters, and characters XML cannot store (C0 controls other than TAB, LF and CR, U+FFFE, U+FFFF, lone surrogates; since 2.8.0), with '_', trims apostrophes, truncates to 31 code points (never splitting a surrogate pair), falls back to 'Sheet' (also for 'History'). */
export function sanitizeSheetName(name: string): string;
/** Returns null when valid, or the reason. 'forbidden-char' covers \ / ? * [ ] : and, since 2.8.0, characters XML cannot store (§3.3). */
export function validateSheetName(name: string): null | 'empty' | 'too-long' | 'forbidden-char' | 'apostrophe' | 'reserved';
```

---

## 5. Write, read, CSV, DOM, worker, import, format and render APIs

### 5.1 Write (`javascript-excel`)

```ts
export function toUint8Array(wb: Workbook, options?: WriteOptions): Promise<Uint8Array>;
export function toBlob(wb: Workbook, options?: WriteOptions): Promise<BlobType>; // type: XLSX_MIME
// BlobType, BinaryInput and AbortSignalLike are shared by every entry point; see "Shared types" at the end of §5.3.

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export interface WriteOptions {
  /** 'deflate' (default) or 'store' (no compression; faster, bigger). */
  compression?: 'deflate' | 'store';
  /** Shared strings table (default true) or inline strings (false: less memory, larger files). */
  sharedStrings?: boolean;
  /** Time zone used to turn Date into serials. Default 'local'. */
  dateZone?: 'local' | 'utc';
  /** Allowed URL schemes for external hyperlinks. Default ['http', 'https', 'mailto']. */
  hyperlinkSchemes?: string[];
  signal?: AbortSignalLike;
  onProgress?: (p: Progress) => void;
}

export interface Progress {
  phase: 'prepare' | 'styles' | 'sheets' | 'zip' | 'unzip' | 'parse';
  sheet?: string;
  /** Overall progress estimate 0..1, non-decreasing. */
  ratio: number;
}
```

- Invalid input throws `ValidationError` (§7), and no bytes are returned. Workbook-level checks (sheet names, active sheet, document properties) run first. Cells and styles are checked as their sheet is written, which is still before the archive is complete. The writer emits no warnings: any input it cannot write faithfully is an error.
- Parts written: `[Content_Types].xml`, `_rels/.rels`, `docProps/core.xml`, `docProps/app.xml`, `docProps/custom.xml` (if any), `xl/workbook.xml`, `xl/_rels/workbook.xml.rels`, `xl/styles.xml`, `xl/theme/theme1.xml`, `xl/sharedStrings.xml` (if used), `xl/worksheets/sheetN.xml` and `xl/worksheets/_rels/sheetN.xml.rels` (for hyperlinks).
- XML is produced as chunk arrays and fed to the compressor in pieces; the whole sheet is never built as one string. The output is assembled in memory, so peak memory is roughly the model plus the compressed file.
- **Deterministic output:** the same model and options give identical bytes when `properties.created` and `properties.modified` are set. Zip entry timestamps come from `modified`.
- Abort: rejects with `signal.reason` (a `DOMException` named `AbortError` by default), the same as `fetch`. The writer checks the signal between sheet XML chunks (about 64 K characters each). **Yielding** (JSE-23). Awaiting `CompressionStream` writes only runs microtasks in Chromium, so before JSE-23 a write on the main thread was one long task. For 100k and 300k rows of 7 columns in Chromium 150 that was 544 and 1,662 ms, and no frame rendered and no timer, input or abort ran until it finished. The async writers (`toUint8Array`, `toBlob`, and `client.write` inside a worker) now return to the event loop between sheet and shared-strings chunks once about 16 ms have passed. They use `setImmediate` where it exists (Node, Bun), else a `MessageChannel` message, else `setTimeout(0)`. In the same benchmark (`bench/browser/write-yield.bench.test.ts`) no task is over 50 ms, the longest gap between frames is 18 ms, total time is unchanged within noise (+2 % and −0.5 %), and the bytes are identical. `scheduler.yield()` is not used: its continuations run ahead of rendering, which left frames 133 ms apart. `setTimeout(0)` cost 10–20 % more because of its 4 ms clamp. The time budget is internal, not an option. In Node, JSE-8 measured the longest event-loop block of a 1M-cell write at 11–18 ms on an Apple-silicon laptop and 22–28 ms on a GitHub Actions runner (unique strings and per-cell style objects included), and of a read at 3–10 ms and 7–18 ms; the README has the full table. The shared strings table is written in chunks too. Before JSE-8 it was built as one string, which blocked for 161 ms at 1M unique strings. For heavy jobs that must not touch the UI thread at all, use `/worker` (§5.5).
- `onProgress` is throttled to one event per 50 ms. The first event, every change of `phase` or `sheet`, and the final `ratio: 1` are always delivered, and `ratio` never decreases. Unthrottled, the reader emitted an event every 0.3 ms and the writer every 7 ms (2,011 and 105 events for 1M cells), which a UI cannot use and which a worker would turn into as many messages. The reader uses the same throttle.

### 5.2 Read (`javascript-excel/read`)

```ts
export type BinaryInput = Uint8Array | ArrayBuffer | BlobType;   // Node Buffer is a Uint8Array; BlobType: §5.3

export function read(input: BinaryInput, options?: ReadOptions): Promise<ReadResult>;
export function readSheetNames(input: BinaryInput, options?: Pick<ReadOptions, 'limits' | 'signal'>): Promise<SheetInfo[]>;
export function detectFormat(input: BinaryInput): Promise<DetectedFormat>;   // never throws for unreadable input
export function inspect(input: BinaryInput, options?: InspectOptions): Promise<InspectResult>;   // §5.2.1 (2.5)

export interface SheetInfo { name: string; index: number; state: 'visible' | 'hidden' | 'veryHidden' }
export type DetectedFormat = 'xlsx' | 'xlsm' | 'xltx' | 'xltm' | 'xlsb' | 'ods' | 'cfb' | 'zip' | 'unknown'; // 'cfb' = .xls or an encrypted OOXML file

export interface ReadResult {
  workbook: Workbook<Cell>;
  warnings: ExcelWarning[];
}

export interface ReadOptions {
  /** Only parse these sheets (by name or index); the others are listed with empty rows. Default: all. */
  sheets?: Array<string | number>;
  /** Parse styles (default true). false is faster: no cell.style, but date detection still uses numFmt. */
  styles?: boolean;
  /** Return formula text (default true). false: cached values only. */
  formulas?: boolean;
  /** 'date' (default): date-formatted numbers become Date. 'serial': leave as numbers. */
  dates?: 'date' | 'serial';
  dateZone?: 'local' | 'utc';          // default 'local'
  /** Rich text as runs (default) or flattened to a plain string. */
  richText?: 'runs' | 'plain';
  /** Also return the stored <v> text of number and ISO-date cells as cell.rawText (default false; from 2.1.0). */
  rawText?: boolean;
  /** Read only rows 0..maxRows-1 of each parsed sheet; later rows are skipped (ROWS_TRUNCATED). Default: all. */
  maxRows?: number;
  limits?: Partial<ReadLimits>;
  signal?: AbortSignalLike;            // a DOM or Node AbortSignal (§5.3)
  onProgress?: (p: Progress) => void;
  onWarning?: (w: ExcelWarning) => void; // called as warnings occur, in addition to ReadResult.warnings
}

export interface ReadLimits {
  maxInputBytes: number;
  maxEntries: number;
  maxEntryBytes: number;               // decompressed bytes of one part
  maxTotalBytes: number;               // decompressed bytes of all parts read
  maxRatio: number;                    // decompressed / compressed, per entry
  maxXmlDepth: number;
  maxXmlTokenLength?: number;          // characters in one tag, comment, CDATA section or PI; not text (optional so 2.0 literals compile)
  maxSheets?: number;                  // sheet entries in xl/workbook.xml (optional so 2.0 and 2.1 literals compile)
  maxCells: number;                    // all sheets together
  maxItems?: number;                   // items other than cells a read builds: column/row properties, merges, hyperlinks, ... (2.2)
  maxSharedStrings: number;
  maxCellTextLength?: number;          // characters of one cell's text: shared, inline, <v>, formula (2.3)
  maxColumns?: number;                 // the highest column a kept cell uses, per sheet read; CSV: fields in one record (2.4)
  maxTotalTextLength?: number;         // characters of text taken more than once, per call; Infinity turns it off (2.7)
  maxWarnings: number;                 // then informational warnings are dropped (WARNINGS_TRUNCATED); data-loss ones are kept (§7.3)
}

export const DEFAULT_READ_LIMITS: Readonly<ReadLimits>;
```

New optional limits may be added in minor releases (`maxXmlTokenLength` in 2.1, `maxSheets` and `maxItems` in 2.2, `maxCellTextLength` in 2.3, `maxColumns` in 2.4, `maxTotalTextLength` in 2.7), so a `Required<ReadLimits>` literal written for one version can stop compiling in the next. Build a complete object by spreading `DEFAULT_READ_LIMITS` instead: `{ ...DEFAULT_READ_LIMITS, maxCells: 1_000_000 }`.

Defaults, measured in JSE-6 (method below):

| Limit | Default | Evidence |
|---|---|---|
| `maxInputBytes` | 256 MiB | 2,000,000 dense random numbers are a 26 MB file, so 256 MiB is roughly 20M dense cells, beyond `maxCells` |
| `maxEntries` | 10,000 | 250 sheets are 258 parts; ordinary files have 9–15 |
| `maxEntryBytes` | 512 MiB | 2M dense cells are a 96 MB sheet part (about 48 bytes per cell), so a sheet at `maxCells` fits |
| `maxTotalBytes` | 1 GiB | Twice `maxEntryBytes`; the largest corpus file inflates to 96 MB |
| `maxRatio` | 1,000, per entry, checked once the entry has produced more than 1 MiB | Real files: 4–27 when cells carry `r` references (openpyxl); 412 for `<row><c><v>1</v></c></row>` repeated (JSE-2) and 686 for `<row/>` repeated, from writers that omit `r`. Raw DEFLATE peaks at about 1,028 (20 MB of zeros). So 1,000 accepts every legitimate shape and stops near-maximal bombs. The ratio is inflated bytes over the entry's whole compressed size, so no entry inflates to more than 1,000 times its stored size, whatever `maxEntryBytes` allows |
| `maxXmlDepth` | 64 | Deepest part in the corpus: 7 |
| `maxXmlTokenLength` | 16 Mi (16,777,216) characters | One XML tag with its attributes, comment, CDATA section or processing instruction, counted in UTF-16 code units (`string.length`) while it is read, so a longer one is refused before it is buffered whole (added in 2.1). It does not limit text between tags, which is streamed: cell values, shared and inline strings and formulas are text, not tags, so a 16,000,000-character shared string reads with this limit at 64 Ki. `maxCellTextLength` limits cell text (since 2.3); a defined name's formula is not limited by either. Tags hold references, ids, indices and namespace URIs; the longest token in the repository's fixtures is a 608-character root element with its namespace declarations. The one attribute that grows with the sheet is a range list (`sqref` of a selection, data validation, conditional format or protected range): even every other cell of a whole column as one-cell ranges is 524,288 × up to 11 characters, about 5.8 M, under half the default. Excel writes no CDATA, comments or processing instructions besides the XML declaration. The reader is linear in the token length, so the limit bounds memory, not time. The error's `details.value` is `max + 1`, meaning "more than max": the limit trips before the token's end is read. The member is optional in the `ReadLimits` type so that a complete `ReadLimits` object written for 2.0 still compiles; `DEFAULT_READ_LIMITS` always has it |
| `maxSheets` | 10,000 | Sheet entries (`<sheet>` elements, worksheets or not) declared by `xl/workbook.xml`, counted while that part is parsed, so a longer list is refused before any later part or sheet is read (added in 2.2). `readSheetNames` applies it too. Excel itself has no fixed sheet limit, only memory; the many-sheet corpus file has 250. Ordinary workbooks have a part per worksheet, and the default `maxEntries` of 10,000 parts already stops a file from having 10,000 worksheets of its own, so the default refuses nothing a real file contains. Before 2.2 the sheet list cost time quadratic in its length (80,000 entries, a 1 MB file, blocked the event loop for 26 s); it is now linear. The limit bounds the sheet list and the bookkeeping per entry. It does not bound memory by itself: several entries may name one part, which is read once per entry (as in 2.1, each sheet gets its own copy), so memory is bounded by `maxCells` and `maxItems`, which count what every sheet builds, and by `maxTotalBytes`, which counts every read of the part. The error's `details.value` is `max + 1` and `details.part` names the workbook part. The member is optional in the `ReadLimits` type so that a complete `ReadLimits` object written for 2.0 or 2.1 still compiles; `DEFAULT_READ_LIMITS` always has it |
| `maxCells` | 10,000,000 | The reader's model costs 94–275 bytes of heap per cell (108 for dense numbers, 275 with unique strings), so 10M cells is about 1–2.7 GB, the most a browser tab or a default Node heap holds. `importDataset` also counts against it, separately, the empty fields its dataset adds: every data row gets a key for every column, `null` where the row has no cell, so a wide header over short rows costs rows × columns although the sheet holds few cells (since 2.4, §5.6). For CSV, where the reader limits do not apply, that count is the only use of `maxCells` |
| `maxColumns` | 16,384 (`XFD`) | The highest column any cell the read keeps uses, on each sheet read (added in 2.4): a cell with a value, a styled empty cell (with `styles` on) or a hyperlink's cell. Checked as each cell is kept, while the sheet streams in, so a wider sheet is refused at its first cell past the limit and later rows are not read; `<dimension>` is not trusted, and an empty unstyled `<c>` is not kept and does not count. The default is Excel's own width, so it refuses no sheet Excel, LibreOffice (16,384 since 7.4) or a script writing within the format can produce; cells beyond `XFD` are skipped with `CELL_OUT_OF_BOUNDS` as before. A width costs little to read but a value per column in every row of a dataset: before 2.4 a 614 KB file with a title in every column to `XFD` over 10,000 three-cell rows (46,000 cells, far under `maxCells`) exhausted a 4 GB heap in `importDataset`, building 164 million fields. A server or browser reading untrusted files should set it to the widest sheet it accepts, for example 256. The error's `details.value` is the offending cell's column number (1-based), `details.part` names the sheet part and `details.ref` the cell. `readSheetNames` reads no cells; it accepts and checks the member like any other. For CSV the same name limits the fields of one record (§5.3). The member is optional in the `ReadLimits` type so that a complete `ReadLimits` object written for 2.0 to 2.3 still compiles; `DEFAULT_READ_LIMITS` always has it |
| `maxItems` | 10,000,000 | Items other than cells that a read builds, all sheets together (added in 2.2): one per column object of a `<col>` range, row-property object (a row with height, hidden, outline or style attributes, counted once per row), merge, hyperlink (with the empty cell it may create), selection, defined name, kept style record (number format, cell format, indexed colour, and with `styles` on: font, fill, gradient stop, border), custom document property, rich-text run after the first of a string, and, since 2.8.0, each autofilter criteria entry, value, date group, condition and sort condition (§3.6). Each is counted before it is built; `readSheetNames` counts defined names. Without it a small file could make the reader build gigabytes: one `<col>` stands for up to 16,384 column objects, and a part listed under many sheet entries is read once per entry (before 2.2, 1,000 entries sharing one 6.6 KB part with a full-width `<col>` used 1.4 GB of heap and 9,999 exhausted a 4 GB heap; 40 entries sharing a part with one cell of 1M rich-text runs took about 2.9 GB). These items cost about as much heap as a cell, so the default matches `maxCells` and bounds a hostile file at about 1 GB before it is refused. A lower default was weighed and not taken: a sheet whose columns are defined or hidden up to `XFD` costs 16,384, and a 250-sheet workbook doing that on every sheet already reaches 4.1 M; an ordinary 1M-cell workbook with 20 such sheets, 5,000 row properties, 20,000 merges, 10,000 hyperlinks and 550 style records builds about 363,000. Separate from `maxCells`, which counts cells only as in 2.1, so a file that read under a given `maxCells` still does. The error's `details.value` is `max + 1`, also when a sheet's column objects, counted in one step, pass the limit |
| `maxCellTextLength` | 1 Mi (1,048,576) characters | One cell's text, as the cell will hold it: a shared string (`<si>`) or inline string (`<is>`), all rich-text runs together and phonetic runs left out, the text of a `<v>` and of a formula (`<f>`), counted in UTF-16 code units after entities and `_xHHHH_` escapes are decoded (added in 2.3). Since 2.4 it also bounds each shifted copy of a shared formula, as the cell would hold it, but softly: the copy's length is known before it is built, and a longer copy is not built; that cell keeps its cached value with `SHARED_FORMULA_UNRESOLVED` and the read goes on, so a file 2.3.0 read is not refused because a copy gained a few characters (a master's own `<f>` text is refused as any cell text). With `formulas: false`, and in `importDataset`, no copy is built and none is checked. It is counted while the text streams in, so a longer one is refused before it is held whole. The same limit bounds the other text the reader keeps from element content, counted as written: header and footer text, a defined name's formula, and each document property's value (core, extended and custom); Excel's own limits there are 255 and 8,192 characters. Since 2.8 it also bounds each autofilter value and custom-filter value (§3.6), counted as kept (entities decoded, `_xHHHH_` as written); `importDataset` does not read them. See the table below for which limit covers which text. A document property (core, extended or custom) longer than the limit fails the whole read with `LimitError` (`LIMIT_EXCEEDED`), although broken XML in those optional parts only warns (`BROKEN_OPTIONAL_PART`). Excel's own limit is 32,767 characters per cell (Google Sheets: 50,000), so nothing Excel writes comes near the default; it is 32 times that so that files from other writers that allow longer text (openpyxl, LibreOffice, scripts) still read, and it matches CSV's 1 MiB `maxFieldBytes`. Before 2.3 one string was limited only by `maxEntryBytes`: a 305 KB file held a 16,000,000-character shared string, and every cell using it carried the whole text into whatever quoted it (§5.6 issues, §7.3). The error's `details.value` is `max + 1` ("more than max"), `details.part` names the part and, for a sheet cell, `details.ref` the cell. `readSheetNames` reads no cell text but applies the limit to defined names. The member is optional in the `ReadLimits` type so that a complete `ReadLimits` object written for 2.0 to 2.2 still compiles; `DEFAULT_READ_LIMITS` always has it |
| `maxSharedStrings` | 5,000,000 | About 260 bytes of heap per short unique string with its cell (unique-strings file); stops a part of tiny `<si>` items (up to 44M in 512 MiB) before it exhausts memory |
| `maxTotalTextLength` | 256 Mi (268,435,456) characters | Text taken more than once, per call (added in 2.7). A string's first use is free: the text a file holds is already bounded by the byte limits. Each further use is charged its length (UTF-16 code units) before it is used: a shared string taken by a cell after the first cell that took it (rich text: all runs together; with `maxRows` the same, when the strings are filled in; a cell written twice is charged for both, even though the later one replaces it, so both paths agree), a hyperlink target taken by a link after the first link through the same relationship (a location after `#` is the link's own text and is not charged), and in `importDataset` each key built as a new string: a title joined from a header of several rows (`Group / Sub`, charged in every column it is built for, so a group title merged over many columns is charged once per column) and a deduplicated key (`Title_2`, `Title_3`, …); a title that is one cell's own text is free, and the data rows share the key strings, so keys cost nothing per row. Shared formula text is charged too (since 2.7.1): the cell that defines a shared formula holds its text for free, and every other cell that shares it is charged the length of the formula text it gets from `read`, whether a copy with shifted references (a new string per cell) or, for a formula without relative references, the same text again (one string in the workbook, but one copy per cell in a worker message or a JSON export). A cell that gets no formula text is not charged (`formulas: false`, or a shared formula that could not be resolved); a cell written twice is charged for both, as for shared strings. Inline strings, `<v>` text, CSV fields and formulas written out in their own cell are not charged. `importDataset` results hold values only, so it charges no formula text, and neither does `inspect`; `readCsv` charges nothing. Without it, repetition multiplies a small file: a header of 1,000 cells on one 1 Mi shared string (an 18 KB file) made `importDataset` build 1,000 keys of 1 Mi (76 s, 1 GB); one 15 M-character relationship target behind 10,000 hyperlinks (175 KB) cost 2.9 GB when 200 of the targets were touched; 1,000 cells sharing one 1 Mi string are 1.05 GB in a worker message, since structured clone copies a string once per reference; and one 8,189-character formula shared by 10,000 cells (a 53 KB file) made `read` build 160 million characters of formula text, while the same formula without relative references shared by 50,000 cells (255 KB) was a 392 MB worker message. Each is now refused at about 256 Mi of repeats. **One budget per call**: `importDataset` charges the read and the keys against it. A worker call charges the same as on the main thread, and `client.importDataset` also charges, before it posts the result, what structured clone writes once per row object beyond an ordinary key: the part of each key longer than 256 characters, times (rows − 1) (§5.5). So a worker `importDataset` can refuse a result the same call on the main thread returns (a survey export with 50 questions of 500 characters over 50,000 responses is refused there): each copy is real memory in the message and in the receiving thread. `client.read` and `client.parseCsv` charge nothing more (cells carry only the model's fixed short field names; CSV rows are arrays). Measured: the repository's fixtures and conformance corpus charge at most 1,979 characters. A synthetic 1,000,000-row sheet of 10 text columns in the shared strings table (5 distinct per row, 5 from a 50-value list of 7 to 18 characters, keys of 74 characters together) charges 41 Mi on `read` and in `importDataset`, about a sixth of the default at the default `maxCells`, and through the worker client 41 Mi on `client.read`, 41 Mi on `client.importDataset` (its keys are short) and nothing on `client.parseCsv` of the same data as CSV; a sheet of that size with much longer repeated values or keys comes closer to it, so raise the limit for such sheets (memory then grows only as their text does). `Infinity` turns it off. The error's `details.value` is the total charged when it passed `max` |
| `maxWarnings` | 1,000 | Then informational warnings are dropped and counted in one `WARNINGS_TRUNCATED`; data-loss warnings are still kept, up to 100 per code (§7.3) |

**Which limit bounds which text the reader keeps** (since 2.3):

| Text | Bounded by |
|---|---|
| Cell values: shared strings, inline strings, `<v>`, formulas, each shifted copy of a shared formula (since 2.4) | `maxCellTextLength` |
| Header and footer text, defined-name formulas, document property values (core, extended, custom) | `maxCellTextLength` |
| Text in attributes: sheet names, defined-name names, custom property names, hyperlink targets (relationship `Target`), locations, tooltips and display text, number format codes, `sqref` ranges | `maxXmlTokenLength` (the whole tag with its attributes). A hyperlink target with a location is kept as the target, `#` and the location, from two attributes, so the kept string can reach twice `maxXmlTokenLength` |
| Comments and notes, threaded comments, tables (and their column names), data validations (and their prompts), drawings, pivot tables | Not read: comments, tables, drawings and pivots are reported as `UNSUPPORTED_PART`; data validations are skipped |

**`details.value` on a `LimitError`.** For the limits checked while something is still being read (`maxXmlTokenLength`, `maxSheets`, `maxItems`, `maxCellTextLength` in `read`), it is `max + 1`, meaning "more than max": the full size is not read. For the limits checked on something already whole (`maxInputBytes`, `maxEntries`, `maxEntryBytes`, `maxCells`, the CSV `maxFieldBytes` and the CSV `maxCellTextLength`) it is the actual size; a quoted CSV field past them is counted to its end rather than built, so its value is still the whole field's size. For `maxColumns` it is the column number of the first cell past the limit in `read`, and the position of the first field past it (so `max + 1`) in `parseCsv`/`readCsv`; for the dataset count of `importDataset` (`maxCells`, with `details.rows` and `details.columns`) it is the empty fields counted up to the row that passed the limit. So the same name, `maxCellTextLength`, gives `max + 1` from `read` and the field's real length from `parseCsv`/`readCsv`; compare with `max`, not with a fixed value.

Method: `test/fixtures/read/generate_corpus.py` (openpyxl 3.1.5) writes dense, repetitive-number, repetitive-string, styled-empty, many-sheet, long-text and unique-string workbooks of 0.5–2M cells; `test/fixtures/read/measure_limits.mjs` reports entries, sizes, ratios, XML depth and read time for each, and heap per cell was measured with `--expose-gc` around `read()`. Reading 2M dense cells took 1.8 s on an Apple-silicon laptop (Node 24); performance proper is JSE-8.

Spreadsheet format limits are always enforced and cannot be configured: 1,048,576 rows, 16,384 columns (`XFD`). A cell reference beyond them is skipped with warning `CELL_OUT_OF_BOUNDS`.

How the reader works, as far as the API is concerned:

- The whole archive is held in memory, because the zip central directory sits at the end of the file. Parts are inflated one at a time and streamed through the XML pull tokenizer, so a sheet's XML is never held whole. The shared strings table is held whole.
- Parts are found through relationships (`_rels/.rels` → workbook → sheets), never by fixed path, so files from Google Sheets, Numbers and LibreOffice, which use different part names, work. Part names are compared case-insensitively, as OPC requires. Absolute and relative relationship targets are both resolved.
- Cells and rows without an `r` attribute (allowed by the schema) are placed by position. A missing or wrong `<dimension>` is ignored; `sheet.dimension` is computed from the cells.
- ISO/IEC 29500 Strict files are read like transitional ones (§12 Q9): the tokenizer reports names without namespace prefixes, relationship types are matched by their last path segment (`/worksheet`, `/sharedStrings`, …), which Strict and transitional share, and `t="d"` (ISO 8601 date) cells are read. The writer writes transitional only.
- **Formats.** Detection is a table: the container signature (CFB, zip), then the content type of the workbook part, each entry naming the decoder that reads it. `.xlsx`, `.xltx`, `.xlsm` and `.xltm` share the SpreadsheetML decoder; for the macro-enabled two, one `UNSUPPORTED_PART` warning says the VBA macros are not read or run. Formats without a decoder in 2.0 throw `UNSUPPORTED_FORMAT` with `details.format`: `'cfb'` (`.xls`, or an encrypted/password-protected `.xlsx`, which is a CFB container), `'xlsb'`, `'ods'`, `'unknown'` (no zip signature). They are a phase boundary, not a design limit: supporting `.xlsb` or `.xls` later is a new decoder plus its table row. A zip without a workbook part is `NOT_XLSX`. A workbook part with a missing or unknown content type is read as SpreadsheetML (`.bin` as `.xlsb`).
- **Unread parts are not lost at the zip level.** The reader parses only the parts the model represents, but the archive stays addressable by part name until the read ends, and an internal (not yet public) option returns every unparsed part byte for byte. A later release can use it to carry drawings, comments, VBA or custom XML through a read-modify-write.
- Unsupported content (drawings, charts, comments, pivot tables, tables, OLE objects, form controls, VBA, external links, chart sheets, …) gives one `UNSUPPORTED_PART` warning per kind. Chart, dialog and macro sheets are not worksheets: they are left out of `sheets` and `readSheetNames`, and defined names local to them are dropped.
- **The package scan** (since 2.5). After the sheets, the reader walks the whole relationship graph, from the package root through the workbook and every sheet (also sheets left out by `sheets`) to every part those reach (drawings, VML drawings, tables, ActiveX parts, …). It reads only relationships parts, each once, within the zip and XML limits, and never inflates the parts it finds. It reports, once per kind, the kinds that are active or embedded content or a link out of the file, wherever they sit: `'activeX'` (a `control` or `activeXControlBinary` relationship), `'embeddedPackage'` (a `package` relationship, a file such as a `.docx` embedded under `xl/embeddings/`), `'customUI'` (a root `…/relationships/ui/extensibility` relationship, 2006 and 2007 namespaces: a ribbon customisation, `customUI/customUI.xml` or `customUI14.xml`), `'webExtension'` (an Office web add-in: the `webextensiontaskpanes` and `webextension` relationships, `xl/webextensions/`), and `'oleObject'`, `'vbaProject'`, `'externalLink'`, `'connections'`, `'queryTable'` and `'macrosheet'` where the workbook's and the read sheets' own relationships did not already report them (an OLE object referenced from a drawing, a query table under a table, an ActiveX control on a sheet not read). `'vbaProject'` covers the VBA family: the project, its signatures (`vbaProjectSignature`, `…Agile`, `…V3`), `wordVbaData` and toolbars attached to a macro workbook (`attachedToolbars`, `xl/attachedToolbars.bin`). Excel 4 macro sheets are macro sheets under all three relationship types, ECMA `…/macrosheet` and Microsoft's `…/xlMacrosheet` and `…/xlIntlMacrosheet` (before 2.5 only the first was reported; all three were left out of `sheets`).
- **Matching** (since 2.5). Relationship types are compared without regard to case (`OLEOBJECT` is `oleObject`). A part's content type is a backstop: a part with the content type of an ActiveX control (`application/vnd.ms-office.activeX+xml`, `application/vnd.ms-office.activeX`), an OLE object (`application/vnd.openxmlformats-officedocument.oleObject`, `application/vnd.ms-office.oleObject`), VBA (`application/vnd.ms-office.vbaProject`, `…vbaProjectSignature`, `application/vnd.ms-excel.attachedToolbars`), a macro sheet (`application/vnd.ms-excel.macrosheet+xml`, `…intlmacrosheet+xml`), a web add-in (`application/vnd.ms-office.webextension+xml`, `…webextensiontaskpanes+xml`) or an embedded Office file (Word, Excel and PowerPoint documents, templates, add-ins, slides and slide shows, macro-enabled or not) is reported as that kind whatever relationship reaches it, so an `image` relationship to an OLE object gives both `'image'` and `'oleObject'`. When `[Content_Types].xml` lists several Overrides for equivalent part names (or several Defaults for one extension), each is checked, so a later passive type cannot hide an active one; `contentType` for format detection still takes the last, as before. Drawings, images, comments, tables, pivots and the other passive kinds are reported as before, from the workbook's and the read sheets' own relationships only, so an image inside a drawing still gives just `'drawing'`.
- **Part names** (since 2.5). Zip entry names and relationship targets are compared as OPC defines part-name equivalence: case-insensitively, after decoding percent-escapes once, as UTF-8, on both sides. So the target `../media/image%201.png` reaches the entry `xl/media/image%201.png` and `xl/media/image 1.png`, `%C3%A4` reaches `ä`, and an entry whose name is percent-encoded is found (2.4.0 compared the decoded target with the raw entry name, so it missed `x%6Cl/workbook.xml` and read such a file as `NOT_XLSX` or with `MISSING_PART`). The canonical form keeps `%2F`, `%5C`, `%25`, a `%` that starts no escape (as `%25`) and bytes that are not valid UTF-8 encoded, so a double encoding such as `%2541` stays the text `%41` and never reaches `A`; applying it again changes nothing. One consequence: 2.4.0 also matched a target such as `%2561` with an entry named `%61`, by decoding only the target; now the entry `%61` is the part `a`, and the target names the part `%61`, so they no longer match (in a 40,000-file name fuzz against 2.4.0 this affected 4 files, all with a literal `%` or `%25` spelled differently in the entry name and the target). **Equivalent names are an invalid package**: two entries whose names are equal in this form, for example `a b` and `a%20b`, or `%5Btrash%5D/x` and `[trash]/x`, throw `ZIP_INVALID`, as entries that differ only in case always did; 2.4.0 read such a file. **Names OPC forbids** give one `UNSUPPORTED_PART` warning with `partKind: 'invalidPartName'` and every offending name in `parts`: a zip entry name, or a relationship target, with a segment that contains `%2F` or `%5C`, a percent-encoded dot segment (`%2E`, `%2E%2E`, `.%2E`), or a segment that ends in a dot (for an entry name this includes `.` and `..`; a target may use literal `.` and `..` as relative references). The same warning covers the other shapes OPC forbids: a relationship target that names package metadata (a relationships part `…/_rels/*.rels` or `[Content_Types].xml`; the scan still reads that part's own relationships), a `<Relationship>` without an `Id` (or with an empty one) or without a `Target` (the model ignores it, as 2.4.0 did, but the scan classifies it by its type and, if it has one, its target), an Override `PartName` in `[Content_Types].xml` with a forbidden segment, and a target or PartName longer than 196,605 characters (three times the 65,535 bytes a zip entry name can have). The length is checked before dot segments are resolved, and such a target or PartName is not resolved or decoded at all: `read` treats it as a target that matches nothing. So a part reachable only through a padded target (200 KB of `./` or `a/../` before `worksheets/sheet1.xml`) is missing for `read`, with `MISSING_PART`, and unreferenced; 2.4.0 read it (a behaviour change that fails closed). For a forbidden target or relationship, `parts` names the relationships part that holds it; for a PartName, `[Content_Types].xml`. A forbidden target is followed under both readings: as a decoder reads it (`%2F` and `%5C` separate segments, `%2E%2E` is `..`) and literally (the escapes are part of one name), so active content behind it is reported whichever way Excel resolves it. `read` reads the part 2.4.0 read: the decoder's reading, except when the target has a malformed escape (a `%` that starts no escape, or escapes that are not valid UTF-8): 2.4.0's decoding then failed and the whole target was taken literally, so `read` takes the literal reading too. So a sheet behind `x/%2E%2E/worksheets/sheet1.xml`, or behind `xl/%2f/%3%%é.xml` named so in both the target and the zip, is read as in 2.4.0. An Override PartName applies its content type under both readings for the scan, and every content type given for a part is checked (any active one wins). Format decisions (`read`'s choice of decoder, `detectFormat`) use the content types exactly as 2.4.0 did: the last Override with the same raw PartName, so a forbidden Override such as `/xl/x/../workbook.xml` cannot change the format.
- **Unreferenced parts** (since 2.5). A part no relationship reaches (a `vbaProject.bin` without a relationship, an executable dropped into the zip, with or without a content type) gives one `UNSUPPORTED_PART` warning with `partKind: 'unreferencedPart'`: `part` names the first such part in zip order, `parts` lists every one in zip order, and the message gives their number. `parts` has at most one name per zip entry, so its length is bounded by `maxEntries` (each name by the zip format's 65,535 bytes); its strings are the entry names the zip already holds. Parts reached only through an unreferenced part are unreferenced too, and so is a relationships part that is not well-formed XML, together with the parts only it would reach (the read goes on). Every relationships part in the zip is read as its owner's relationships, also when nothing reaches its owner, so the kinds above are reported for whatever any relationships part lists; what only such a part lists stays unreferenced. Not reported: `[Content_Types].xml` and the relationships part of a reached part. Nothing is exempt by name, `[trash]/` included: Office 2007 and 2010 could leave discarded parts in a `[trash]/` folder at the package root; Excel never loads them (parts load only through relationships), but their bytes are in the file, so they are reported like any other. A consumer that wants to accept such files can check that every name in `parts` starts with `[trash]/`. The thumbnail (`docProps/thumbnail.*`), printer settings (`xl/printerSettings/*.bin`), `xl/calcChain.xml`, custom XML and the document properties have their own relationship types, so in a well-formed package they are reached; an orphaned copy of one is reported, because an exemption by name would be the place to hide a payload. Evidence: none of the test corpus files (the openpyxl, LibreOffice and import fixtures and every conformance-corpus file this library writes) has an unreferenced part. Files saved by Excel and Numbers are not in the corpus; a part they leave unreferenced would be reported, and is a bug report worth filing.
- **External targets** (since 2.6, JSE-85). A relationship with `TargetMode="External"` points outside the package, and Excel may fetch its target when the file is opened, without asking: a linked picture (an `image` relationship of a drawing whose target is `http://…`, `https://…`, a UNC path `\\host\share\…` or `file:…`) is a tracking beacon, and a UNC or `file:` target can make Windows send the user's NTLM credentials to that host. Every relationship in any relationships part of the package (the root, the workbook, every sheet, drawings, charts, external links, an orphaned relationships part, …) that is not a hyperlink and that is external, or may be read as external by another program, gives one `UNSUPPORTED_PART` warning with `partKind: 'externalTarget'` for the whole package. It fails closed: **whatever the relationship's kind**, so a linked OLE object gives both `'oleObject'` and `'externalTarget'`, an external link gives `'externalLink'` and, for its `externalLinkPath` (or `xlPathMissing`, `xlStartup`, …) relationship, `'externalTarget'`, and the same holds for `connections`, `queryTable`, `control`, `package`, `image` and types no one has defined. Hyperlinks are exempt in every case: the transitional and Strict `…/hyperlink` types, compared as whole URIs without regard to case, so a made-up type ending in `/hyperlink` is reported; a hyperlink opens only when it is followed. Reported as well, although the model reads the target as a part name inside the package as before: a `TargetMode` that is present but, as the attribute is decoded, neither `Internal` nor `External` in any letter case (`" External"`, `"External "`, `"1"`, `""`, `"Internal, External"`); a second `TargetMode` attribute, one with a namespace prefix (`p:TargetMode`) or in another letter case (`targetMode`); and an internal target, or any other attribute whose local name is `Target` (a second or prefixed one), that starts with a URI scheme (RFC 3986: a letter, then letters, digits, `+`, `-` or `.`, then `:`, after leading spaces; so also `C:/…`), starts with `//`, or contains a backslash. Part names (`../media/image1.png`, `/xl/media/image1.png`, percent-encoded names, a colon after the first segment) are not reported. The warning's `part` is the first relationships part (a zip entry name, such as `xl/drawings/_rels/drawing1.xml.rels`) that holds such a relationship, `parts` lists every one in the order the scan reads them (each once, so at most `maxEntries`), `relationshipTypes` gives the first 16 distinct relationship types (compared without regard to case; a type over 128 characters is given as its first 64, `…` and its length), and the message gives the number of relationships. The targets themselves are never included, resolved or fetched. 100,000 such relationships in one part are one warning with one part and one type. The checks are one pass over each `<Relationship>`'s attributes as written. This is a warning, not a refusal: files `read` read before 2.6 still read. To refuse them, check for `partKind: 'externalTarget'`. Evidence: no file of the test corpus (the openpyxl, LibreOffice and import fixtures and the conformance corpus this library writes, whose hyperlinks are external relationships) has one; this library writes no external relationship other than hyperlinks.
- Styles: each `cellXfs` entry is one frozen `Style` (§12 Q8). Pattern fills come back with `type: 'pattern'`, so `fill.type` tells pattern and gradient fills apart. A style records only what differs from the defaults: font 0 (the workbook default font), fills 0 and 1 (the required `none` and `gray125` placeholders) and border 0 are left out, and `numFmtId` 0 (General) gives no `numFmt`. `applyFont` and the other apply flags are ignored, as Excel does for cell formats.
- Values: `t="s"`, `"inlineStr"` and `"str"` are strings (or rich text), with `_xHHHH_` escapes decoded; `"b"` booleans; `"e"` errors, including codes newer than the seven of ECMA-376 (`#SPILL!`, `#CALC!`, …), returned as written; `"d"` ISO dates; numbers otherwise, converted to `Date` when their number format is a date format (§3.4.1). A formula's cached value sets `value` and `type`; without one the cell is `type: 'empty'` with its `formula`. Shared formulas are expanded (§12 Q6), except from a master longer than 8,192 characters and except copies longer than `maxCellTextLength` (§3.4.2); data-table formulas (`t="dataTable"`) give their cached values only.
- **`rawText`** (from 2.1.0): converting `<v>` to a JavaScript number loses what the file says: `1234567890123456789` reads as `1234567890123456800`, `50.30` as `50.3`, `1E-7` as `1e-7`, `-0` as `0`, and a `t="d"` cell is always a `Date`. With `rawText: true`, such cells also get `cell.rawText`, the characters of `<v>` exactly as stored: XML entities and character references decoded and line ends normalised (as for any XML text), nothing trimmed, no `_xHHHH_` decoding. `value` and `type` are what they would be without the option, so the cell still says it was a number or a date. Default false: no `rawText` key is added and the model is the same as before 2.1.0. The worker's `read` passes the option through; `importDataset` (§5.6) returns coerced column values, not cells, and does not take it.

  | Cell in the file | `value` / `type` | `rawText` |
  |---|---|---|
  | `<v>50.30</v>` (no `t`, or `t="n"`) | `50.3` / `'number'` | `'50.30'` |
  | `<v> 42 </v>` | `42` / `'number'` | `' 42 '` |
  | `<v>1&#46;50</v>` | `1.5` / `'number'` | `'1.50'` |
  | `<v>abc</v>` (not a finite number) | `'abc'` / `'string'` | `'abc'` |
  | date-formatted `<v>45306.50</v>`, `dates: 'date'` | `Date` / `'date'` | `'45306.50'` |
  | the same, `dates: 'serial'` | `45306.5` / `'number'` | `'45306.50'` |
  | `t="d"` `<v>2024-01-15</v>` (either `dates` value) | `Date` / `'date'` | `'2024-01-15'` |
  | `t="d"` text that is not an ISO date | the text / `'string'` | the text |
  | formula with a cached number (plain, shared, array; `formulas` on or off) | cached value | the cached `<v>` text |
  | `t="b"`, `t="s"`, `t="inlineStr"`, `t="str"`, `t="e"` | unchanged | not set |
  | empty or blank `<v>`, or no `<v>` | no value | not set |
- **`maxRows`** (for previews and import limits, §5.6):
  - **Rows:** on the first row at or beyond `maxRows`, the sheet parser jumps to the end of `<sheetData>` with a plain text search, without tokenizing the skipped rows. The elements after it (merges, hyperlinks, views, autofilter, print setup) are still read, and one `ROWS_TRUNCATED` warning is reported per sheet. Rows are stored in ascending order (ECMA-376 §18.3.1.73 `[to verify]`), so nothing below the limit is lost.
  - **Shared strings:** the table is decoded after the sheets, and only up to the highest index the rows read use; the rest of the part is skipped the same way. So `maxSharedStrings` only applies to the entries decoded. A string index past the table gives `INVALID_SHARED_STRING`, as on the full path; the sheet's `dimension` was already computed by then and may still include that dropped cell.
  - **Still read in full:** the sheet and shared-string parts are still inflated to the end.
  - **Without `maxRows`,** shared strings are parsed before the sheets, as always.
  - **Measured** on a 100,000 × 10 sheet (`styles: false`, median of 7 reads, Node 26 on an Apple M2 under light load):

    | sheet | full read | `maxRows: 25` |
    |---|---|---|
    | numbers only | 517 ms | 77 ms |
    | 1M unique strings | 941 ms | 166 ms (412 ms before the shared strings were decoded lazily) |
- Column widths: the file stores characters plus padding (ECMA-376 §18.3.1.13); the reader converts back to the characters Excel's UI shows, the unit `ColumnWidth` uses, so a width of 20 written by the writer reads back as 20. Files from tools that store the UI value directly (openpyxl writes `30` for 30) read as Excel shows them (29.29).
- Print setup: the `_xlnm.Print_Area` and `_xlnm.Print_Titles` defined names become `sheet.print.printArea` and `printTitles` and are not repeated in `definedNames`; `_xlnm._FilterDatabase` is implied by `sheet.autoFilter` and dropped.
- **Yielding** (JSE-24). As with the writer (§5.1), a read on the main thread used to be one long task in Chromium: for 100k and 300k rows of 7 columns in Chromium 150 that was about 535 and 1,580 ms with no frame rendered, and no timer, input or abort ran until the read finished. There were two causes. Awaiting the decompressor and the part parsers only runs microtasks. And each zip entry was written to `DecompressionStream` in one piece, which Chromium inflates in batches of up to about 50 ms. Now `read` (and `client.read` inside a worker) returns to the event loop between XML chunks of every streamed part (sheets, shared strings, styles, theme) once about 16 ms have passed, using the writer's mechanism (`setImmediate`, else `MessageChannel`, else `setTimeout(0)`). It also feeds compressed data to the decompressor in 256 KB slices. In `bench/browser/read-yield.bench.test.ts`, no task is over 50 ms, the longest gap between frames is 18 ms, and total time is within noise (+0.4 % to +2.3 %). The model is deep-equal to before on the conformance corpus and the read fixtures under five option sets, and on a 300k-row file. A read inside a worker takes the same time as before. The budget is internal, not an option. `readCsv` already yields between 1M-character chunks and is unchanged (17 ms frame gaps at 300k rows). Since 2.2 (JSE-52) the signal is also consulted while the workbook part is parsed (at least every 256 sheet entries), for every entry of the sheet list and every defined name, and (since 2.5) for every part the package scan visits (these steps also yield on the same budget), and between 256 KB slices of a stored (uncompressed) part, which the zip reader hands over in one piece. `readSheetNames` gets the same checks. Some steps are synchronous and consult the signal without yielding: building the relationship map and the unsupported-part warnings, and the package scan's pass over a relationships part and over the zip's part names (every 4,096 relationships or names), attaching a sheet's hyperlinks when it is finished (every 4,096 hyperlinks, bounded by `maxItems`), filling in deferred shared strings with `maxRows` (every 4,096 cells, bounded by `maxCells`) and the CRC-32 of a stored entry before its first byte is used (every 1 MiB, bounded by `maxEntryBytes`). The zip central directory is read in one synchronous step bounded by `maxEntries`, and building a sheet's column objects in one step of at most 16,384 per sheet. So a long-running phase cannot outrun an abort, but at the default limits a single step can still take a few hundred milliseconds on a hostile file (about 0.5 s for 1M hyperlinks or relationships on an Apple-silicon laptop).

### 5.2.1 Inspect (`inspect`, added in 2.5)

`inspect` checks a file the way `read` does, part by part, without building its cells. It is for a server or browser that must decide whether an upload is a real, safe workbook before (or instead of) reading it into the model: `read` of a 20 MiB `.xlsx` can hold well over a gigabyte of heap, and `maxRows` skips the rest of a sheet without checking it.

```ts
export function inspect(input: BinaryInput, options?: InspectOptions): Promise<InspectResult>;

export interface InspectOptions {
  limits?: Partial<ReadLimits>;        // the same limits as read, the same defaults
  signal?: AbortSignalLike;
}

export type InspectFormat = 'xlsx' | 'xlsm' | 'xltx' | 'xltm';

export interface InspectResult {
  format: InspectFormat;
  sheets: InspectedSheet[];            // the worksheets, in book order (as read's workbook.sheets)
  partKinds: ExcelPartKind[];          // the kinds of `warnings`, each once, in the order found
  warnings: ExcelWarning[];            // read's UNSUPPORTED_PART warnings for the file; no other warnings; not capped
  parts: number;                       // parts in the package (zip entries that are not folders)
  inflatedBytes: number;               // bytes inflated, as maxTotalBytes counts them
  cells: number;                       // all worksheets, as maxCells counts them (a cell written twice counts twice)
  sharedStrings: number;               // items in the shared strings table
}

export interface InspectedSheet {
  name: string;
  index: number;
  state: 'visible' | 'hidden' | 'veryHidden';
  part?: string;                       // left out when the sheet's part is missing
  cells: number;                       // as maxCells counts them: each <c> kept with a value, formula or style, a cell written twice counted twice
  dimension?: string;                  // read's sheet.dimension; left out for a sheet without cells
}
```

**The guarantee.** Under the same `limits`, every file `read` (with its default options) refuses, `inspect` refuses with the same error: the same class, `code` and `details`. Every `UNSUPPORTED_PART` warning `read` gives for a file, `inspect` returns (the same warning, with the same `partKind`), so a part kind `read` reports is in `partKinds`. Read options that read less (`sheets`, `styles: false`, `formulas: false`, `richText`, `dates`, `dateZone`, `rawText`) refuse no file that `inspect` accepts. One exception, `inspect`'s own: the shared-formula masters and the reference records it keeps instead of formula text (see What it holds) count against `maxItems`, and past it `inspect` refuses at that point with `LIMIT_EXCEEDED` (`details.limit: 'maxItems'`, `details.part`, `details.ref`, `details.sharedFormulaMasters`, `details.sharedFormulaReferences`), which can come before an error `read` would give later in the file. A second exception is `maxTotalTextLength`: `inspect` holds no cell text and charges nothing against it, so a file `read` refuses for its repeated text (shared strings used again, hyperlink targets, shared formula text) is accepted by `inspect`; such a file is refused when it is read. `maxRows` is not covered: a capped read counts a cell whose shared string index is past the table toward `maxCells` before the strings are decoded, so with a tight `maxCells` it can refuse a file that the full read and `inspect` accept.

How it is kept: `inspect` is `read`'s own code path with every check in the same order. The sheet and shared-string parsers run in a mode that converts, checks and counts each cell and string as `read` does and then drops it. So whatever `read` checks or reports in a later version, `inspect` checks and reports too. Tests hold it: a differential test over the repository's fixtures, the conformance corpus and generated hostile files (a `DOCTYPE` in each kind of part and in parts named or typed as images or binaries, XML parts in UTF-32, UTF-7 or EBCDIC or declaring another encoding, zip and ratio bombs in read and unread parts, every zip and reader limit, encrypted, CFB, ODS, `.xlsb`, a zip that is not a workbook, truncated and corrupted archives, VBA, macro sheets, external links, connections, OLE objects, query tables), under the default limits, a tight set and each file's own limits; and a seeded fuzz of 3,000 mutated workbooks (their parts' text, their part list and relationships, their zipped bytes, random tight limits).

**What it checks beyond read.** So `inspect` can refuse files `read` accepts:

- Every zip entry is inflated to its end, including parts `read` never opens (images, VBA projects, OLE objects, drawings, comments, unreferenced parts): `maxEntryBytes`, `maxRatio` and the CRC-32 apply to each, and `maxTotalBytes` to all of them together.
- **Every part `read` does not parse, whatever its name or content type**, and every optional part `read` stops parsing at malformed XML (the theme and the document properties, `BROKEN_OPTIONAL_PART`), has its bytes searched for `<!DOCTYPE`, in any letter case, and is refused with `XML_DTD_FORBIDDEN` (`details.part` names it). The search reads one byte per character, so it finds the declaration in ASCII-compatible text (UTF-8 and the single-byte code pages) and in UTF-16 and UTF-32 of either byte order (NULs between the characters). It also finds three common UTF-7 spellings (`+ADw-!DOCTYPE`, `+ADw-+ACE-DOCTYPE`, `+ADwAIQ-DOCTYPE`), but only as a courtesy: UTF-7 has many spellings, and the guarantee against UTF-7 rests on the encoding check below. Parts `read` parses are checked by its tokenizer, which refuses a `DOCTYPE` in the markup. `read` parses every relationships part once (its package scan, §5.2); `inspect` uses those relationships and does not inflate the parts again, so `maxTotalBytes` counts each once. A relationships part the scan skipped as not well-formed is searched like any other part.
- **Every XML part must be UTF-8 or UTF-16, with a well-formed declaration at the very start or none**, as the package format (ECMA-376 Part 2) and XML 1.0 require, including the parts `read` parses: a part whose content type ends in `xml` or `+xml` or names a VML drawing, whose name ends in `.xml`, `.rels`, `.vml` or `.svg`, or that a relationship of a non-binary kind targets. The binary kinds are `image`, `oleObject`, `package`, `vbaProject`, `vbaProjectSignature`, `vbaProjectSignatureAgile`, `vbaProjectSignatureV3`, `attachedToolbars`, `printerSettings`, `activeXControlBinary`, `thumbnail`, `font`, `media`, `audio`, `video`, `hyperlink`, `attachedTemplate`, `externalLinkPath` and `xlBinaryIndex` (compared without regard to case); every other internal target is an XML part, so a drawing relationship to `d.png` makes `d.png` one. A relationship without an `Id` (or `Type`) does not class its target as XML; the package scan reports its relationships part as `invalidPartName` (§5.2). The start of each XML part is read however the inflater splits it (the same code for parts `read` parses and parts it does not): its first four bytes, then, decoded as UTF-8 or UTF-16 by its byte order mark or, without one, by `<?` in UTF-16 of either byte order, its declaration up to `?>`, which may not be longer than `maxXmlTokenLength` (`LIMIT_EXCEEDED`, `maxXmlTokenLength`, as for any token). Refused with `XML_MALFORMED`: a part that begins with a UTF-32 or UCS-4 byte order mark or `<` pattern, the UTF-7 signature (`+/v`) or `+ADw` (an encoded `<`), or the EBCDIC form of `<?xml`, or whose declaration names any encoding other than UTF-8 or UTF-16 (`details: { part, encoding }`, for example `'UTF-32LE'`, `'UTF-7'`, `'EBCDIC'`, `'ISO-8859-1'`); a declaration that does not follow the XMLDecl production exactly (`<?xml`, then `version="1.x"`, an optional `encoding` and an optional `standalone`, in that order, each once, quoted; `details: { part, declaration }`), which includes `<?XML …?>` in another letter case (XML parsers reject it, since `xml` in any case is a reserved target); and a `<?xml` processing instruction anywhere but at the very start, after a comment, a processing instruction, a space or the root element (`details: { part }`). What a file declares is given as at most 40 printable ASCII characters. This is what the guarantee against other encodings rests on: an XML parser decodes a part as UTF-7, UTF-32, EBCDIC or a code page only because of its byte order mark, its first bytes or its declaration at the very start, and each of those is refused unless it says UTF-8 or UTF-16. No new error code: such a part is not well-formed package XML, and `read` decodes every part as UTF-8 or UTF-16. For parts `read` parses these refusals come only after the read has succeeded, so `read`'s own errors come first.
- Parts `read` does not parse are not checked for well-formedness, because Excel's own VML is not well-formed XML. Nested archives and compressed streams inside binary parts are never opened, so a declaration inside them is not seen; nor is one in an EBCDIC (or other non-ASCII-compatible, non-UTF) encoding in a part that is not an XML part.

**False positives.** The search does not parse, so it also refuses, though no XML parser would read a DTD from them: a `<!DOCTYPE` inside a comment or CDATA section of a part `read` does not parse (drawings, comments, chart sheets, custom XML, …); likewise `<?xml` inside a comment or CDATA section of such a part, for example `<root><![CDATA[<?xml version="1.0"?>…]]></root>` in `customXml/item1.xml`, is refused with `XML_MALFORMED` as a declaration not at the start (the same text in a part `read` parses is accepted, since its tokenizer sees it as character data); an SVG image that carries `<!DOCTYPE svg …>` (as some editors export them); and any binary part (image, VBA project, OLE object or embedded file stored without compression, printer settings) whose bytes happen to contain the letters `<!DOCTYPE`, for example an embedded HTML or SVG file. The encoding check refuses an XML part declaring a single-byte code page such as `ISO-8859-1` or `windows-1252` even when its text is plain ASCII. None of these occur in the repository's fixtures or the conformance corpus.

**What it holds.** No cells, no shared strings, no merges, selections or row properties, no autofilter values or sort conditions (it checks and counts them as `read` does, and keeps one small entry per filtered column while the sheet is read), a hyperlink only when its cell could be past `maxColumns`, and no shared-formula text beyond a fixed amount: a master keeps its text only until a copy of it needs it, as `read` compiles a master only then, and only while the masters' text waiting on a sheet is at most 8 MiB (as UTF-8, outside the JavaScript heap for all but short masters); past that the oldest are shaped. A shaped master keeps numbers only: its position, length and relative bounds, and whether its copies fit `maxCellTextLength`, from the shortest and longest text a copy can have. When the limit falls between those two (a limit below about five times a master's length, such as 1,000 for long formulas), the master keeps, instead of its text, one record per distinct relative row or column it refers to (its value and how often: three numbers in an array on the JavaScript heap), from which each copy's exact length is computed. **Every live master (one per `si`; redefining an `si` replaces its master, and its records, waiting text and the master itself are dropped, so nothing is kept per redefinition) and every record count against `maxItems`**, together with what the read built besides cells; past it, `inspect` refuses with `LIMIT_EXCEEDED` (the exception above). So `inspect` can be stricter than `read` here, and whether it is depends also on how much text of masters without copies a sheet carries: past the 8 MiB of waiting text, masters are shaped before any copy needs them, and their records then count from that point (in review, 1,100 masters of 8,000 characters without copies passed with a small `maxCellTextLength`, and 50 more were refused with `sharedFormulaReferences`). No file in the repository's fixtures or conformance corpus comes near it. The records live on the JavaScript heap, so a worker's heap cap (`resourceLimits`) counts them; only the waiting text of long masters, at most 8 MiB per sheet, lives outside it (as UTF-8 bytes). `maxItems` bounds the masters and records, so **a consumer that caps the heap must set `maxItems`** (the example below and the server guidance use 100,000). It still holds the input, the relationship lists, the warnings `read` would keep (bounded by `maxWarnings`), the sheet being checked's column definitions, and the styles table and the defined names, which only `maxItems` bounds: at its default of 10,000,000 a 0.3 MiB file with a million cell formats costs about 100 MB of heap (measured in review). Measured on Node 26 (Apple M2), peak heap while it runs: a 1,000,000-cell sheet, `read` about 120 MB and `inspect` about 30 MB, the same as for 100,000 cells (most of it is garbage the young generation collects); a 19.8 MiB file of 3,420,000 cells over two sheets, `read` about 410 MB in 2.2–2.5 s, `inspect` about 30 MB in 2.0–2.3 s; 400,000 cells that are each a shared-formula master of their own `si`, with `maxItems: 100000`, about 50 MB until the refusal, against 27 MB for as many ordinary formulas (349 MB before masters were counted). With the old generation limited to 32 MB (`--max-old-space-size=32`) `inspect` still checks the 19.8 MiB file; `read` runs out of memory at 256 MB. **Time.** About `read`'s: every part is parsed and every cell converted, and a master is scanned only when a copy needs it (6,000 masters of 998 characters without copies: `read` 28 ms, `inspect` 29 ms). Past the 8 MiB of waiting text, the masters shaped to stay within it cost a scan of their text that `read` never makes: 30,000 masters of 998 characters without copies, `read` about 140 ms, `inspect` about 360 ms, or 450 ms with `maxCellTextLength: 1000` (before, `inspect` scanned every master: about 16 times `read` in review).

**The signal** is consulted as in `read` (§5.2, Yielding), between the parts `read` does not parse, and between 256 KB pieces of each part searched; the event loop gets a turn on the same budget.

`inspect` reports no warnings other than `UNSUPPORTED_PART`: missing parts, broken optional parts and damaged cells are found by `read`, which keeps the cells they concern.

```ts
import { isExcelError } from 'javascript-excel';
import { inspect } from 'javascript-excel/read';

// maxItems bounds what inspect still holds: the styles table and the defined names (and what read builds besides cells).
const limits = { maxColumns: 256, maxCells: 1_000_000, maxItems: 100_000, maxEntryBytes: 64 * 1024 * 1024, maxTotalBytes: 128 * 1024 * 1024 };
try {
  const report = await inspect(upload, { limits, signal: AbortSignal.timeout(10_000) });
  // 'externalTarget': any relationship to a target outside the file (linked pictures, linked OLE objects, external links, ...).
  // Not covered by it: formulas such as IMAGE() or WEBSERVICE(), and the web query address inside connections.xml ('connections').
  if (['vbaProject', 'externalLink', 'externalTarget'].some((k) => report.partKinds.includes(k))) refuse('active content');
  else accept(report.sheets.map((s) => `${s.name}: ${s.cells} cells`));
} catch (err) {
  if (isExcelError(err)) refuse(err.code);   // LIMIT_EXCEEDED, XML_DTD_FORBIDDEN, XML_MALFORMED, ZIP_ENCRYPTED, UNSUPPORTED_FORMAT, NOT_XLSX, ...
  else throw err;                            // the signal's reason
}
```

### 5.3 CSV (`javascript-excel/csv`)

```ts
export function parseCsv(text: string, options?: CsvParseOptions): CsvParseResult;
export function readCsv(input: string | BinaryInput, options?: CsvReadOptions): Promise<CsvParseResult>;
export function toCsv(source: Sheet | CellInput[][], options?: CsvWriteOptions): string;
export function toCsvBlob(source: Sheet | CellInput[][], options?: CsvWriteOptions): BlobType; // type: CSV_MIME

export const CSV_MIME = 'text/csv;charset=utf-8';

export interface CsvParseOptions {
  /** A single character, or 'auto' (default): picks from , ; TAB | (or delimiterCandidates) by field-count consistency over the first records. */
  delimiter?: string | 'auto';
  /** The delimiters 'auto' chooses from, in order of preference, e.g. [';', ',', '\t']. Default: , ; TAB | (below). */
  delimiterCandidates?: readonly string[];
  quote?: string;                      // default '"'; a quote inside a quoted field is doubled (RFC 4180)
  /**
   * Default false: every field is a string. true: unquoted fields that are numbers, TRUE/FALSE
   * (or true/false) or ISO 8601 dates become numbers, booleans and Dates. No locale guessing.
   * Quoted fields always stay strings.
   */
  inferTypes?: boolean;
  dateZone?: 'local' | 'utc';          // ISO dates without an offset (inferTypes); default 'local' (§12 Q2)
  skipEmptyLines?: boolean;            // default false: a blank line gives an empty row []
  /** 'lenient' (default): malformed input gives warnings. 'strict': throws CsvError. */
  mode?: 'lenient' | 'strict';
  maxRows?: number;                    // default unlimited; stops reading with warning CSV_ROWS_TRUNCATED
  maxFieldBytes?: number;              // default 1,048,576 (1 MiB of UTF-8); a bigger field throws LimitError
  maxCellTextLength?: number;          // default 1,048,576 characters (UTF-16 code units, after unquoting); a longer field throws LimitError (2.3)
  maxColumns?: number;                 // default 1,048,576 fields in one record; one more throws LimitError while the record is read (2.4)
  maxWarnings?: number;                // default 1,000; the warning cap, as ReadLimits.maxWarnings (§7.3)
  keepRows?: boolean;                  // default true; false: parse and check every record, keep none (rows: []) (2.5)
}

export interface CsvReadOptions extends CsvParseOptions {
  encoding?: string | 'auto';          // used without a BOM; any TextDecoder label, or 'auto': UTF-8, then Windows-1252 (2.5); default 'utf-8'
  rejectBinary?: boolean;              // default false; true: control characters text files lack throw CSV_BINARY_INPUT (2.5)
  maxInputBytes?: number;              // default unlimited; more bytes throw LimitError, as ReadLimits.maxInputBytes (2.5)
  signal?: AbortSignalLike;            // a DOM or Node AbortSignal
}

export interface CsvParseResult {
  rows: CellValue[][];                 // string[][] unless inferTypes
  delimiter: string;                   // the one used (detected or given)
  newline: '\r\n' | '\n' | '\r';       // the first one seen; '\r\n' when the input has none
  bom: boolean;                        // input started with a BOM (removed from the data)
  encoding?: string;                   // readCsv with bytes: the encoding used, by its WHATWG name ('utf-8', 'utf-16le', 'windows-1252', …) (2.5)
  warnings: ExcelWarning[];            // CSV_UNTERMINATED_QUOTE, CSV_STRAY_QUOTE, CSV_FIELD_COUNT, CSV_INVALID_ENCODING, CSV_ROWS_TRUNCATED, WARNINGS_TRUNCATED
}

export interface CsvWriteOptions {
  delimiter?: string;                  // default ','
  newline?: '\r\n' | '\n';             // default '\r\n' (RFC 4180), also after the last record
  quote?: 'auto' | 'all';              // 'auto' (default): quote fields containing delimiter, quote, CR or LF
  /** Prepend a UTF-8 BOM so Excel detects UTF-8. toCsvBlob default true, toCsv default false. */
  bom?: boolean;
  /** Formula-injection guard, default true. See below. */
  escapeFormulas?: boolean;
  /** Dates: 'iso' (default; YYYY-MM-DD, or YYYY-MM-DDTHH:mm:ss, plus .sss when there are milliseconds) or a function. */
  dates?: 'iso' | ((d: Date) => string);
  dateZone?: 'local' | 'utc';
  /** Formula cells: write the cached value (default) or the formula text ('formula', which still passes the guard). */
  formulas?: 'value' | 'formula';
}
```

**Shared types.** `BinaryInput`, `BlobType`, `BlobLike`, `AbortSignalLike` and `ExcelWarning` are one set of declarations (`src/binary.ts`, `src/signal.ts`, `src/warnings.ts`), exported from the core entry and from `/csv`, and later from `/read`. `BinaryInput` is `Uint8Array | ArrayBuffer | BlobType`. The package compiles without DOM types, so `BlobType` resolves to the platform `Blob` when the consumer's TypeScript setup declares one (lib `dom` or `@types/node`) and to a structural `BlobLike` (`size`, `type`, `arrayBuffer()`) otherwise. `AbortSignalLike` is the structural `{ aborted, reason }` part of `AbortSignal`.

- **Parsing:** one pass, hand-written scanner, no recursion, linear time. RFC 4180 fields and quoting; CRLF, LF and CR are all record separators, and quoted fields may contain any of them. A trailing newline does not add a record. A blank line is an empty row (`[]`), which is never a `CSV_FIELD_COUNT` mismatch.
- **Malformed input** (lenient): an unclosed quote runs to the end of the input (`CSV_UNTERMINATED_QUOTE`); a quote inside an unquoted field is kept, and text after a closing quote is appended to the field, as Python's `csv` module does (`CSV_STRAY_QUOTE`); a record whose field count differs from the first record's is kept (`CSV_FIELD_COUNT`). Warnings carry `ref`, the A1 cell of the record and field, and a message with the line number. After `maxWarnings` (default 1,000) warnings, informational ones are dropped and counted in one `WARNINGS_TRUNCATED` at the end, while data-loss ones (`CSV_UNTERMINATED_QUOTE`, `CSV_ROWS_TRUNCATED`) are still kept (§7.3). `CSV_INVALID_ENCODING` comes first and is never capped. `maxWarnings` must be a positive number, as for `read`; anything else is a `TypeError`. `mode: 'strict'` throws `CsvError` `CSV_MALFORMED` instead, with `details: { warning, ref, line }`. `CSV_ROWS_TRUNCATED` is not malformed input and is reported in both modes.
- **Delimiter detection:** over the first 20 records (at most 64 KiB), quote-aware. The candidate whose most common field count (above 1) covers the most records wins; ties go to the earlier of `, ; TAB |`. A single-column file gives `,`.
- **`delimiterCandidates`** (from 2.1.0) replaces `, ; TAB |` with the caller's ordered list, and only those characters are considered. A candidate scores the number of sampled records that have as many fields as the first record, or 0 when it does not split the first record; the highest score wins, and an equal score (including no evidence at all, as in a single-column or empty file) goes to the earlier candidate. So with `[';', ',', '\t']`, `Betrag\n1,5\n2,5` stays one column with `;`, while `a,b,c\n1,2,3` still gives `,`. The first record decides: when a title line stands above the header (`Report\na;b\n1;2`), the title is taken as the header and the later records cannot outvote it, so no candidate has evidence and the first one wins; the built-in detection, which looks at the most common field count, handles such files. Each entry is one character (one UTF-16 code unit, as for `delimiter`) other than CR, LF and the quote, with no duplicates; a list that breaks this, or an empty list, throws `TypeError`. With a character as `delimiter` the list is ignored, but still validated. Without the option, detection is as above.
- **Type inference** (`inferTypes`): numbers in plain decimal or exponent form (`-1.5`, `.5`, `1e3`), but not `007`, `1.`, `0x10`, `Infinity` or integers beyond 2^53, which stay text; `TRUE`/`FALSE`/`true`/`false`; ISO 8601 `YYYY-MM-DD` and `YYYY-MM-DDTHH:mm[:ss[.sss]]` (`T` or space) with optional `Z`, `±HH:mm` or `±HHmm`, validated (no 2023-02-29). Quoted and empty fields stay strings.
- **Decoding** (`readCsv`): a UTF-8, UTF-16LE or UTF-16BE BOM wins. Otherwise `encoding` applies (any label `TextDecoder` accepts; an unknown label is a `TypeError`), default `'utf-8'`. Invalid bytes become U+FFFD with warning `CSV_INVALID_ENCODING` (strict mode: `CSV_MALFORMED`). For bytes, the result's `encoding` names the encoding used by its WHATWG name: the BOM's, or the label's (`'latin1'` and `'iso-8859-1'` give `'windows-1252'`) (2.5).
- **`encoding: 'auto'`** (2.5): a BOM still wins. Without one, the bytes are decoded as UTF-8 if they are valid UTF-8, else as Windows-1252 if none of the five bytes Windows-1252 leaves undefined (0x81, 0x8D, 0x8F, 0x90, 0x9D) occurs. Nothing is replaced: bytes that are neither, or bytes not valid after their BOM, throw `FormatError` `CSV_INVALID_ENCODING` in both modes, with `details: { encodings, byteOffset? }` (`encodings` lists what was tried; `byteOffset` is the first byte undefined in Windows-1252). UTF-16 without a BOM is not guessed: it is valid UTF-8 full of NULs, which `rejectBinary` refuses. Plain ASCII is reported as `'utf-8'`. Only the exact string `'auto'` selects this; before 2.5 it was an unknown label (`TypeError`). Cost: valid UTF-8 is one decode; Windows-1252 input takes three linear passes over the bytes (the UTF-8 decode that fails, the scan for undefined bytes, the Windows-1252 decode), plus the `rejectBinary` scan of the text when that is on.
- **`rejectBinary`** (2.5, default false): after decoding, and before any record is parsed, the text is scanned once, in chunks that yield and check `signal`, and the first control character that text files do not contain throws `FormatError` `CSV_BINARY_INPUT`, with `details: { offset, byteOffset?, codePoint, encoding? }`: `offset` is the character (UTF-16 code unit) index in the decoded text after the BOM, `byteOffset` the index in the input where that is exact (UTF-8, UTF-16 and Windows-1252 decoded without replacements; BOM included), `encoding` as in the result. The message and details never contain file text. Refused: U+0000–U+0008 (NUL to BS), U+000E–U+001A, U+001C–U+001F and DEL (U+007F). Allowed: TAB, LF, CR, and also VT (FileMaker writes it for a line break inside a field), FF (page breaks in text exports) and ESC (terminal colour codes), which `file(1)` also counts as text. U+0080–U+009F (C1) are allowed in UTF-8 and UTF-16, where they occur in real text (NEL, and Windows-1252 text that was once decoded as Latin-1), and refused in text decoded as Windows-1252, where they can only come from its five undefined bytes. A string input is checked too (no `byteOffset`). `null` is the default (off), as `undefined`. It answers only "does this decode to text?": it does not judge what the text is, so HTML, script, a CSV that is also valid in another format (a polyglot) or formula-like fields pass it (the formula guard applies when writing CSV, §5.3). Off by default, so files 2.4 read are still read; it is the check for "is this upload text?", together with `encoding: 'auto'` (a PNG, PDF or zip renamed `.csv` is refused at its first control byte).
- **`maxInputBytes`** (2.5, default unlimited): binary input larger than this throws `LimitError` `LIMIT_EXCEEDED`, `details: { limit: 'maxInputBytes', value, max }`, the same error as `ReadLimits.maxInputBytes` for xlsx. A `Blob` is checked by its `size` before it is read; the count includes a BOM. It does not apply to string input: a string is already in memory and is not measured. As `limits.maxInputBytes` for `read`: `undefined` is the default, and anything else must be a positive number (`null`, 0, a negative number or `NaN` is a `TypeError`). `importDataset` passes `limits.maxInputBytes` to CSV input only when given, so CSV stays unlimited by default there too; when given, a `Blob` is checked by its `size` before it is read, whatever its format.
- **`keepRows: false`** (2.5; `null` is the default, `true`): every record is parsed and checked as usual (limits, `mode`, `maxRows`, warnings with the same `ref`s), but no record is kept and `rows` is `[]`. Memory is the input, its decoded text and one record, instead of all rows. To check an upload without importing it: `readCsv(file, { encoding: 'auto', rejectBinary: true, maxInputBytes, maxColumns, maxCellTextLength, keepRows: false, signal })`. With `importDataset`, pass `format: 'csv'` as well: with format detection, a zip (an `.xlsx` renamed `.csv` included) is read as a workbook and never reaches `rejectBinary`.
- **Field limits** (`maxFieldBytes`, `maxCellTextLength`): a field is refused when its UTF-8 length passes `maxFieldBytes` or its length in UTF-16 code units passes `maxCellTextLength`, checked in that order, with `LimitError` `LIMIT_EXCEEDED` and the field's actual size in `details.value`. A quoted field is not built past min(`maxFieldBytes`, `maxCellTextLength`) characters (2.7.2): once it is longer, its refusal is certain, so the rest of it is only counted to its end, with the same quote, line and malformed-input rules, and the error is the one the whole field would give. Before 2.7.2 a quoted field was built whole before the check, and a field of escaped quotes (`""`) took about 18 bytes of memory per input byte: one 60 MiB field peaked at 1.25 GB before it was refused. Raising the two limits raises this bound with them. The memory of a field within the limits is not changed: an accepted field of 1 Mi escaped quotes peaks at about 130 MB. The scan of one field is not interrupted: `readCsv` checks `signal` between records, and a long refused field is scanned to its end at a few milliseconds per MiB (about 7 to 13 ms per MiB measured, depending on the machine).
- **Async:** `readCsv` parses (and with `rejectBinary` scans) in chunks of about 1M characters, yields to the event loop between them and checks `signal`; an abort rejects with `signal.reason`, as `fetch` does. `parseCsv` is synchronous.
- **Options** that are not valid (a delimiter that is not one character, or is CR, LF or the quote; a bad `delimiterCandidates` list; an unknown enum value) throw `TypeError`.
- **Serialising values:** numbers as `String(n)` (shortest round-trip, never locale-formatted; `NaN`/`±Infinity` throw `INVALID_NUMBER`), booleans as `TRUE`/`FALSE`, errors as their code, rich text as plain text, empty cells as empty fields, invalid `Date`s throw `INVALID_DATE`. A `Sheet` is serialised from `A1` to its last used cell as a rectangle (a cell is used when it has a value or a formula; style alone does not count); merges, styles and hyperlinks are dropped. A `CellInput[][]` is written as given, so ragged rows stay ragged.
- **Formula-injection guard (on by default).** A **string** field that starts with `=`, `+`, `-`, `@`, TAB (`\t`) or CR (`\r`) is written with a leading `'`, so a spreadsheet app opening the CSV treats it as text. This covers plain strings, rich text, error values (`{ error }`, also as a cell's value or a formula's cached value; the error codes all start with `#` and are written unchanged), string cached values of formula cells, and formula text with `formulas: 'formula'`. Numbers, booleans and dates from the model are not strings and are never prefixed, so `-5` stays `-5`; the output of a custom `dates` function is not prefixed either. `escapeFormulas: false` turns the guard off. The guard is one-way: reading the file back gives the prefixed text. It applies to `toCsv` and `toCsvBlob` only; the xlsx writer does not need it, because xlsx cells have explicit types (§3.4).

### 5.4 DOM (`javascript-excel/dom`)

```ts
export function fromTable(table: TableElement, options?: FromTableOptions): Sheet;
export function download(data: Uint8Array | BlobType | string, filename: string, options?: DownloadOptions): void;
export const DOWNLOAD_REVOKE_DELAY_MS: number; // 40 000

/** HTMLTableElement / HTMLTableCellElement when the consumer has DOM types, else `object`. */
export type TableElement = typeof globalThis extends { HTMLTableElement: { prototype: infer T } } ? T : object;
export type TableCellElement = typeof globalThis extends { HTMLTableCellElement: { prototype: infer T } } ? T : object;

export interface FromTableOptions {
  name?: string;                       // sheet name, default 'Sheet1'; an invalid name throws (§12 Q19)
  /** Which rows are header rows: 'thead' (default) or a fixed row count, or false. Header rows get headerStyle. */
  header?: 'thead' | number | false;
  headerStyle?: Style;                 // default { font: { bold: true } }
  includeFooter?: boolean;             // <tfoot>, default true
  /** Skip rows and cells with the `hidden` attribute or inline display:none. With styles: 'computed', also the computed style. Default true. */
  skipHidden?: boolean;
  /** Rows/cells matching this selector are skipped. Default '[data-export-ignore]'. */
  ignore?: string;
  /** 'none' (default) or 'computed': map getComputedStyle to Style (see below). */
  styles?: 'none' | 'computed';
  /** Infer numbers/booleans from text (default false: text stays text unless a data-type hint says otherwise). */
  inferTypes?: boolean;
  /** The first <a href> in a cell becomes Cell.hyperlink (default true). */
  links?: boolean;
  /** Link schemes kept (default ['http', 'https', 'mailto']); others are dropped with HYPERLINK_DROPPED. */
  hyperlinkSchemes?: string[];
  freezeHeader?: boolean;
  autoFilter?: boolean;
  autoWidth?: boolean | AutoWidthOptions;
  /** Per-cell hook: return a CellInput to override, or undefined to keep the default mapping. */
  cell?: (el: TableCellElement, ctx: { row: number; col: number; header: boolean }) => CellInput | undefined;
  /** Data problems that do not stop the conversion: COERCION_FAILED, HYPERLINK_DROPPED (§7.3). */
  onWarning?: (w: ExcelWarning) => void;
}

export interface DownloadOptions {
  /** Default: a Blob keeps its type; otherwise from the extension (.xlsx, .csv), else text/plain;charset=utf-8 for strings and application/octet-stream for bytes. */
  mimeType?: string;
}
```

- **No globals at import.** The module is safe to import during SSR. `fromTable` reads styles through the table's own window (`ownerDocument.defaultView`), so tables in iframes work. Calling either function without a DOM throws `ENVIRONMENT_UNSUPPORTED`. A non-`<table>` element throws `TypeError`.
- **Structure.** Rows come from `<thead>`, then each `<tbody>` (and bare `<tr>`), then `<tfoot>`, whatever their order in the markup. `colspan`/`rowspan` are laid out on an occupancy grid and become `merges` (issue #28). `rowspan="0"` spans to the end of its row group. Spans are clamped to HTML's limits (1000 / 65534) and to the table. Nested tables are read as text of their cell, not as rows. Skipped cells (hidden, ignored) are left out, so the cells after them move left.
- **Hints on `<td>`/`<th>`:**
  - `data-value="..."` gives the raw value instead of the text.
  - `data-type="string|number|boolean|date"` coerces it. `number` takes plain decimals and `1,234.5`-style grouping. `boolean` takes true/false, yes/no and 1/0. `date` takes ISO 8601: date-only and zone-less values are local wall-clock time, and `Z` or `±hh:mm` are honoured. A value that doesn't fit stays text with warning `COERCION_FAILED`.
  - `data-numfmt="0.00"` sets the number format; all digits means a built-in id (`data-numfmt="14"`).
  - `data-export-ignore` on a row or cell skips it.
- **Text:** child text, ignoring `<script>`, `<style>`, `<template>` and `<noscript>`. Whitespace, including `&nbsp;`, is collapsed per line. `<br>` becomes a newline and turns on `wrapText`.
- **Links:** the first `<a href>` becomes the cell's hyperlink, resolved to an absolute URL (`a.href`). In-page `#anchors` are ignored. Schemes outside `hyperlinkSchemes` are dropped with `HYPERLINK_DROPPED`, so the sheet always passes the writer's allowlist (§3.6).
- **Header rows** get `headerStyle`. Computed styles are merged over it, field by field. `freezeHeader` freezes the header rows, and `autoFilter` covers the last header row through the last row; both need at least one header row. `autoWidth` sets numeric widths from `cellText` (§4.3 bounds).
- **`styles: 'computed'`** maps:
  - `font-weight` ≥ 600 (or `bold`/`bolder`) to bold;
  - `font-style` italic/oblique;
  - `text-decoration` underline and line-through;
  - `color`, except black, which is Excel's automatic colour;
  - the first non-transparent `background-color` of the cell, its row, its section or the table (what the reader sees), as a solid fill;
  - explicit `text-align` left/right/center/justify (including the vendor `center` that `<th>` computes to);
  - `vertical-align` top/bottom;
  - `white-space` `pre-wrap`/`pre-line`/`break-spaces` to `wrapText`.

  These are not mapped: `text-align: start/end`, the computed default (Excel's general alignment follows the sheet direction); `vertical-align: middle`, the HTML table default; and borders, fonts and sizes, in 2.0. Colours are parsed from hex, the basic named colours, `rgb()`/`rgba()` (comma or space syntax), `hsl()`, `hwb()` and the CSS Color 4 forms browsers report for modern CSS (Tailwind v4, for example): `lab()`, `lch()`, `oklab()`, `oklch()` and `color()` in `srgb`, `srgb-linear`, `display-p3`, `a98-rgb`, `prophoto-rgb`, `rec2020`, `xyz`, `xyz-d50` and `xyz-d65`. They are converted to sRGB (CIE Lab/LCH from D50 with Bradford adaptation); colours outside sRGB are clipped per channel, and `none` components count as 0. As with `rgba()`, a colour with alpha 0 is transparent and any other alpha is dropped (Excel fills are opaque).
- **RTL:** `dir="rtl"` on the table or an ancestor, or computed `direction: rtl` with `styles: 'computed'`, sets `view.rightToLeft`.
- **`download`** creates an object URL, clicks a temporary hidden `<a download rel="noopener">` and removes it. It revokes the URL after `DOWNLOAD_REVOKE_DELAY_MS` (40 s, the delay FileSaver.js uses, because Safari needs the URL after the click; not measured here), and also when the click throws. A string `data` is encoded as UTF-8. A Blob is passed through, re-typed only when `mimeType` differs.

### 5.5 Worker (`javascript-excel/worker`)

```ts
// excel.worker.ts (two lines the app writes)
import { exposeWorker } from 'javascript-excel/worker';
exposeWorker();                                   // serves on `self`; pass an endpoint to serve elsewhere

// main thread
export function createWorkerClient(worker: WorkerLike): WorkerClient;   // a DOM `Worker` fits WorkerLike

export interface WorkerClient {
  write(wb: Workbook, options?: WriteOptions & TransferOption): Promise<Uint8Array>;
  read(input: BinaryInput, options?: ReadOptions & TransferOption): Promise<ReadResult>;
  toCsv(source: Sheet | CellInput[][], options?: CsvWriteOptions): Promise<string>;
  parseCsv(input: string | BinaryInput, options?: CsvParseOptions & Pick<CsvReadOptions, 'encoding' | 'signal' | 'rejectBinary' | 'maxInputBytes' | 'maxTotalTextLength'> & TransferOption): Promise<CsvParseResult>;
  importDataset(input: string | BinaryInput, options?: ImportDatasetOptions & TransferOption): Promise<ImportDatasetResult>;  // §5.6
  terminate(): void;
}
export interface TransferOption { transfer?: boolean }
export interface MessageEndpoint {               // a Worker, the worker's self, or a MessagePort
  postMessage(message: unknown, transfer?: unknown[]): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}
export interface WorkerLike extends MessageEndpoint { terminate(): void }
```

- The app owns the worker file and creates it with `new Worker(new URL('./excel.worker.ts', import.meta.url), { type: 'module' })`. This is the pattern Vite, webpack 5 and Next.js all bundle correctly, and avoids shipping a prebuilt worker URL (§12 Q15).
- `onProgress`, `onWarning` and `signal` work across the boundary. Aborting rejects the call at once with `signal.reason` (as `fetch` does) and sends a cancel message; the worker stops at its next check, and its queue moves on. `terminate()` rejects the calls in flight with an `AbortError`.
- Errors keep their class and `code`: an `ExcelError` thrown in the worker is rebuilt on the main thread, so `isExcelError(err)` and `err.code` work. `TypeError` and `RangeError` stay what they are.
- **Transfer:** results (`Uint8Array`) are transferred back, not copied. Inputs are copied by default. With `transfer: true`, an input `ArrayBuffer` or `Uint8Array` is transferred and becomes detached in the caller. `Blob`s are always cheap to send.
- **Copies are budgeted** (since 2.7): structured clone copies a string once per reference and writes every row object's keys again. The repeats a result holds by reference were charged when the worker-side call took them (`maxTotalTextLength`, §5.2), so such a call is refused before anything is posted. `importDataset` also charges the keys of its row objects, the part of each key longer than 256 characters times (rows − 1), against the same budget before the result is posted; past it the call rejects with `LimitError` and no copy is made. `read` and `parseCsv` add no charge of their own: a `read` result carries a shared formula's text once per cell, and the worker-side read charged that text when each cell took it (since 2.7.1), so a short file can no longer make a message larger than the budget allows.
- The model crosses the boundary through structured clone, which is why it is plain data (§3.1). Functions cannot cross: an option holding a function (other than `onProgress`/`onWarning`), for example `toCsv`'s `dates` formatter, is rejected with a `TypeError` before anything is sent. `fromDataset` and `fromTable` run on the main thread and the resulting `Sheet` is sent to the worker.
- **Sending cost** (JSE-15). `postMessage` serializes the model on the calling thread, and the worker deserializes it on its own thread. For 600k cells in Chromium 150 (Apple-silicon laptop, `bench/browser/worker-send.bench.test.ts`), the calling thread is busy for 6 ms with numbers only, 13 ms with unique strings, 64–78 ms with `{ value, style }` cells sharing style objects, and 193–254 ms with a new style literal per cell. Node worker threads measure the same (`bench/worker.mjs`). A compact transfer encoding was tried: typed arrays transferred, plus a string list and a deduplicated style table. It cut the end-to-end time for styled sheets (1,340 → 749 ms), but it **raised** the calling thread's cost where it matters most: 193 → 320 ms for a new style per cell, and 54 → 105 ms for a mix of numbers, strings and styled cells. Encoding in JavaScript is slower than the browser's native serializer. It only won with shared style objects (64 → 20 ms). Since the point of the worker is a free main thread, it was not shipped. The code and measurements are on the `jse-15-compact-experiment` branch. To keep the send cheap, share style objects between cells (`const bold = { font: { bold: true } }`) rather than writing a new literal per cell.
- Several calls may be in flight on one client; they run one after another in the worker. The library's messages carry a tag, so the app can use the same worker for its own messages.
- Several clients may share one worker (since 2.7.3): request ids come from one counter per copy of the library in a JavaScript realm, shared by every client of that copy, so a client only ever settles a call with its own reply and an abort cancels only its own job. Before, every client numbered its requests from 1, so a second client created on the same worker could resolve with the first client's result, or reject with an `AbortError` when the first client aborted. The counter starts at a random offset (from `crypto.getRandomValues`, else `Math.random`), so clients in different realms posting to one worker (frames that pass one port between them, for example), or of two bundled copies of the library in one realm, are unlikely to collide, but not impossible; give each its own worker if that matters. Each client adds two listeners to the worker until `terminate()`, so create one client per worker and reuse it rather than one per call. `terminate()` stops the worker itself, for every client that shares it. The messages are unchanged: clients and workers of any 2.x version work together.
- Code that imports only `createWorkerClient` does not ship the engine: the smoke test bundles it alone and finds no writer, reader, CSV or import code (6.2 KiB unminified).
- Node `worker_threads` is not supported by `/worker` in 2.0 out of the box (its `Worker` is an `EventEmitter`, not an `EventTarget`). A three-line adapter works, and the tests use one. Node users usually call `read`/`toUint8Array` directly.

### 5.6 Import (`javascript-excel/import`)

Turns a user's `.xlsx` or `.csv` file into a dataset, `{ columns, data }`, the shape `fromDataset` writes. This is the framework-free part of react-data-import (its docs/api.md, decided 2026-11-16), so a Vue or vanilla app gets the same import. Everything here is built on `read`, `readCsv` and `toDataset`.

```ts
export function importDataset(input: string | BinaryInput, options?: ImportDatasetOptions): Promise<ImportDatasetResult>;

// building blocks, usable on their own
export function detectHeader(sheet: Sheet<CellInput>, options?: DetectHeaderOptions): HeaderDetection;
export function inferColumnTypes(dataset: DatasetLike, options?: TypeOptions): InferredColumn[];
export function coerceColumns(dataset: DatasetLike, types: Record<string, ColumnType | InferredColumn>, options?: TypeOptions): CoerceResult;
export function parseNumber(text: string, options?: { decimal?: '.' | ','; group?: NumberGroup }): number | undefined;
export function parseDate(text: string, options?: { order?: 'YMD' | 'DMY' | 'MDY'; zone?: 'local' | 'utc'; twoDigitYearPivot?: number }): Date | undefined;
export function mapColumns(columns: ReadonlyArray<{ key: string; title: string }>, schema: ImportSchema, mapping?: ColumnMapping): MappingResult;
export function applyMapping(dataset: DatasetLike, mapping: ColumnMapping, schema: ImportSchema): MappedDataset;

export interface ImportDatasetOptions {
  format?: 'auto' | 'xlsx' | 'csv';            // default 'auto' (below)
  fileName?: string;                           // for bytes without a name: CSV detection and meta.fileName
  mimeType?: string;
  sheet?: number | string | 'first-visible';   // default 'first-visible'
  header?: 'auto' | number | { row?: number; rows: number; join?: string } | false;  // default 'auto'
  range?: string;                              // e.g. 'B3:H200'; default: the used range
  types?: 'infer' | 'none' | Record<string, ColumnType>;  // by key or title; default 'infer'
  locale?: ImportLocale;
  delimiter?: string | 'auto';                 // CSV; default 'auto'
  delimiterCandidates?: readonly string[];     // CSV: what 'auto' chooses from, in order (§5.3)
  encoding?: string | 'auto';                  // CSV without a BOM; default 'utf-8'; 'auto' as readCsv (§5.3, 2.5)
  rejectBinary?: boolean;                      // CSV: refuse binary input, CSV_BINARY_INPUT (§5.3, 2.5); default false
  skipTotals?: 'auto' | boolean;               // default 'auto' (toDataset)
  errorCells?: 'null' | 'keep';                // default 'null'
  dates?: 'date' | 'serial';                   // xlsx; default 'date'
  dateZone?: 'local' | 'utc';                  // default 'local'
  schema?: ImportSchema;
  mapping?: ColumnMapping;                     // overrides the automatic mapping, field by field
  maxRows?: number;                            // data rows; more is LIMIT_EXCEEDED
  preview?: number;                            // read only the first N data rows; no mapping
  maxIssues?: number;                          // issues kept; default 100,000, Infinity: no cap; the rest counted in meta.droppedIssues (2.3)
  limits?: Partial<ReadLimits>;                // xlsx limits; maxInputBytes (only when given, 2.5) limits CSV bytes, maxWarnings caps CSV warnings (§7.3), maxCellTextLength limits CSV fields, maxColumns CSV records; maxCells also bounds the dataset's empty fields (2.4); maxTotalTextLength (2.7) bounds repeated text for both formats, joined multi-row titles and deduplicated keys included (§5.2)
  signal?: AbortSignalLike;
  onProgress?: (p: ImportProgress) => void;
  onWarning?: (w: ExcelWarning) => void;
}

export interface ImportDatasetResult {
  columns: ImportedColumn[];                   // with a schema: one per schema field, in schema order (unmapped: letter '', type 'empty')
  data: Array<Record<string, unknown>>;        // null-prototype objects
  rowNumbers: number[];                        // spreadsheet row (1-based) of each data entry
  issues: ImportIssue[];
  warnings: ExcelWarning[];                    // from the reader or CSV parser
  meta: ImportMeta;
}

export type ColumnType = 'string' | 'number' | 'boolean' | 'date' | 'datetime' | 'day' | 'mixed' | 'empty';  // 'day': forced only, never inferred
export interface ImportedColumn { key: string; title: string; letter: string; type: ColumnType; field?: string }

export interface ImportMeta {
  format: 'xlsx' | 'xlsm' | 'xltx' | 'xltm' | 'csv';
  fileName?: string;
  sheet?: { name: string; index: number };
  sheets?: SheetInfo[];                        // every worksheet, for a sheet picker (xlsx)
  header: { rows: number[]; detected: boolean; confidence?: 'high' | 'low' };  // zero-based sheet rows
  range: string;                               // what became the dataset, e.g. 'A3:H120'
  delimiter?: string;                          // CSV
  encoding?: string;                           // CSV: from the BOM, else the encoding option; with 'auto', the one chosen (2.5)
  bom?: boolean;                               // CSV
  totalsRowSkipped: boolean;
  truncated: boolean;                          // preview: more rows exist
  mapping?: ColumnMapping;                     // the mapping applied
  unmappedColumns?: string[];                  // file column keys no field took
  droppedIssues?: DroppedIssues;               // only when maxIssues dropped issues (2.3)
}
export interface DroppedIssues { total: number; byCode: Partial<Record<ImportIssueCode, number>>; errorRows?: number[] }  // errorRows: 2.7

export interface ImportIssue {
  row: number;                                 // spreadsheet row (1-based); 0 for column- or file-level issues
  field?: string;                              // the key in data rows: field name, or column key without a schema
  column?: string;                             // source column key, for cell- and column-level issues
  ref?: string;                                // 'C17'
  code: ImportIssueCode;
  message: string;
  severity: 'error' | 'warning';
}
export type ImportIssueCode = 'TYPE' | 'REQUIRED' | 'MAPPING_MISSING' | 'ERROR_CELL' | 'EMPTY' | 'DATE_ORDER_AMBIGUOUS';

export interface ImportLocale {
  decimal?: '.' | ',';                         // default '.'
  group?: NumberGroup;                         // default '': no group separators
  dateOrder?: 'auto' | 'YMD' | 'DMY' | 'MDY';  // numeric dates such as 15/01/2024; default 'auto'
  twoDigitYearPivot?: number;                  // 0–100: accept 31.10.26 (DMY/MDY); yy < pivot is 20yy, else 19yy. Default: off. 30 is Excel's rule
}
export type NumberGroup = ',' | '.' | ' ' | "'" | '';

export interface ImportSchema {
  fields: Record<string, FieldSpec>;
  unmapped?: 'drop' | 'keep';                  // default 'drop'
}
export interface FieldSpec { aliases?: string[]; required?: boolean; type?: ColumnType }
export type ColumnMapping = Record<string, string | null>;   // field -> column key, or null

export interface ImportProgress { phase: 'unzip' | 'parse' | 'dataset'; ratio: number }

export interface DatasetLike {
  columns: ReadonlyArray<{ key: string; title: string; letter?: string }>;
  data: ReadonlyArray<Record<string, unknown>>;
  rowNumbers?: readonly number[];              // for issue rows; default: index + 2
}
export interface TypeOptions { locale?: ImportLocale; dateZone?: 'local' | 'utc' }
export interface InferredColumn { key: string; type: ColumnType; dateOrder?: 'YMD' | 'DMY' | 'MDY' }
export interface CoerceResult { data: Array<Record<string, unknown>>; issues: ImportIssue[] }
export interface DetectHeaderOptions { range?: string; maxScan?: number; locale?: ImportLocale }
export interface HeaderDetection { rows: number[]; confidence: 'high' | 'low' }
export interface MappingResult { mapping: ColumnMapping; missing: string[]; unmapped: string[] }
export interface MappedDataset { columns: ImportedColumn[]; data: Array<Record<string, unknown>>; rowNumbers: number[]; issues: ImportIssue[] }
```

**The pipeline.** `importDataset` runs these steps, each one a function above or an existing API:

1. **Format.** A string is CSV text. Bytes are checked with `detectFormat`. A zip goes to `read`, and `read` rejects what it can't read (`NOT_XLSX`, `UNSUPPORTED_FORMAT` for `.xls`/encrypted (`'cfb'`), `.xlsb`, `.ods`). Bytes with no signature are CSV only when the file name (`.csv`, `.tsv`, `.txt`), the MIME type (`text/csv`, `text/plain`, `text/tab-separated-values`) or `format: 'csv'` says so. Otherwise they are rejected with `UNSUPPORTED_FORMAT`, `details.format: 'unknown'`. A `File`'s own `name` and `type` are used when `fileName` and `mimeType` are not given.
2. **Read.**
   - xlsx: `readSheetNames` lists the sheets, then `read` parses only the chosen one. It uses `styles: false` and `richText: 'plain'`, and keeps formulas only so that `skipTotals: 'auto'` can see the totals row and a formula cell without a cached value still counts as filled. Since 2.4 the cells that share a formula carry the master's text unshifted: whether a cell has a formula, and whether it is `SUBTOTAL(…)`, is the same for the master's text as for each shifted copy, so the result is the same as 2.3.0's for every file (also for masters longer than 8,192 characters, which `read` does not expand: `importDataset` builds no copy, so it keeps them), while the cost no longer grows with the formula's length times the number of cells (1,000 × 100 cells sharing a 999-character formula: 5.4 s and 1.9 GB in 2.3.0, 0.35 s and 140 MB in 2.4).
   - CSV: `readCsv` with `inferTypes: false`, so step 5 applies the same rules to both formats.
   - With `maxRows` or `preview`, the reader stops early: `ReadOptions.maxRows` (§5.2) for xlsx, `maxRows` for `readCsv`.
3. **Sheet.** `'first-visible'` takes the first sheet whose state is `visible`. Hidden sheets are only read when named or indexed. A name or index that doesn't exist throws `SHEET_NOT_FOUND`.
4. **Header.** `'auto'` runs `detectHeader`. A number is the header row. `{ row, rows, join }` is a multi-row header, flattened by `toDataset`'s `headerRows` (§4.3), with `row` defaulting to the detected row. `false` means no header (keys are column letters). Then `toDataset` builds the rows.
5. **Types** ([below](#type-rules)): `inferColumnTypes` + `coerceColumns`. Explicit `types` and schema field `type`s force a conversion.
6. **Mapping**, with a schema: `mapColumns`, then `applyMapping`. It is skipped in preview.

**Behaviour.**

- **Empty input** resolves with no columns and one `EMPTY` issue (severity `warning`), not an error.
- **Error cells** (`#N/A`, `#REF!`, …) become `null` with an `ERROR_CELL` warning per cell (`errorCells: 'null'`), or stay `{ error }` (`'keep'`). Formulas are never evaluated: a formula cell gives its cached value.
- **`maxRows`** counts data rows. A bigger sheet or file is rejected with `LIMIT_EXCEEDED` (`details.limit: 'maxRows'`), found while reading, so the rest of the file isn't parsed. The reader stops after the header area (the 25 rows `detectHeader` scans with `header: 'auto'`, or the given header rows) plus `maxRows` rows. A sheet that runs past that point is rejected even if some of its rows turn out empty.
- **Dataset size** (since 2.4). Every data row has a key for every column, `null` where the row has no cell. Those empty fields (a column where the row has no cell, or a cell with neither value nor formula, such as one that only carries a hyperlink or a style) are counted against `limits.maxCells` (default 10,000,000), for xlsx and CSV, row by row before any row is built; past it the import is rejected with `LIMIT_EXCEEDED`, `details: { limit: 'maxCells', value, max, rows, columns }` (`value` the empty fields counted, `rows` the data rows counted so far, `columns` the width read). Cells the rows do have are not counted here (for xlsx the reader already counted them), so dense data is never refused by it, and the dataset holds at most the sheet's cells plus `maxCells` fields. Before 2.4 a title in each of 16,384 columns over 10,000 three-cell rows built 164 million fields and exhausted a 4 GB heap; it is now refused after 611 rows are counted (about 0.6 s, 130 MB). `range` or `limits.maxColumns` (applied while reading, xlsx and CSV) bounds the width itself. CSV wider than 16,384 columns was and is rejected by the dataset step (`ValidationError`, column index out of range). Differences from 2.3 to know about:
  - The count is checked while the dataset is built, so for an input that passes it, it can win over errors 2.3 raised later for the same input (a `types` key that names no column, `maxRows`).
  - CSV, where the reader limits do not apply, is counted too: more than 500,000 rows of 10 fields under a 30-column header pad more than 10 M empty fields (20 per row) and are refused under the defaults; raise `maxCells` for such files.
  - A CSV import now validates `limits.maxCells`: a value that is not a positive number throws `TypeError`, where 2.3 ignored it.
  - Spreading `DEFAULT_READ_LIMITS` into a CSV import passes `maxColumns: 16384`, so a record wider than that is a `LimitError` (`maxColumns`) instead of 2.3's `ValidationError`.
  - With `ReadOptions.maxRows`, a shared-string cell is counted by `maxColumns` when it is stored; a cell whose shared-string index does not exist counts on both paths (with and without `maxRows`), since the file places a cell there.
  - The public `toDataset` is not bounded by this count: when calling it on an untrusted sheet, set `maxColumns` (and `maxCells`) on the `read`.
- **`preview: n`** reads the header area plus `n` data rows, returns at most `n` rows, sets `meta.truncated` when more exist, and doesn't map.
- **Progress** comes from the reader (`unzip`, `parse`), then `dataset` while rows are converted. CSV reports `dataset` only, because `readCsv` has no progress events.
- **Abort** works as everywhere: `signal` reaches `read`/`readCsv` and is checked between steps. An abort rejects with `signal.reason`.
- **Worker.** `WorkerClient.importDataset(input, options)` runs the same function in the worker (§5.5). The options hold no functions apart from `onProgress`/`onWarning`, so they all cross.

#### Header detection

`detectHeader(sheet, { range, maxScan = 25, locale })` returns `{ rows, confidence }`. `rows` holds zero-based sheet rows, one entry for a single header row and several for a multi-row one. It is deterministic and has no weights to tune:

- It scans the first `maxScan` rows of the range (default 25, a choice, not a measurement; react-data-import's fixtures (RDI-6) check it).
- Each cell counts as **text**, **other** (numbers, booleans, dates, errors) or empty. Text that parses as a number, `TRUE`/`FALSE` or a date under `locale` counts as other, so an all-text CSV row of numbers isn't taken for a header.
- The **table width** is the most common count of filled cells among the scanned rows that have more than one. A cell counts as filled when it has a value or is covered by a horizontal merge.
- **Title rows** are skipped: rows with at most one filled cell when the table is wider than one column, and rows whose one merge spans the table's full width.
- The **header row** is the first remaining row whose cells are all text and which fills at least the table width, provided some column has an "other" value in one of the next five non-empty rows. That gives `confidence: 'high'`. When no single row qualifies, two adjacent all-text rows that fill the width together, whose lower row passes the stacking test below, are a two-row header, with `confidence: 'high'`. This is a group row over its columns in CSV, such as `Name,Q1,` over `,Jan,Feb`. Otherwise (an all-text table), it's the first row that is all text and fills the width, with `confidence: 'low'`. If there is none, the first row of the range is used, also `'low'`.
- **Multi-row headers:** rows directly above the header row join it while they are all text and either start a merge that reaches down into the next row (a vertically merged "Name") or hold a horizontal merge narrower than the table (a group title such as "Q1"). That is the header react-data-export's header groups write.
- **Stacked header rows without merges** (CSV): the row directly below a single high-confidence header row joins it when it is all text and **every** text cell in it sits on a column whose next five non-empty values below are all "other". A data row can't look like that, because it would make each of those columns mixed. So `Region,Sales,Sales` over `,Q1,Q2` over numbers is a two-row header (flattened to `Sales / Q1`), and so is a units row (`Temp` over `°C`). If that row is all text but only some of its text cells sit on such columns (`Ada,n/a` under `Name,Amount`), it stays data, and the confidence drops to `'low'` so a UI asks the user.

#### Type rules

`inferColumnTypes(dataset, { locale, dateZone })` returns one `InferredColumn` per column, `{ key, type, dateOrder? }`. **All-or-nothing**: a column gets a type only if **every** non-empty value is of that type or is text that converts to it.

- **Typed values come first.** Numbers, booleans and `Date`s from the reader keep their type. Dates are `'datetime'` if any has a time part in `dateZone`, else `'date'`.
- **Text conversion,** tried in order on all text values:
  1. `parseNumber` with the locale
  2. `TRUE`/`FALSE` (any case)
  3. `parseDate`: ISO 8601 always, and numeric dates in the column's date order
- **Result:** if every value converts, the column takes that type. Otherwise it is `'string'` when all values are text, `'mixed'` when typed values of different kinds meet, and `'empty'` when it has no values. Text is trimmed for the test, and strings that stay strings are never trimmed.
- **Date order** with `dateOrder: 'auto'` is decided per column, from the data only:
  - A 4-digit first part means YMD.
  - A first part above 12 means DMY; a second part above 12 means MDY.
  - With no evidence, or evidence both ways, the column stays text with one `DATE_ORDER_AMBIGUOUS` issue (row 0, severity `warning`) naming the column. The browser's locale is never consulted.
  - With `twoDigitYearPivot` set, a column with a two-digit-year date is ambiguous too (`31.10.26` may be D.M.YY or YY.MM.DD), so it stays text with the same issue. Set `dateOrder` to read it.
- **Two-digit years** (`locale.twoDigitYearPivot`, JSE-57) are off by default. When set, a numeric date whose **last** part has exactly two digits is read under an explicit `'DMY'` or `'MDY'` order, for `'date'`, `'datetime'` and forced `'day'` alike: `31.10.26`, `10/31/26`, `1.3.26`, with or without ` HH:mm[:ss]`. The year `yy` becomes `20yy` when `yy < pivot` and `19yy` otherwise. The pivot is an integer from 0 to 100: 30 is Excel's rule (00–29 → 2000s, 30–99 → 1900s), 0 makes every two-digit year 19yy and 100 makes every one 20yy. Anything else throws `TypeError`. The rest is unchanged: a `'YMD'` order never takes a two-digit leading year (`26.10.31` stays text), one- and three-digit years are not dates, four-digit years read as before, the calendar is checked in the century the pivot gives (`29.02.00` is a date with pivot 30 but not with pivot 0), and number parsing comes first (`1.234` with `group: '.'` is a number; `31.10.26` is never one). Header detection already counts any 8-or-more-character numeric date shape such as `31.10.26` as a value; with the option, a 6- or 7-character text such as `1.3.26` counts too, but only when it is a valid two-digit-year date under a `'DMY'` or `'MDY'` order. Version-like texts (`10.2.1`, `1.2.333`) stay text for the header and for the `'auto'` ambiguity check. A later major may turn it on with 30 by default; until then, results without the option are those of 2.2.0.

`coerceColumns(dataset, types, options)` converts the values and returns `{ data, issues }`. With an inferred type every value converts by construction. With a forced type (`types`, or a schema field's `type`), a value that doesn't convert becomes `null` with a `TYPE` issue (severity `error`), whose `field` and `column` are the column key. `'string'` writes `String(v)`, with dates as ISO 8601. `'mixed'` and `'empty'` leave values alone.

**Calendar days (`'day'`).** A field whose values are days, not points in time (a reading date, a booking date), is forced to `'day'`, by `types` or a schema field's `type`. Inference never returns it. It converts exactly like `'date'`, then drops the time of day:

- **The value** is a `Date` at 00:00 of the calendar day in `dateZone`: `new Date(y, m, d)` with `'local'` (the default), `Date.UTC(y, m, d)` with `'utc'`. A pure date gives the same value as `'date'`.
- **Which day:** the day the value has in `dateZone`, which is the import's reading zone, so it is the day as written in the file. An xlsx date-time cell `2026-10-31 23:59:59` is 2026-10-31 and `2026-11-01 00:00:00` is 2026-11-01, in any process time zone, with either `dateZone`. Text follows the column's date order exactly as `'date'` does (`31.10.2026 08:15` with `dateOrder: 'DMY'`, `10/31/2026 08:15` with `'MDY'`, ISO 8601 always), including two-digit years when `locale.twoDigitYearPivot` is set (`31.10.26 08:15` is 2026-10-31 with pivot 30). ISO text with an explicit offset or `Z` gives the day of its date part as written; the offset does not move it (JSE-69). `2026-10-31T00:00:00+01:00` (a smart meter's local midnight) and `2026-10-31T23:30:00-05:00` are both 2026-10-31, at 00:00 of that day in `dateZone`, with either `dateZone` and in any process time zone. This covers every offset form the ISO parser accepts (§5.3): `T` or a space before the time, `HH:mm` with optional `:ss` and up to three fraction digits, then `Z`, `±hh:mm` or `±hhmm`. Text the parser refuses (an invalid date such as `2026-02-30T00:00:00+01:00`, an invalid time or offset, `±hh` alone, lower-case `t` or `z`) is not a date: `null` with a `TYPE` issue, as for `'date'`. 2.3.0 placed the instant in `dateZone` first and took its day, so with `'utc'` `2026-10-31T00:00:00+01:00` was 2026-10-30. `'date'` and `'datetime'` keep the instant. A `Date` has no written form, so a `Date` handed to `coerceColumns`, and an xlsx cell the reader returns as a `Date` (including an ISO date cell, `t="d"`, with an offset), gives its day in `dateZone`. Both date systems (1900 and 1904) are handled by the reader before this step. It is the day of the instant the reader builds (milliseconds, rounded), not of Excel's display: Excel rounds to whole seconds when it shows a cell, so from half a second before midnight it shows the next day (serial `46326 + 86399.5/86400` is 2026-10-31 here, while `formatValue(serial, 'yyyy-mm-dd')` gives `2026-11-01`).
- **Time-only cells have no day.** The 1900 system stores a time-only value (`08:15`, serial 0.34375) on Excel's day 0, 1899-12-31, a day no stored date has. A `Date` on 1899-12-31 in `dateZone` is therefore not a day: `null` with a `TYPE` issue, like the text `08:15` in a CSV. Text that spells 1899-12-31 is a day. The 1904 system stores time-only values on 1904-01-01, a real date, so there they can't be told apart and give 1904-01-01. `'date'` keeps 1899-12-31 and the time, as before.
- **Writing it back:** `toCsv` with `dates: 'iso'` writes a date at 00:00 as `YYYY-MM-DD` with no time (§5.3), so a `'day'` value is written as `2026-10-31` when `toCsv` gets the same `dateZone` as the import (both default to `'local'`). The value carries no separate marker; the 00:00 is what `toCsv` reads. With a different `dateZone` in `toCsv` than in the import, 00:00 in one zone is another time in the other: the value is written as a date-time, and can be on the previous or next day. In a zone whose clocks skip midnight on some date (a daylight-saving change at 00:00), local 00:00 does not exist on that date and `new Date` gives 01:00; use `dateZone: 'utc'` on both sides when that matters.
- **No issue is reported** for the dropped time: it is the conversion the field asked for, as `'string'` turning a date into text is. A value that is not a date (text that doesn't parse, a number, which is what `dates: 'serial'` gives) becomes `null` with a `TYPE` issue (`"…" is not a day.`), as for `'date'`.
- `'date'` and `'datetime'` are unchanged: forced, they keep the time of day.
- **`ImportedColumn.type` can now be `'day'`** (for a column forced to it). Code with an exhaustive `switch` or a `Record<ColumnType, …>` over `ColumnType` needs a case for it.

**`parseNumber(text, { decimal, group })`**

- Accepts an optional sign, digits with the group separator in groups of three after the first group, an optional decimal part, and an exponent (`1e3`, only when `decimal` is `'.'`). Surrounding whitespace is trimmed.
- With `group: ' '`, the no-break spaces U+00A0 and U+202F (French style) also count as group separators.
- Plain digits without separators are always accepted.
- Rejected, giving `undefined`:
  - leading zeros (`007`, but `0.5` is fine)
  - integers beyond 2^53
  - percent signs, currency symbols, parentheses for negatives
  - a decimal separator equal to `group`, and misplaced groups (`1,23,456` with `group: ','`)
- The defaults (`decimal: '.'`, `group: ''`) accept exactly what `readCsv`'s `inferTypes` accepts (§5.3).

**`parseDate(text, { order, zone })`**

- ISO 8601 as in §5.3.
- With `order`, numeric dates `d/m/yyyy`, `d.m.yyyy` and `d-m-yyyy` (one separator throughout), optionally followed by ` HH:mm[:ss]`.
- Two-digit years are not accepted unless `twoDigitYearPivot` is given (see "Two-digit years" above): without it, the century would be a guess.
- Calendar-checked (no 31/04), in `zone` (default `'local'`).

#### Column mapping

`mapColumns(columns, schema, mapping?)` matches file columns to schema fields and returns `{ mapping, missing, unmapped }`:
- Titles, keys, field names and aliases are compared after normalisation: Unicode NFKD, combining marks removed, lower case, and whitespace, `_`, `-` and `.` removed. So `E-mail`, `email` and `E MAIL` match.
- Fields are matched in schema order. Each takes the first matching column in file order, and a column goes to one field at most. There is no fuzzy matching.
- `mapping` entries override the automatic result, field by field. An entry naming a column that doesn't exist is a `TypeError`.
- `missing` lists required fields without a column.

`applyMapping(dataset, mapping, schema)` returns `{ columns, data, rowNumbers, issues }`:
- Rows are keyed by field names, in schema order, and **every row has every schema field**: a field without a column is `null` in each row (JSE-21), so rows always have the schema's shape and a validator such as Zod's `.nullable()` accepts them. `columns` has one entry per schema field; an unmapped field's entry has `title: ''`, `letter: ''`, `type: 'empty'` and its `field`.
- With `unmapped: 'keep'`, the file's other columns follow under their own keys, suffixed `_2`, `_3` if a key equals a field name.
- A required field without a column gives one `MAPPING_MISSING` issue (row 0, severity `error`) and is `null` in the rows; there is no per-row `REQUIRED` issue for it. The rows are still returned, so a UI can fix the mapping and apply it again without reading the file.
- A required field that is empty in a row gives a `REQUIRED` issue (severity `error`) with the row, cell and source `column`. `applyMapping` sees only the values it is given, so a value that `coerceColumns` turned into `null` also counts as empty here; `importDataset` reports such a cell once, as `TYPE` (see "Issues" below).

#### Issues

`importDataset` reports problems in `issues`, never by throwing:
- **`field` is the key the value has in `data` rows**: the schema field with a schema (a kept column's key, `_2` suffix included, with `unmapped: 'keep'`), the column key without one. **`column`** is the source column's key, as in `ColumnMapping` and `meta.unmappedColumns`. It is set on cell- and column-level issues (`TYPE`, `REQUIRED`, `ERROR_CELL`, `DATE_ORDER_AMBIGUOUS`), not on `MAPPING_MISSING` or `EMPTY`. The cell itself is `ref`.
- **One error per cell.** A value that doesn't convert to a forced type gives `TYPE` only, even in a required field: the cell wasn't empty. An error cell in a required field gives its `ERROR_CELL` warning and the `REQUIRED` error.
- **Issues on columns the mapping drops** (`unmapped: 'drop'`, the default) are left out: they describe values that are not in the result.
- **Messages quote an excerpt.** A message that quotes a value (`TYPE`), a column key (`DATE_ORDER_AMBIGUOUS`) or an error code (`ERROR_CELL`) quotes it in full up to 128 characters; a longer one becomes its first 64 characters, `…` and its length: `A2: "<its first 64 characters>"… (16000000 characters) is not a date.` (since 2.3; before, the whole value, so 20 cells sharing one 16,000,000-character string made 320 million characters of messages and 10,000 exhausted a 4 GB heap). `field`, `column` and `ref` are never shortened. Messages are for people; match on `code`.
- **`maxIssues`** (default 100,000, an integer of at least 1, or `Infinity` for no cap; since 2.3) bounds the list. With 500,000 bad cells 2.2.0 failed with `RangeError: Maximum call stack size exceeded`; the list is now built one issue at a time. Until it is reached every issue is kept, in the order found. Past it, an issue is still kept if it is the first of its code, and otherwise counted in `meta.droppedIssues` (`{ total, byCode }`, present only when something was dropped). Since 2.7, when a dropped issue had severity `error`, `meta.droppedIssues.errorRows` lists the spreadsheet row numbers (`ImportIssue.row`, rows above 0) of every row that had at least one dropped `error` issue, also when another error of that row was kept; it is ascending, has no duplicates, and is absent when only warnings were dropped. A consumer that leaves out the rows with an error should leave out the rows of `issues` and of `errorRows`; without it, rows whose errors were dropped look valid. Each code has one severity (`TYPE`, `REQUIRED` and `MAPPING_MISSING` are errors; `ERROR_CELL`, `EMPTY` and `DATE_ORDER_AMBIGUOUS` warnings), so a list cut short still holds an `error` issue whenever one was dropped, and `issues.some((i) => i.severity === 'error')` keeps its meaning. Issues on columns the mapping drops, and `REQUIRED` issues a `TYPE` issue suppresses, never count. `coerceColumns` and `applyMapping` on their own are not capped.

Validation of rows (functions, Standard Schema, async checks) is react-data-import's. javascript-excel reserves its error code, `VALIDATION_FAILED`.
### 5.7 Format (`javascript-excel/format`)

Renders a value with an Excel number format, as Excel shows it in a cell: `1234.5` with `#,##0.00` is `1,234.50`, serial `45306` with `dddd, mmmm d, yyyy` is `Monday, January 15, 2024`. It is used by viewers, previews and anything that needs a cell's displayed text. Part of 2.0, from 2.0.0-alpha.3 (§12 Q14).

```ts
export function formatValue(value: FormatInput, numFmt?: NumFmt, options?: FormatOptions): FormattedValue;
export function formatCell(cell: CellInput, options?: FormatOptions): FormattedValue;   // value + cell.style.numFmt

export type FormatInput = number | string | boolean | Date | CellErrorValue | RichText | null | undefined;

export interface FormatOptions {
  locale?: string;                 // BCP 47; default 'en-US'
  date1904?: boolean;              // workbook.date1904
  dateZone?: 'local' | 'utc';      // only for Date inputs; default 'local', as the writer
  generalWidth?: number;           // characters for General; default 11
  indexedColors?: readonly string[]; // workbook.indexedColors, for [ColorN]
}

export interface FormattedValue {
  text: string;                    // without the repeat characters of a *x fill
  color?: string;                  // ARGB from [Red], [Color10], ...; overrides the font colour
  fill?: { char: string; at: number }; // *x: repeat char at index `at` until the cell is full
  align: 'left' | 'center' | 'right';  // Excel's 'general' alignment for the value type
}
```

**Inputs.**
- **Numbers are serials for date formats.** Formatting is pure arithmetic on the serial, never a `Date` in the local zone, so the output is the same in every time zone. For exact results, a viewer reads with `dates: 'serial'` (§5.2). A `Date` input is first converted with `dateToSerial`, using `dateZone` and `date1904`, which is what the writer stores for it.
- **Text** uses the format's text section: the fourth section, or a section with `@`. Without one, text is shown as is.
- **Booleans** show `TRUE`/`FALSE`, errors as written, rich text as its plain text, whatever the format.
- **`formatCell`** formats a cell's value with its own `numFmt`. A formula cell shows its cached value; without one the text is empty.

**Never throws.** Format codes come from files. Characters the parser does not recognise are shown as literal text, unbalanced quotes and brackets end at the end of the section, and at most four sections are used. Parsing is linear in the code's length. Compiled codes are cached (up to 1,000).

#### 5.7.1 What is rendered

| Feature | Codes | Notes |
|---|---|---|
| Sections | `pos;neg;zero;text` | One section: all numbers, with a minus sign for negatives. Two: non-negative; negative without its sign. Three: positive; negative; zero. The fourth is for text |
| Conditions | `[>100]`, `[<=-5]`, `[=0]`, `[<>1]` | The first section whose condition holds wins, and the next section without a condition takes the rest. A section whose condition only admits negatives (`[<0]`) drops the minus sign, like the implicit negative section; other conditional sections keep it `[to verify]` |
| Colours | `[Black] [Blue] [Cyan] [Green] [Magenta] [Red] [White] [Yellow]`, `[Color1]`–`[Color56]` | Returned as `color` (ARGB). `[ColorN]` is indexed colour N + 7, from `indexedColors` or the default palette (§3.5.6) |
| Digit placeholders | `0 # ?` | `0` pads with zeros, `?` with spaces, `#` with nothing; extra integer digits go to the leftmost placeholder; literals between placeholders stay in place (`000-00-0000`) |
| Decimal point, grouping, scaling | `.` `,` | A comma between integer placeholders groups thousands; commas after the last placeholder divide by 1,000 each (`0.0,,` shows millions) |
| Percent | `%` | Multiplies by 100 per `%` |
| Scientific | `E+ E- e+ e-` | `0.00E+00`; with `#` in a multi-digit integer part, the exponent is a multiple of its length (`##0.0E+0`, engineering) |
| Fractions | `# ?/?`, `# ??/??`, `?/8`, `# ??/16` | Best approximation with at most as many denominator digits as placeholders, or a fixed denominator; a whole number blanks the fraction |
| Text | `@`, `"…"`, `\x`, and characters Excel shows unquoted | |
| Spacing and fill | `_x`, `*x` | `_x` gives one space; `*x` is returned as `fill`, not repeated in `text` |
| General | `General`, also inside a section (`"Total: "General`) | Up to `generalWidth` (11) characters: rounded to fit, scientific from 1E+11 and below 1E-04 |
| Dates | `d dd ddd dddd`, `m mm mmm mmmm mmmmm`, `yy yyyy` | `m`/`mm` are minutes right after an hour or right before seconds. Day 0 of the 1900 system shows as `1900-01-00`, serial 60 as `1900-02-29`, and weekdays follow Excel (serial 1 is a Sunday) |
| Times | `h hh m mm s ss`, `AM/PM am/pm A/P a/p`, `.0`–`.000` | Times are rounded to the shown precision before splitting, so `0.99999999` days is the next day `00:00` |
| Elapsed time | `[h] [hh] [m] [mm] [s] [ss]` | Totals beyond 24 hours / 60 minutes; negative values get a minus sign |
| Dates Excel can't show | negative serials, past 9999-12-31 | `text: ''` with `fill: { char: '#' }`: the cell fills with `#`, as in Excel |
| Locale tags | `[$€-407]`, `[$-409]`, `[$-F800]`, `[$-F400]`, `[$-x-sysdate]`, `[$-x-systime]` | The symbol is printed. The locale id switches month and day names for that section (common ids only, `[to verify]` per id). `F800`/`x-sysdate` is the locale's long date and `F400`/`x-systime` its time, from Intl `[to verify against Windows settings]` |
| Era and calendar tokens | `e`, `b`, `bb`, `g` | `e` is the year; `b`/`bb` the Buddhist-era year (+543); `g` era names are not rendered `[to verify]` |
| Not rendered | `[DBNum1]`, `[NatNum1]` and other bracket codes, `B1`/`B2` calendar prefixes | Ignored |

#### 5.7.2 Built-in ids

- **Fixed ids:** 1–4, 9–13, 15–21, 37–40 and 45–49 render the codes of §11.2.
- **Short-date ids:** 14 is the locale's short date, numeric with a four-digit year (`1/15/2024` in en-US, `15.01.2024` in de-DE). 22 is that plus ` h:mm`. The East Asian ids 27–31, 36 and 50–58 show the short date too, and 32–35 show `h:mm:ss` `[to verify per locale]`.
- **Currency and accounting:** ids 5–8 and 41–44 use their en-US codes (`"$"#,##0_);\("$"#,##0\)` and so on) `[to verify for other locales]`.
- **Other ids** render as General.

#### 5.7.3 Locale

- **Platform data.** Separators, month and day names and the short-date pattern come from `Intl.NumberFormat` and `Intl.DateTimeFormat` for `locale`, so the module ships no locale tables.
- **Separators.** The `.` and `,` of a format code are replaced by the locale's decimal and group separators, as Excel does with the system settings `[to verify]`. The group separator is the locale's own character; for fr-FR it is a narrow no-break space.
- **Unchanged parts.** Booleans stay `TRUE`/`FALSE`, `AM`/`PM` is shown as written in the code, and grouping is always by three digits `[to verify for locales such as en-IN]`.
- **Invalid locales.** A locale tag Intl rejects falls back to en-US.

#### 5.7.4 Reference results

Excel is the authority; LibreOffice is the automated reference.
- **The check.** The `LibreOffice` CI job writes every case of `test/format/cases.ts`, plus every number-formatted cell of the conformance files `10-number-formats` and `11-number-formats-locale`, to one workbook. It has LibreOffice export the workbook to CSV with "save cell contents as shown" in en-US, and compares each cell with `formatCell(cell, { locale: 'en-US' })` (`test/format/libreoffice.test.ts`).
- **Where LibreOffice differs.** Every case where LibreOffice is known to differ is listed in that test with LibreOffice's output. The table below records it, with what this module does and why. Each is `[to verify]` against Excel in the conformance checklist.

Result in CI (LibreOffice 26.2, en-US): 439 probes, 350 identical, 89 different for a known reason (1900 calendar 27, time rounding 28, General 12, dangling point 7, `?` padding 9, am/pm case 5, Buddhist year 1), 0 unexplained. Built-in ids 39, 40 and 47 no longer differ: both use Excel's codes (§11.2). One `mm:ss.0` probe now counts under time rounding. Every difference has one of the known causes below. Any other difference fails the job.

| Difference | LibreOffice | `formatValue` (Excel's behaviour, `[to verify]`) |
|---|---|---|
| Serials below 61 (the 1900 calendar) | Counts from 1899-12-30: serial 1 is 1899-12-31, no 1900-02-29, no day 0 | Serial 1 is 1900-01-01, 60 is 1900-02-29, below 1 is day 0 (`1900-01-00`), as Excel |
| Time rounding | Truncates to the shown unit: 0.6458333 is `15:29:59`, `3:29 PM` | Rounds to the shown second first: `15:30:00`, `3:30 PM`; 45306.99999999 with `yyyy-mm-dd` is the next day |
| General | Up to 15 significant digits, no width limit, 3-digit exponents (`0.333333333333333`, `1E+021`) | Fits 11 characters (`0.333333333`, `1E+21`, `1.23457E+11`) |
| A decimal point with no digits after it | Dropped: `#,##0.###` shows `7` | Kept: `7.` |
| `?` padding | U+2007 FIGURE SPACE | A plain space, as text copied from Excel has |
| `am/pm` and `A/P` case | `AM/PM` upper-cased, `A/P` lower-cased | As written in the code |
| `b`, `bb`, `bbbb` | Not known; printed as text | The Buddhist-era year (Gregorian + 543) |

Built-in ids 32–35 are rendered as `h:mm:ss`, which matches LibreOffice in en-US: they are times in the East Asian locales that define them `[to verify]`.

### 5.8 Render model (`javascript-excel/render`)

What a spreadsheet viewer needs to draw a sheet, computed from a read workbook. It is framework-free and has no DOM access, so it runs in Node, in a worker and behind any UI (react-xlsx-viewer's design, decision Q2, puts it here). Part of 2.0, like `/format` (§5.7), from the 2.0 prerelease after its merge.

The render model provides:
- **geometry:** row and column offsets in CSS pixels, plus hit testing;
- **a merge map;**
- **concrete styles:** `#RRGGBB` colours and resolved fonts;
- **edge resolution:** the border edge between two cells;
- **display text,** through an optional number-format hook;
- **formula text** for a formula bar;
- **hyperlink checks;**
- **keyboard movement:** one cell, and Ctrl+arrow data edges;
- **copy:** TSV and HTML for the clipboard, and a selection summary;
- **view overrides:** column widths, row heights, hidden rows and columns, and the order of the rows in one range, changed on the handle without touching the workbook (since 2.8.0).

It leaves text measurement (overflow into neighbours, `####`, shrink to fit, auto row height), RTL mirroring, zoom, focus and DOM work to the UI.

```ts
export function createRenderSheet(workbook: Workbook<CellInput>, sheet: number, options?: RenderOptions): RenderSheet; // reader output or a built workbook

export interface RenderOptions {
  /** Display text. Pass `formatCell` from javascript-excel/format; default: `cellText` (raw values). */
  format?: RenderFormatter;
  locale?: string;                  // passed to `format`; default 'en-US'
  maxDigitWidth?: number;           // px of the default font's widest digit at 100 %; default 7 (Calibri 11, §3.3)
  margin?: { rows?: number; cols?: number }; // empty rows/columns after the used range; default 50 / 10
  hyperlinkSchemes?: string[];      // external link schemes allowed; default ['http', 'https', 'mailto'] (§12 Q16)
}
/** Any function with this shape; `formatCell` from javascript-excel/format fits. */
export type RenderFormatter = (cell: Cell, options: { locale?: string; date1904?: boolean; indexedColors?: readonly string[] }) =>
  { text: string; color?: string; fill?: { char: string; at: number }; align?: 'left' | 'center' | 'right' };

/** An opaque handle. Its caches live with it; drop the handle to free them. */
export interface RenderSheet { readonly sheet: number; readonly name: string }
```

#### 5.8.1 Extent, settings and geometry

```ts
export function sheetExtent(s: RenderSheet): { rows: number; cols: number };   // used range + margin, capped at 1,048,576 x 16,384
export function sheetSettings(s: RenderSheet): {
  freeze: { rows: number; cols: number }; rightToLeft: boolean; showGridLines: boolean; showHeaders: boolean;
  zoom: number; activeCell: CellRef; selection: RangeRef | null; tabColor: string | null;
};
export function rowTop(s: RenderSheet, row: number): number;     // px from the top of row 0 at zoom 100 %; rowTop(s, extent.rows) is the total height
export function rowHeight(s: RenderSheet, row: number): number;
export function colLeft(s: RenderSheet, col: number): number;    // logical (left-to-right) offset; the UI mirrors for RTL
export function colWidth(s: RenderSheet, col: number): number;
export function rowAt(s: RenderSheet, y: number): number;        // the visible row under y (binary search); clamped to the extent
export function colAt(s: RenderSheet, x: number): number;
export function isRowHidden(s: RenderSheet, row: number): boolean;
export function isColHidden(s: RenderSheet, col: number): boolean;
export function hasStoredRowHeight(s: RenderSheet, row: number): boolean;  // the file sets this row's height
export function setRowHeights(s: RenderSheet, heights: ReadonlyArray<readonly [row: number, px: number]>): boolean; // auto-fit

// View overrides (since 2.8.0): the handle changes, the workbook never does.
export function setColWidths(s: RenderSheet, widths: ReadonlyArray<readonly [col: number, px: number | null]>): boolean;
export function setRowHeightOverrides(s: RenderSheet, heights: ReadonlyArray<readonly [row: number, px: number | null]>): boolean;
export function setHiddenRows(s: RenderSheet, rows: ReadonlyArray<readonly [row: number, hidden: boolean | null]>): boolean;
export function setHiddenCols(s: RenderSheet, cols: ReadonlyArray<readonly [col: number, hidden: boolean | null]>): boolean;
export function setRowOrder(s: RenderSheet, order: { start: number; rows: ArrayLike<number> } | null): boolean;
export function fileRow(s: RenderSheet, viewRow: number): number;   // the file row shown at a view row
export function viewRow(s: RenderSheet, fileRow: number): number;   // the view row showing a file row
export function sortedRows(s: RenderSheet, range: { first: number; last: number },
  by: ReadonlyArray<{ col: number; descending?: boolean }>, options?: { signal?: AbortSignal }): Uint32Array;
export function hasViewOverrides(s: RenderSheet): boolean;
export function clearViewOverrides(s: RenderSheet): boolean;

export interface CellRef { row: number; col: number }
export interface RangeRef { start: CellRef; end: CellRef }       // inclusive, start <= end
```

- **Extent.** The used range is the sheet's `dimension` (or the cells, merges, row and column properties present), plus the margin. Indices outside the extent are clamped.
- **Row heights.** A row's height in points becomes CSS pixels as `pt × 96 / 72`. Missing heights use `sheet.defaultRowHeight`, else 15 pt.
- **Column widths.** A width in characters becomes pixels with the file-width formula and `maxDigitWidth` (§3.3). Missing widths use `sheet.defaultColWidth`, else 8.43 characters (64 px at the default 7).
- **Limits** (since 2.8.0). Sizes are clamped to Excel's limits (§11.1), so every offset and size is a finite number of pixels. The workbook model itself is not changed: `read()` still returns the file's numbers.
  - Row height: not finite gives the default row height; below 0 gives 0; above 409 pt gives 409 pt (545.33 px).
  - Default row height: not finite, or 0 or less, gives 15 pt; above 409 pt gives 409 pt.
  - Column width in characters (a number or `{ wch }`): not finite gives the default column width; below 0 gives 0; above 255 gives 255 (1,790 px at the default `maxDigitWidth` of 7). `{ wpx }` is clamped the same way, in pixels, to the pixel width of 255 characters.
  - Default column width: not finite, or 0 or less, gives 8.43 characters; above 255 gives 255.
  - A size that is not a number (for example `height: "20"`, `height: null` or `{ wpx: "100" }` in a workbook built in code) counts as not finite and gives the default.
  - A positive default row height below what a pixel can hold (such as 1e-300 pt) is kept as given, so rows that use it have no visible height.
  - Options: a `maxDigitWidth` that is not a finite number above 0 gives 7; a finite one is kept within [1, 1000] px. A `margin` side that is missing gives the default; one that is `NaN` or negative gives 0; a fraction is truncated to an integer; a margin beyond the sheet, `Infinity` included, reaches the sheet's last row or column. The extent is always a whole number of rows and columns.
  - Frozen panes (`sheet.view.freeze`), where they extend the extent and in `sheetSettings`: a row or column count that is not a finite number of 0 or more gives 0; a fraction is truncated; a count beyond the sheet is capped at 1,048,576 rows or 16,384 columns.
  - Sizes and options inside these limits are unchanged.
- **Hidden rows and columns.** Hidden, or width/height 0, means size 0. `rowAt`/`colAt` never return a hidden index.
- **Cost.** Offsets are prefix sums, built once in O(rows + columns) (`Float64Array`). `rowTop`/`colLeft` are O(1), and `rowAt`/`colAt` are O(log n).
- **Auto-fit** (react-xlsx-viewer decision Q11). Excel fits rows without a stored height to their content (wrapped, rotated or larger text) when it opens a file. The render model can't measure text, so the viewer measures and calls `setRowHeights` with CSS px at zoom 100 %.
  - It only applies to rows without a stored height (`hasStoredRowHeight` is false) that aren't hidden.
  - Heights are clamped to [the default row height, 409 pt], so auto-fit only grows rows.
  - The offsets are rebuilt from the first changed row onwards, so a batch costs O(rows after it). `rowTop`, `rowHeight` and `rowAt` reflect the new heights at once.
  - The model isn't changed, only the handle's geometry. Cells don't depend on row heights, so their cache is kept.
  - Each entry is compared with the row's height before the call, and of several entries for the same row the last one that differs from that height wins, as in 2.7.
  - Rows with a height override (below) are skipped; an auto-fitted height comes back when the override is removed.
- **View overrides** (since 2.8.0). A viewer can resize columns and rows, hide and show them, and sort, without touching the `Workbook`: the overrides live on the handle, and every function of this section and of §5.8.2 to §5.8.4 answers for the changed view at once. Nothing in the workbook is read for writing or changed, so a frozen workbook works.
  - `setColWidths` sets widths in CSS px at zoom 100 %, clamped to 0..1,790 px (Excel's 255 characters). `setRowHeightOverrides` sets heights in CSS px, clamped to 0..545 px (409 pt); it replaces a stored or auto-fitted height. `null` restores the file's size.
  - `setHiddenRows` and `setHiddenCols`: `true` hides, `false` shows (also a row or column the file hides), `null` restores the file's flag.
  - Precedence for a row: hidden (override, else the file) gives 0; else the height override; else the file's stored height; else the auto-fitted height; else the default. A column: hidden, else the width override, else the file's width. A hidden row or column with a size override stays hidden until it is shown.
  - Entries whose index isn't an integer inside the extent, or whose size isn't a finite number (or `null`), or whose flag isn't `true`, `false` or `null`, are ignored, as `setRowHeights` does; a later entry for the same index wins. Each setter returns true when anything changed.
  - The offsets are rebuilt from the first changed index, and the rebuild stops once the offsets agree again, so a call costs at most O(size of the extent after its first index). A call that hides or shows a row or column also clears the cell cache, since border edges are resolved against the next visible neighbour.
  - Overrides are created on first use (typed arrays sized to the extent); a handle without overrides costs nothing more. On a handle on which no override has ever been set, answers are exactly those of 2.7, `setRowHeights` included (its arithmetic is unchanged).
  - The first override set after `setRowHeights` has changed heights rebuilds the row offsets once from the exact row heights, from the first auto-fitted row, so that offsets equal a fresh prefix sum: that one call costs O(rows after the first auto-fitted row). Every later call costs as above.
  - After the first override, row offsets are exact sums and stay so when the overrides are cleared or removed one by one, so later auto-fit on that handle can differ from 2.7 in the last bits.
  - Overrides are lost when the handle is created again: the viewer keeps them and applies them again.
- **Row order** (since 2.8.0). `setRowOrder(s, { start, rows })` shows, at view rows `start … start + rows.length - 1`, the file rows listed: a permutation of those same rows. There is one order per sheet; a second call replaces the first, and `null` (or an empty or identity list) restores the file's order. Columns are never reordered.
  - Once an order is set, every row-indexed function takes and returns **view** rows (the list is in §5.8.3 and §5.8.4). A row's height, hidden flag, size overrides, cells, row style, single-row merges and hyperlinks travel with it. `fileRow` and `viewRow` translate; both are the identity without an order and outside its range. The row setters above take view rows too, and the override stays with the file row when the order changes later.
  - Refused with `RangeError`, changing nothing: a range outside the extent, a list that isn't a permutation of its range, or a range that a merge spanning more than one row touches (Excel refuses to sort those too: "merged cells need to be the same size"). The merge check comes first, so an identity list over such a range throws too.
  - Cost: one pass over the range (with a bitmap check), one check per merge, and the offsets rebuilt over the range.
- **`sortedRows`** gives the file rows `first … last` sorted by the cached values of the key columns, for `setRowOrder({ start: first, rows })`. Excel's order: numbers (dates as their serials), then text compared with `Intl.Collator` for the handle's `locale`, ignoring case but not accents (`sensitivity: 'accent'`), then `false` before `true`, then errors (all equal). An empty string is text, not an empty cell. A `locale` that `Intl.Collator` refuses makes `sortedRows` throw its `RangeError`. Empty cells (no cached value, including a formula without one) go last in both directions; `descending` reverses the rest. The sort is stable, so equal rows keep their file order, and later keys break ties. It reads the file's rows whatever order is set and never evaluates a formula. A range outside the extent throws `RangeError`; key columns outside it are ignored. It checks `signal` every 4,096 comparisons (and every 4,096 rows while reading keys) and throws its `reason`, or an `AbortError` when the reason is missing.
- **Settings.** They come from `sheet.view` and `sheet.tabColor`:
  - zoom defaults to 100, the active cell to A1;
  - grid lines and headers are shown unless the file turns them off;
  - the tab colour is resolved to `#RRGGBB`.

#### 5.8.2 Cells

```ts
export function renderCell(s: RenderSheet, row: number, col: number): RenderCell | null;
export function mergeAt(s: RenderSheet, row: number, col: number): { anchor: CellRef; range: RangeRef } | null;

export interface RenderCell {
  text: string;                       // displayed text (format hook, else cellText)
  runs?: Array<{ text: string; font: RenderFont }>; // rich text, fonts merged over the cell font
  value: CellValue | null;            // the (cached) value
  type: CellType;
  formula?: string;                   // for a formula bar: '=' + text, display prefixes removed
  arrayFormula?: boolean;             // shown as {=…}
  noCachedValue?: boolean;            // a formula without a cached value: text is ''
  style: RenderStyle;                 // concrete; shared by every cell with the same style object
  edges: RenderEdges;                 // the borders this cell draws, after resolving with its neighbours
  merge?: { rows: number; cols: number }; // on a merge's anchor
  hyperlink?: RenderHyperlink;
  align: 'left' | 'center' | 'right'; // the format's alignment under 'general': numbers right, text left, booleans/errors centred
  color?: string;                     // a format section colour ([Red]) as #RRGGBB; overrides the font colour
  fill?: { char: string; at: number }; // a *x fill from the format
}
export interface RenderStyle {
  font: RenderFont;
  background:
    | { kind: 'none' }
    | { kind: 'solid'; color: string }
    | { kind: 'pattern'; pattern: PatternType; fg: string; bg: string }
    | { kind: 'gradient'; gradient: 'linear' | 'path'; degree: number; stops: Array<{ position: number; color: string }> };
  border: { top?: RenderBorder; right?: RenderBorder; bottom?: RenderBorder; left?: RenderBorder; diagonalUp?: RenderBorder; diagonalDown?: RenderBorder };
  align: {
    horizontal: 'general' | 'left' | 'center' | 'right' | 'fill' | 'justify' | 'centerContinuous' | 'distributed';
    vertical: 'top' | 'center' | 'bottom' | 'justify' | 'distributed';
    wrap: boolean; shrink: boolean; indent: number; rotation: number | 'vertical'; direction: 'auto' | 'ltr' | 'rtl';
  };
}
export interface RenderFont {
  family: string; sizePt: number; color: string; bold: boolean; italic: boolean;
  underline: 'none' | 'single' | 'double' | 'singleAccounting' | 'doubleAccounting'; strike: boolean;
  vertAlign: 'baseline' | 'superscript' | 'subscript';
}
export interface RenderBorder { style: BorderStyle; color: string }
export interface RenderEdges { top?: RenderBorder; left?: RenderBorder; right?: RenderBorder; bottom?: RenderBorder }
export type RenderHyperlink =
  | { kind: 'external'; href: string; allowed: true; tooltip?: string }
  | { kind: 'external'; href: string; allowed: false; reason: 'scheme' | 'malformed'; tooltip?: string }
  | { kind: 'internal'; sheet: number | null; ref: string; tooltip?: string };
```

- **`renderCell` is lazy.** It returns `null` when there is nothing to draw: no value, no style from the cell, its row or its column, and no merge anchor. Covered cells of a merge return `null`; the anchor carries the value and style. Results are cached in a bounded cache, so redrawing a window costs no recomputation.
- **Style source.** A cell uses its own style (the reader's complete `xf`, §3.5.7). A cell without one takes the row style, then the column style. Fields missing from a style fall back to the workbook's default font (Calibri 11 when the file has none), black text, no fill, no borders, general/bottom alignment.
- **Shared styles.** `RenderStyle` objects are cached in a `WeakMap` keyed by the model's style object. The reader shares one frozen `Style` per `xf` (§12 Q8), so a sheet with 20 distinct formats resolves 20 styles, whatever its size.
- **Colours.** Every colour is concrete `#RRGGBB`, resolved with `resolveColor` (§4.4) against the workbook's theme and indexed palette:
  - automatic and missing font colours are black;
  - a pattern's missing foreground is black and its missing background white;
  - borders without a colour are black.
- **Border edges.** Each cell draws its top and left edges, and its right and bottom edges only at the end of the extent. The shared edge between two cells is resolved once:
  - the heavier style wins, by weight: `hair`, `dotted`, `dashDotDot`, `dashDot`, `dashed`, `thin`, `mediumDashDotDot`, `slantDashDot`, `mediumDashDot`, `mediumDashed`, `medium`, `double`, `thick` `[to verify: Excel's precedence on screen]`;
  - on a tie, the right or lower cell wins.
  - Neighbours are the next visible row or column. A merged neighbour is represented by its anchor's style.
  - Along a multi-row or multi-column merge, the edge is resolved against the neighbour at the anchor's row or column `[approximation]`.
- **Formula text.** `'=' + formula`, with the `_xlfn.`, `_xlfn._xlws.` and `_xlpm.` prefixes removed outside string literals `[to verify: the full prefix list]`. `arrayFormula` is set when the cell has `arrayRef`. A formula without a cached value has `noCachedValue: true` and empty text; the render model never calculates.
- **Hyperlinks.**
  - **External targets:** trimmed. A target with control characters or no scheme is `malformed`. One whose scheme isn't in `hyperlinkSchemes` (case-insensitive) is `scheme`. Both are `allowed: false`, so the UI shows the text without opening anything (§8).
  - **Internal locations:** a defined name, or a reference such as `'Sheet 2'!B4`, is resolved to a sheet index and an A1 reference. `sheet: null` when the sheet or name doesn't exist.
- **Display text.** With a `format` hook, it is the hook's text, colour (ARGB → `#RRGGBB`), fill and alignment. The hook gets `locale`, `date1904` and the workbook's `indexedColors`. Without one, the text is `cellText(cell)` and the alignment follows the value type. For exact dates, read with `dates: 'serial'` (§5.2).

#### 5.8.3 Navigation

```ts
export type RenderDirection = 'up' | 'down' | 'left' | 'right';
export function step(s: RenderSheet, from: CellRef, dir: RenderDirection): CellRef;  // arrow keys
export function edge(s: RenderSheet, from: CellRef, dir: RenderDirection): CellRef;  // Ctrl+arrow
export function lastUsedCell(s: RenderSheet): CellRef;                                              // Ctrl+End
```

- **`step`** moves to the next visible cell. From inside a merge it moves from the merge's edge, and landing inside a merge returns its anchor. At the extent's edge it stays put.
- **`edge`** follows Excel's rule:
  - from a non-empty cell whose next visible neighbour is non-empty, it moves to the last non-empty cell before a blank;
  - otherwise it moves to the next non-empty cell, or to the extent's edge if there is none.
  - Hidden rows and columns are skipped `[to verify against Excel]`.
  - A cell is empty when it has no value and no formula. Styles don't count.
  - The scan is linear in the rows or columns crossed.
- **`lastUsedCell`** is the last row and column of the used range, as Excel's Ctrl+End. Under a row order, its row is the last view row that shows a row of the used range.
- **View rows.** Once a row order is set (§5.8.1), these functions take and return view rows: `rowTop`, `rowHeight`, `rowAt`, `isRowHidden`, `hasStoredRowHeight`, `setRowHeights`, `setRowHeightOverrides`, `setHiddenRows`, `mergeAt`, `renderCell`, `step`, `edge`, `lastUsedCell`, and the copy functions of §5.8.4. Only `fileRow` and `sortedRows` speak in file rows (and `viewRow` takes one); `setRowOrder` lists file rows. Hidden rows and merges are those of the view, so navigation follows the rows as shown. Addresses that come from the file stay the file's: `sheetSettings()`'s `activeCell` and `selection`, and the `ref` of an internal hyperlink, are not translated (use `viewRow` to show them).

#### 5.8.4 Copy and selection summary

```ts
export function rangeAsTsv(s: RenderSheet, range: RangeRef, options?: { values?: 'displayed' | 'raw' }): string;
export function rangeAsHtml(s: RenderSheet, range: RangeRef): string;
export function rangeStats(s: RenderSheet, range: RangeRef, limit?: number): { count: number; numericCount: number; sum: number; average: number | null; truncated: boolean };
```

- **TSV (`text/plain`).**
  - Rows are separated by CRLF and cells by TAB, with displayed text by default.
  - A field containing a tab, a line break or a quote is quoted, with quotes doubled, as Excel writes it.
  - Merged areas contribute their anchor's text once; covered cells are empty.
  - Hidden rows and columns are included, as in Excel's default copy `[to verify]`.
  - Nothing is guarded against formulas: it is the user's own clipboard (react-xlsx-viewer decision Q15).
- **HTML (`text/html`).**
  - A `<table>` with `colspan`/`rowspan` for merges inside the range.
  - Inline styles carry font weight, style, size, family and colour, plus background colour, horizontal alignment, wrapping and solid borders.
  - Every text and attribute value is escaped, so file content can't add markup.
- **`rangeStats`** is a status-bar summary over the cached values:
  - `count`: the non-empty cells;
  - `numericCount`, `sum` and `average`: over the numbers, including date serials;
  - it scans at most `limit` cells (default 1,000,000) and sets `truncated` past that.
  - This is arithmetic on cached values, not formula evaluation.
- **View rows.** Once a row order is set (§5.8.1), `rangeAsTsv`, `rangeAsHtml` and `rangeStats` take ranges in view rows and read the rows in the order shown, as Excel copies a sorted range.

#### 5.8.5 Measured cost

`bench/render.mjs` (`npm run bench:render`; the CI job `Benchmarks` runs it and reports to its summary) measures the costs react-xlsx-viewer's design names (its §9). The workload is 10 columns of numbers with 8 shared styles, written and read back with `dates: 'serial'`. Measured on an Apple M2 laptop, Node 26.13.1:

| cells | create (ms) | memory retained by the handle (MB) | 50 × 20 window, first draw / cached (ms) | scrolling, per window, p50 / max (ms) | Ctrl+Down, full column (ms) | TSV + HTML of 10,000 cells (ms) |
|---:|---:|---:|---:|---:|---:|---:|
| 100,000 | 1.0 | 0.11 | 1.65 / 0.09 | 0.05 / 0.73 | 1.6 | 16.2 |
| 1,000,000 | 3.6 | 0.77 | 0.22 / 0.04 | 0.05 / 0.54 | 14.3 | 15.1 |

- **Memory.** The handle costs O(rows + columns): about 8 bytes per row and per column for the offset tables. Per-cell results live in a cache capped at 20,000 cells, and styles are cached per distinct style object.
- **Merges.** Rows are grouped in buckets of 64. A merge touching at most 16 buckets (up to about 1,000 rows high) is listed in each bucket it touches, as before 2.7.4. A taller merge is listed only in the buckets it covers in part, and the buckets it covers fully are indexed by aligned blocks (at most two per level), so its cost no longer grows with its height. Before 2.7.4 every merge was listed in every bucket: 4,000 full-column merges in a 25 KB file took about 1.8 s and 700 MB of heap on Node 26 (Apple M2), and 30,000 tall merges about 17 s and 4.3 GB retained. Measured now: 4,000 full-column merges, about 10 ms and 0.4 MB retained (a full-column merge is one entry); 100,000 tall merges with unaligned ends (a 0.9 MB file), about 0.4–0.5 s, 9.5 MB retained (about 95 bytes per merge) and up to 140 MB of heap while building; 100,000 merges 2 to 701 rows high (0.8 MB), about 60 ms and 13.6 MB retained, as before. A lookup (`mergeAt`, and every call that looks up merges per cell) scans the merges listed in one bucket, as before, plus one binary search per block level in use. Many merges still cost time and memory in proportion to their number; on read, `maxItems` counts one item per merge.
- **Measurement notes.** The first-draw figure at 100,000 cells includes JIT warm-up, since that size runs first. Ctrl+Down scans linearly: about 14 ms across 100,000 rows.


---

## 6. Zip codec

Internal. Not exported in 2.0, so its shape can still change; this is revisited when a real need appears (§12 Q10).

```ts
/** Compression only. The container format (headers, central directory, CRC-32) is in-house and not pluggable. */
interface ZipCodec {
  /** Raw DEFLATE (RFC 1951), no zlib/gzip wrapper. Input arrives in chunks. */
  deflateRaw(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, signal?: AbortSignalLike): Promise<Uint8Array>;
  /** Streams output; aborts with LIMIT_EXCEEDED as soon as maxOutputBytes or the ratio limit is passed. */
  inflateRaw(
    data: Uint8Array,
    limits: { maxOutputBytes: number; maxRatio: number },
    signal?: AbortSignalLike,
  ): AsyncIterable<Uint8Array>;
}
```

Default implementation: `new CompressionStream('deflate-raw')` and `new DecompressionStream('deflate-raw')`. Container details:

- **Writer:** zip method 8 (deflate) or 0 (store); CRC-32 computed in-house over the uncompressed bytes; sizes known before each local header, so no data descriptors; UTF-8 names (general-purpose flag bit 11). `[Content_Types].xml` is the first entry, by convention. No zip64: an archive over 4 GiB − 1 or over 65,535 entries throws `ZIP64_REQUIRED`, which no realistic workbook reaches.
- **Reader:** locates the end-of-central-directory record, then walks the central directory. Local headers are checked against it. It reads zip64 records (some tools write them for small files), supports methods 0 and 8 only (`ZIP_UNSUPPORTED_METHOD`), rejects the encryption flag (`ZIP_ENCRYPTED`) and duplicate entry names (`ZIP_INVALID`), and verifies each entry's CRC-32 (`ZIP_CRC_MISMATCH`).

What this choice implies for the API:

1. **Async only.** The compression streams have no synchronous form, so `toUint8Array`, `toBlob` and `read` return promises. There is no `writeSync`. A synchronous API could come later through an optional adapter that implements `ZipCodec` (for example on fflate), without changing the model.
2. **Runtime floor:** Node.js 22 or later (`engines: { "node": ">=22" }`), and browsers and workers that support `CompressionStream('deflate-raw')` (§9.3). Node has supported `deflate-raw` in its global `CompressionStream` since 21.2.0, so every Node 22 release has it. JSE-2 verified this on Node 22.0.0 and in CI. Other runtimes work if they have the API. The import itself never fails. The first call throws `ENVIRONMENT_UNSUPPORTED` with a clear message when the API is missing.
3. **Zero runtime dependencies**, and roughly native compression speed.
4. **Output size** depends on the platform's deflate implementation (zlib in Chromium and Node). Output can differ by a few bytes between runtimes; content is identical.

---

## 7. Errors and warnings

### 7.1 Classes

```ts
export class ExcelError extends Error {
  readonly code: ExcelErrorCode;
  readonly details?: Record<string, unknown>;   // e.g. { sheet, ref, limit, value }
  constructor(code: ExcelErrorCode, message: string, options?: { cause?: unknown; details?: Record<string, unknown> });
}
export class ValidationError extends ExcelError {}   // the model or options cannot be written
export class FormatError extends ExcelError {}       // the input is not a readable xlsx/csv
export class LimitError extends ExcelError {}        // a ReadLimits value was exceeded; details.limit names it
export class CsvError extends ExcelError {}          // malformed CSV in strict mode
export class EnvironmentError extends ExcelError {}  // a required platform API is missing

/** Works across ESM/CJS copies and realms; checks a brand, not the prototype chain. */
export function isExcelError(e: unknown): e is ExcelError;
```

Aborts are not `ExcelError`s: they reject with `signal.reason`, as `fetch` does.

### 7.2 Codes

| Code | Class | When |
|---|---|---|
| `NO_SHEETS` | Validation | Workbook has no sheets |
| `INVALID_SHEET_NAME` / `DUPLICATE_SHEET_NAME` | Validation | §3.3 |
| `INVALID_SHEET_PROPERTY` | Validation | A sheet property is out of range or of the wrong type: `colProps`, `rowProps`, default sizes, `view`, `print`, `state`; `details.path` names it |
| `INVALID_DEFINED_NAME` | Validation | A defined name breaks Excel's naming rules, is reserved (`_xlnm.`), is duplicated in its scope, or has an empty `ref` or a bad `sheet` |
| `INVALID_ACTIVE_SHEET` | Validation | Out of range, or the sheet is hidden |
| `INVALID_REF` | Validation | Malformed A1 reference or range |
| `OUT_OF_BOUNDS` | Validation | Row or column beyond the format limits |
| `INVALID_CELL` | Validation | `type` disagrees with `value`, or an unsupported value |
| `INVALID_NUMBER` | Validation | `NaN` or `±Infinity` |
| `INVALID_DATE` | Validation | Invalid or out-of-range `Date` (§3.4.1) |
| `STRING_TOO_LONG` | Validation | More than 32,767 characters in a cell |
| `INVALID_STYLE` | Validation | Bad colour string, unknown enum value, out-of-range number |
| `INVALID_NUMFMT` | Validation | Empty code, or an id outside 0..163 given as a number |
| `INVALID_HYPERLINK` | Validation | Scheme not in `hyperlinkSchemes` (e.g. `javascript:`), no scheme (a relative path), control characters, an empty target or location, or an invalid `hyperlinkSchemes` option |
| `OVERLAPPING_MERGE` | Validation | Two merges overlap |
| `INVALID_COLUMN` | Validation | `fromDataset`: no usable accessor, or a forbidden path segment |
| `TOO_MANY_STYLES` | Validation | More than 64,000 distinct cell formats, Excel's limit. A file with exactly 64,000 opens without repair *(confirmed in Excel for Mac, 2026-11-17)* |
| `INVALID_PROPERTY` | Validation | A document property is invalid: not a string, an invalid `Date`, a duplicate or empty custom property name, a custom property name with a character XML cannot store (since 2.8.0, `details: { index }`), a non-finite number |
| `ZIP64_REQUIRED` | Validation | §6 |
| `UNSUPPORTED_FORMAT` | Format | `.xls`/encrypted (CFB), `.xlsb`, `.ods`, and Strict OOXML if not mapped (§5.2); `details.format` says which |
| `NOT_XLSX` | Format | A zip without a workbook part |
| `ZIP_INVALID` / `ZIP_UNSUPPORTED_METHOD` / `ZIP_ENCRYPTED` / `ZIP_CRC_MISMATCH` | Format | §6 |
| `XML_MALFORMED` | Format | Not well-formed XML in a required part; from `inspect`, also an XML part in an encoding other than UTF-8 or UTF-16 (`details.encoding`) |
| `XML_DTD_FORBIDDEN` | Format | Any `<!DOCTYPE` (§8) |
| `CSV_BINARY_INPUT` | Format | `readCsv`/`importDataset` with `rejectBinary`: the text has a control character text files lack; `details: { offset, byteOffset?, codePoint, encoding? }` (§5.3, 2.5) |
| `CSV_INVALID_ENCODING` | Format | `readCsv`/`importDataset` with `encoding: 'auto'`: neither UTF-8 nor Windows-1252, or invalid after its BOM; `details: { encodings, byteOffset? }` (§5.3, 2.5). Also a warning code (below) |
| `SHEET_NOT_FOUND` | Validation | `importDataset`: the `sheet` name or index doesn't exist (§5.6) |
| `VALIDATION_FAILED` | Validation | Reserved for react-data-import: row validation stopped at an invalid row; `details.issues` |
| `LIMIT_EXCEEDED` | Limit | Any `ReadLimits` value, or `importDataset`'s `maxRows`; `details: { limit, value, max }` |
| `CSV_MALFORMED` | Csv | Strict mode only |
| `ENVIRONMENT_UNSUPPORTED` | Environment | No `CompressionStream`, no DOM for `/dom` |

### 7.3 Thrown or collected

- **Writer: throw.** Anything that cannot be written faithfully is a `ValidationError`, raised before any output. The writer has no warnings, so a file that comes out is the file that was asked for. Unknown fields are ignored (forward compatibility, §9).
- **Builders** (`fromDataset`, `fromTable`) coerce where the input is data rather than structure, and report through `onWarning` (`COERCION_FAILED`, `NON_FINITE_NUMBER`). Structural mistakes (bad column definitions, bad sheet names) throw.
- **Reader: throw** when the file cannot be read as a workbook (format, zip, required XML part malformed, DTD) or a limit is exceeded. **Collect** when one feature is damaged or unsupported and the rest of the workbook is still usable. Every code is listed under [Warning codes](#warning-codes) below.
- **CSV:** lenient by default (warnings `CSV_UNTERMINATED_QUOTE`, `CSV_STRAY_QUOTE`, `CSV_FIELD_COUNT`, `CSV_INVALID_ENCODING`); `mode: 'strict'` throws `CSV_MALFORMED` instead. `CSV_ROWS_TRUNCATED` (`maxRows` reached) is reported in both modes (§5.3).
- **Messages quote an excerpt of file text.** Where a warning or error message quotes text from the file (a cell reference, a shared-string index, a sheet name, a part or entry name, an element name), it quotes it in full up to 128 characters and otherwise as its first 64 characters, `…` and its length (since 2.3). The fields (`ref`, `sheet`, `part`, `details`) keep the full text. Messages are for people; match on `code` and the fields.

```ts
export interface ExcelWarning {
  code: ExcelWarningCode;              // one of the codes below
  message: string;
  part?: string;                       // zip part, e.g. 'xl/worksheets/sheet2.xml'
  sheet?: string;
  ref?: string;                        // cell or range
  partKind?: ExcelPartKind;            // MISSING_PART, BROKEN_OPTIONAL_PART, UNSUPPORTED_PART only
  parts?: string[];                    // UNSUPPORTED_PART 'unreferencedPart' / 'invalidPartName' (since 2.5), 'externalTarget' (since 2.6) only: every name, `part` is the first
  relationshipTypes?: string[];        // UNSUPPORTED_PART 'externalTarget' only (since 2.6): the first 16 distinct relationship types, excerpted
  dropped?: DroppedWarnings;           // WARNINGS_TRUNCATED only
}

// Kinds may be added in a minor release: a switch over ExcelPartKind needs a default branch.
export type ExcelPartKind =
  | 'worksheet' | 'sharedStrings' | 'styles' | 'theme'
  | 'coreProperties' | 'extendedProperties' | 'customProperties'
  // UNSUPPORTED_PART: the relationship kind of the part the model does not represent
  | 'drawing' | 'vmlDrawing' | 'comments' | 'threadedComment' | 'pivotTable' | 'pivotCacheDefinition'
  | 'table' | 'oleObject' | 'ctrlProp' | 'image' | 'vbaProject' | 'externalLink' | 'connections'
  | 'queryTable' | 'slicer' | 'slicerCache' | 'timeline' | 'chartsheet' | 'dialogsheet' | 'macrosheet'
  // UNSUPPORTED_PART, found by the package scan wherever they sit (since 2.5, §5.2)
  | 'activeX' | 'embeddedPackage' | 'customUI' | 'webExtension' | 'invalidPartName' | 'unreferencedPart'
  // UNSUPPORTED_PART, a relationship to a target outside the package (since 2.6, §5.2)
  | 'externalTarget';

export interface DroppedWarnings {
  total: number;                       // warnings not recorded
  dataLoss: number;                    // of those, data-loss warnings (beyond the first 100 of their code)
  byCode: Partial<Record<ExcelWarningCode, number>>;
}

/** True when the warning (or code) means data was lost; unknown codes give false. */
export function isDataLossWarning(warning: ExcelWarning | ExcelWarningCode): boolean;
// exported from javascript-excel, /read, /csv and /import
```

#### Warning codes

**Data loss** means a value was dropped, replaced, cut or decoded wrongly, or rows or parts are missing. The other codes are informational: the data is all there, perhaps in another form. `isDataLossWarning` answers from this table, which `src/warnings.ts` holds as `WARNING_DATA_LOSS` (a test keeps the two equal).

| Warning code | Data loss | Situation and recovery |
|---|---|---|
| `UNSUPPORTED_PART` | yes | Charts, drawings, pivots, comments, VBA, … are outside the model and not in the result; one warning per kind (so it cannot flood the list), `partKind` names it. Since 2.5 also ActiveX controls (`'activeX'`), embedded packages (`'embeddedPackage'`), ribbon customisations (`'customUI'`), Office web add-ins (`'webExtension'`), names and relationships OPC forbids (`'invalidPartName'`) and parts no relationship reaches (`'unreferencedPart'`), found anywhere in the package (§5.2, package scan); the last two are one warning each, with every name in `parts`. Since 2.6 also every relationship that is not a hyperlink and points, or may point, outside the package, such as a linked picture, whatever its kind (`'externalTarget'`, one warning, with every relationships part that holds one in `parts` and their types in `relationshipTypes`). The cell values are complete; filter by `partKind` to accept the kinds you do not need |
| `INVALID_STYLE_INDEX` | no | Cell refers to a missing `xf`; default style used. Declared for compatibility; 2.x leaves such a cell unstyled without a warning |
| `INVALID_SHARED_STRING` | yes | Index out of range; cell left empty |
| `CELL_OUT_OF_BOUNDS` / `INVALID_CELL_REF` | yes | Cell skipped |
| `DUPLICATE_CELL` | yes | Same cell twice; the last one wins, the earlier value is lost |
| `INVALID_DATE_SERIAL` | no | Date-formatted number that is not a valid date; returned as the stored number |
| `SHARED_FORMULA_UNRESOLVED` | yes | Shared formula that could not be shifted (a reference would leave the sheet, or no master with that `si` came before), or whose master is longer than Excel's 8,192-character formula limit, or whose shifted copy would be longer than `maxCellTextLength` (both since 2.4, in `read` only; the message says which, naming the master cell and its length or the copy's length); cached value only, the formula is lost (§12 Q6) |
| `MISSING_PART` | yes | A relationship points to a missing part; `partKind` says which: `'styles'` and `'theme'` (defaults used), `'sharedStrings'` (cells that use it are empty), `'worksheet'` (the sheet is empty) |
| `BROKEN_OPTIONAL_PART` | yes | Malformed XML in an optional part (`partKind`: `'theme'`, `'coreProperties'`, `'extendedProperties'`, `'customProperties'`); part skipped |
| `HYPERLINK_RANGE_REDUCED` | yes | §3.6; the link is kept on the range's top-left cell only, so the other cells of the range lose it |
| `SPLIT_PANE_IGNORED` | no | §3.6; the split is a view setting |
| `ROWS_TRUNCATED` | yes | `ReadOptions.maxRows` reached; later rows of that sheet not read (§5.2) |
| `COERCION_FAILED` | no | `fromDataset`, `fromTable`: a value that does not fit its type; kept as text |
| `NON_FINITE_NUMBER` | yes | `fromDataset`: `NaN` or `±Infinity`; the cell is left empty |
| `HYPERLINK_DROPPED` | yes | `fromTable`: a link whose scheme is not allowed is dropped; the cell keeps its text |
| `CSV_UNTERMINATED_QUOTE` | yes | An unclosed quote; the rest of the input became one field |
| `CSV_STRAY_QUOTE` | no | A quote in an unquoted field, or text after a closing quote; kept as text |
| `CSV_FIELD_COUNT` | no | A record whose field count differs from the first record's; kept as it is |
| `CSV_INVALID_ENCODING` | yes | Bytes not valid in the encoding; replaced with U+FFFD |
| `CSV_ROWS_TRUNCATED` | yes | `maxRows` reached; the rest of the input was not read |
| `WARNINGS_TRUNCATED` | no | The cap dropped warnings; `dropped` counts them. Never hides a kind of data loss (below) |

**The cap** (`ReadLimits.maxWarnings` for `read`, `maxWarnings` for `parseCsv` and `readCsv`; default 1,000). Until `maxWarnings` warnings are kept, every warning is kept, in the order found, exactly as in 2.0.0. After that, informational warnings are dropped, and a data-loss warning is still kept while fewer than 100 warnings of its code have been kept since the start of the read; beyond that it is dropped too. The first dropped warning adds one `WARNINGS_TRUNCATED` with `dropped: { total, dataLoss, byCode }`: `read` adds it where the first drop happens, as 2.0.0 did, and `parseCsv` and `readCsv` add it at the end, as 2.0.0 did. The counts are final in the returned `warnings`. `read` calls `onWarning` with it at the first drop: on the main thread that is the same object, updated until the read ends; through the worker client it is a copy taken at that moment (`total: 1`). So the list is bounded (at most `maxWarnings`, plus one, plus 100 per data-loss code), and every kind of data loss that occurred is in it at least once: `dropped.dataLoss` only counts more of a kind already listed. `importDataset` reads with the same rule, with `limits.maxWarnings` for both formats. Builders (`fromDataset`, `fromTable`) report through `onWarning` and are not capped.

**Past the cap, compared with 2.0.0.** For `read`, `WARNINGS_TRUNCATED` is no longer necessarily the last warning: data-loss warnings found after the first drop follow it, and `warnings.length` can exceed `maxWarnings + 1` by up to 100 per data-loss code. If nothing is actually dropped, there is no `WARNINGS_TRUNCATED` even when more than `maxWarnings` warnings come back. Example: a sheet with 50 invalid cell references read with `maxWarnings: 10` gave 11 warnings in 2.0.0 (10, then `WARNINGS_TRUNCATED`) and gives all 50 `INVALID_CELL_REF` now. For CSV, `WARNINGS_TRUNCATED` stays last; `CSV_UNTERMINATED_QUOTE` and `CSV_ROWS_TRUNCATED` past the cap now come before it instead of being dropped. `WARNINGS_TRUNCATED` stays at the first drop for `read`, rather than moving to the end, so that `onWarning` sees warnings in the same order as the returned list and a capped list keeps its 2.0.0 position; a consumer looks it up by `code`, not by position.

To refuse a file that lost data:

```ts
import { isDataLossWarning, read } from 'javascript-excel/read';

const { workbook, warnings } = await read(file);
// Accept parts you do not need (here VBA and drawings); refuse every other kind of data loss,
// including ActiveX controls, embedded files, customUI and unreferenced parts (since 2.5).
const ignored = new Set(['vbaProject', 'drawing', 'vmlDrawing']);
const lost = warnings.filter((w) => isDataLossWarning(w) && !(w.code === 'UNSUPPORTED_PART' && w.partKind && ignored.has(w.partKind)));
if (lost.length) throw new Error(`Refused: ${[...new Set(lost.map((w) => w.code))].join(', ')}`);
```

---

## 8. Security model

**Threat model.** The reader and CSV parser receive files from untrusted users, often in a browser tab or on a server handling uploads. An attacker controls every byte. The goals: no code execution, no reads or requests beyond the input, no prototype pollution, bounded memory and CPU (reading fails with `LimitError` instead of exhausting them), and no surprise for downstream apps (formula injection).

| Threat | Defence |
|---|---|
| **Zip bombs** (tiny file, huge output; many entries; nested archives) | `maxInputBytes`, `maxEntries`, `maxEntryBytes`, `maxTotalBytes`, `maxRatio` (§5.2). Sizes are counted on the actual inflated stream, never trusted from headers, and inflation stops the moment a limit is passed. Nested archives are never opened. |
| **Zip structure tricks** (overlapping entries, local and central headers disagreeing, duplicate names) | Central directory is authoritative, local headers must agree, duplicates throw `ZIP_INVALID`. Entry names are opaque `Map` keys and never touch a file system, so path traversal does not apply. |
| **XXE and entity expansion** ("billion laughs") | The tokenizer rejects any `<!DOCTYPE` (`XML_DTD_FORBIDDEN`). Only the five predefined entities and numeric character references are decoded; references to invalid code points are errors. No external resource is ever fetched. |
| **Deep nesting** | `maxXmlDepth`. The tokenizer is iterative, never recursive. |
| **Huge tags** (one enormous attribute value, comment or CDATA section) | `maxXmlTokenLength`, checked while the token is read. An unfinished token is collected chunk by chunk and only each new chunk is searched for its end, so reading stays linear however the inflated chunks fall. |
| **Huge text** (one enormous shared string, inline string, `<v>`, formula, header, defined name or document property) | `maxCellTextLength` bounds each such text, counted while it streams in (attribute text is bounded by `maxXmlTokenLength`). Warning, error and `importDataset` issue messages quote at most 128 characters of any file text (longer text as a 64-character excerpt and its length), and `maxIssues` bounds the number of issues. So one text, each message and the issue list are bounded. What is **not** bounded by these alone is work and memory multiplied by references: one long shared string used by many cells (each cell is converted and checked in `importDataset`), long header titles that become the key of every data row, and the copies a worker transfer makes. Those are bounded only by the product of limits (for example `maxCells` × `maxCellTextLength`). See the server guidance below. **Shared formulas** (since 2.4): a master longer than 8,192 characters is not expanded (`SHARED_FORMULA_UNRESOLVED`); the master is scanned once and each shifted copy costs its own length, built once as a flat string; a copy longer than `maxCellTextLength` is not built (the cell keeps its cached value, with the same warning); `importDataset` shifts none. Before 2.4 a 3 KB file with a 1,048,576-character master shared by 100 cells took 15 s and 3.1 GB, with 1,000 cells it ran out of memory. What remains is the total: `read` with formulas returns one string per cell that shares a formula, so the formula text it returns grows with the number of such cells times their length (10,000 × 90 cells sharing a 999-character formula: 900 million characters, about 11 s and 1.2 GB), bounded by `maxCells` × min(`maxCellTextLength`, about 5 × 8,192). The measured worst case: a 273 KB file with 100,000 cells sharing an 8,192-character master from the sheet's bottom-right corner gives 3.0 billion characters, 22 s and 3.4 GB; `formulas: false` avoids it. A total budget for built formula text is a separate ticket. |
| **Wide sheets** (a title in every column to `XFD` over many short rows: few cells, but a field per column in every dataset row) | `maxColumns` (§5.2) bounds the width of each sheet read and the fields of a CSV record, while reading; its default is Excel's own 16,384 columns, so set it low for untrusted input. `importDataset` counts the empty fields it pads rows with (a column where a row has no cell, or a cell with neither value nor formula, such as one that only carries a hyperlink) against `maxCells`, while the dataset is built and before any row is built (§5.6), so rows × columns cannot exceed the sheet's cells plus `maxCells`. That is bounded, not small: the worst case under the default limits, about 610 rows × 16,384 columns, imports in about 3.1 s and 1.13 GB (measured in review), so servers should set `maxColumns`. The public `toDataset` is not bounded by this count: when calling it on an untrusted sheet, set `maxColumns` (and `maxCells`) on the `read`. |
| **Memory exhaustion by content** | `maxCells` (cells), `maxItems` (column and row properties, merges, hyperlinks, selections, defined names, style records, custom properties and rich-text runs), both across all sheets, so sheet entries sharing one part cannot multiply what is built; `maxTotalBytes` counts every read of a part; `maxSharedStrings`, `maxWarnings`; sheets are streamed (§5.2). |
| **Long lists that cost quadratic time** (a workbook declaring tens of thousands of sheets, a sheet with as many hyperlinks and relationships, `<col>` elements that each span every column) | `maxSheets` bounds the sheet list. Relationships are looked up by id in a map built once, and overlapping `<col>` ranges are applied so each column is written once per batch, so every list costs time linear in its length. The signal is consulted during every long phase, with the exceptions and bounds listed in §5.2 (Yielding). |
| **Prototype pollution** | Nothing read from a file becomes an object key. Lookups (styles, shared strings, relationships, defined names, custom properties) use `Map` or arrays. The only API that builds objects keyed by file content, `toDataset`, returns null-prototype objects (§4.3). `fromDataset` path accessors reject `__proto__`, `prototype` and `constructor`. |
| **Formula execution** | Formulas are never evaluated; they come back as text. |
| **Formula injection into CSV** | Guard on by default (§5.3). |
| **Binary or oversized files uploaded as CSV** (an image, PDF or archive renamed `.csv`; a huge upload) | Opt-in, because 2.4 read such bytes as text and some real CSV contains odd controls: `rejectBinary` refuses decoded text with a control character text files lack (`CSV_BINARY_INPUT`, at the first one, linear), `encoding: 'auto'` accepts only UTF-8, UTF-16 with a BOM or strict Windows-1252 (`CSV_INVALID_ENCODING`), and `maxInputBytes` refuses large input, a `Blob` before it is read. `keepRows: false` checks a file without holding its rows (§5.3). |
| **Malicious hyperlinks** | The writer allows only `http`, `https` and `mailto` by default, and rejects `javascript:`, `data:`, `vbscript:` and anything else not listed. The reader returns targets verbatim (it cannot know the consumer's policy): apps that render them, such as the viewer, must check the scheme. |
| **External references** | External links, OLE objects, DDE and data connections are not read or followed. The reader resolves relationships only within the package. |
| **Active, embedded and hidden content** (a file that is harmless to this reader but carries something for whoever opens it next in Excel) | Never run, opened or inflated, and reported so an app can refuse the file (since 2.5): the package scan (§5.2) walks the whole relationship graph and reports ActiveX controls (`'activeX'`), embedded files (`'embeddedPackage'`), ribbon customisations with callbacks (`'customUI'`), Office web add-ins (`'webExtension'`), OLE objects, VBA (with attached toolbars), Excel 4 macro sheets, external links, data connections and query tables wherever they sit, including under drawings and on sheets not read, by relationship type (case-insensitively) and by content type, and any part no relationship reaches (`'unreferencedPart'`), such as a `vbaProject.bin` or an executable placed in the zip without a relationship. Part names are compared in OPC canonical form, decoded once on both sides; two entries with equivalent names throw `ZIP_INVALID`, and names and relationships OPC forbids (encoded separators or dot segments, a trailing dot, a target naming package metadata, a relationship without `Id` or `Target`, a target or PartName over 196,605 characters) are reported as `'invalidPartName'`, with the target followed under both readings and every relationships part in the zip classified, so percent-encoding can neither hide a part nor make one entry stand for another. Nothing is exempt by name, Office's `[trash]/` folder included (§5.2). Decoding names is one linear pass, targets and PartNames over 196,605 characters are not resolved or decoded at all, and the signal is consulted for every zip entry while names are indexed. The scan reads relationships parts only, within the zip and XML limits. To refuse such files, check `warnings` for `UNSUPPORTED_PART` with these `partKind`s. |
| **Content fetched from outside the file** (a linked picture or another relationship with `TargetMode="External"`: a tracking beacon when the file is opened, or, through a UNC or `file:` target, the user's NTLM credentials sent to the attacker's host) | Never fetched or resolved by this library, and reported so an app can refuse the file (since 2.6), failing closed: every relationship in any relationships part of the package that is not a hyperlink and is external, whatever its kind (a linked OLE object or an external link's path gets `'externalTarget'` next to `'oleObject'` or `'externalLink'`), or that another program might read as external (a `TargetMode` other than `Internal` or `External`, a duplicate or prefixed `TargetMode`, an internal target with a URI scheme, `//` or a backslash), gives one `UNSUPPORTED_PART` warning with `partKind: 'externalTarget'`, with the relationships parts in `parts` and the types in `relationshipTypes` (bounded; no target text). `inspect` reports it the same. Hyperlinks are not reported: the reader returns their targets verbatim (see **Malicious hyperlinks**). To refuse such files, check for this `partKind` (§5.2). |
| **Hostile relationships parts** | Since 2.5 the scan parses every relationships part in the zip: those of reached parts, also of sheets left out by `sheets` and of nested parts (drawings, tables, …), and those whose owner nothing reaches (orphans, in any percent-encoded spelling of `_rels` or `.rels`). A DTD in any of them throws `XML_DTD_FORBIDDEN`, and one past an XML or zip limit (for example deeper than `maxXmlDepth`) throws `LIMIT_EXCEEDED`, as for any part the reader parses; 2.4.0 never opened those parts and read such a file. Since 2.5, two zip entries with equivalent part names (equal after percent-decoding and case folding) throw `ZIP_INVALID`; 2.4.0 threw only for names that differ in case. A relationships part that is only malformed XML does not throw: it and the parts only it reaches are reported as unreferenced. |
| **ReDoS** | Hot paths (A1 parsing, number detection, CSV) use hand-written scanners or linear regexes with no nested quantifiers. Format codes are bounded by part size. |
| **Encrypted, legacy and macro content** | CFB containers (`.xls`, encrypted OOXML) throw `UNSUPPORTED_FORMAT`; VBA parts are dropped, never executed, and reported as `'vbaProject'` (or `'unreferencedPart'` when no relationship reaches them). |
| **Checking an upload without reading it** | `inspect` (§5.2.1) refuses every file `read` refuses under the same limits, with the same error (two documented exceptions there: its own `maxItems` records, and `maxTotalTextLength`, which only a read charges), and returns the part kinds `read` reports (VBA, macro sheets, external links, connections, OLE objects, ActiveX controls, embedded packages, customUI, web extensions, unreferenced parts, invalid part names, …), without building cells. It also inflates every part `read` leaves unopened, searches the bytes of each for `<!DOCTYPE` (ASCII-compatible, UTF-16 and UTF-32 forms, whatever the part's name or type, with the false positives listed there), and refuses XML parts whose byte order mark, first bytes or complete declaration show an encoding other than UTF-8 or UTF-16. Set `maxItems` with it: the styles table, defined names and (with a small `maxCellTextLength`) shared-formula reference records are held. |

**Server guidance for untrusted uploads.** The defaults are sized for real workbooks in a browser tab. A server that reads files from strangers should tighten them and isolate the work:

- `limits: { maxCellTextLength: 32_767 }` (Excel's own cell limit) or lower where cells are known to be short;
- `limits: { maxColumns: 256 }` or the widest sheet the app accepts (the default is Excel's 16,384 columns); the same option limits CSV records in `importDataset`, and `parseCsv`/`readCsv` take `maxColumns` directly;
- `maxCells` at most 1,000,000 and `maxRows` (or `importDataset`'s `maxRows`/`preview`) to what the app accepts;
- `limits: { maxItems: … }` well below its default of 10,000,000 (for example 1,000,000): hyperlink cells are built by the read before the dataset count can refuse them (measured: 5.1 million hyperlink cells in an 11.4 MB file reached about 1.7 GB before the refusal);
- `maxIssues` around 1,000 for `importDataset`;
- for CSV uploads, `encoding: 'auto'`, `rejectBinary: true` and `maxInputBytes` on `readCsv` (`limits.maxInputBytes` for `importDataset`, which applies it to CSV only when given); `keepRows: false` to check a file without keeping its rows. With `importDataset`, also pass `format: 'csv'` when only CSV is accepted: with format detection a zip or xlsx input is read as a workbook and does not go through `rejectBinary`. `rejectBinary` means "decodes to text"; it does not judge HTML, script or polyglot content;
- `formulas: false` on `read` when the formula text is not needed: cells that share a formula then cost no more than other cells (`importDataset` already reads them so);
- `maxEntryBytes` 64 MiB and `maxTotalBytes` 128 MiB;
- to accept or refuse an upload without reading it into the model, `inspect` with the same limits (§5.2.1), including `maxItems` (for example 100,000), which bounds the styles and defined names it holds and the shared-formula masters and reference records it keeps;
- run imports of untrusted files in a worker thread with a memory limit (`resourceLimits` in Node) and a wall-clock timeout that terminates it. An `AbortSignal` is consulted between steps, but it cannot interrupt a synchronous step such as the conversion of a read sheet into a dataset.

Writer-side hygiene: all text and attributes are XML-escaped, and invalid XML characters are encoded (§3.4). A string that starts with `=` is text, never a formula. Sheet names and defined names are validated, and sheet names are quoted correctly in generated references (`'It''s'!A1`).

The limits are on by default. Raising them is an explicit `limits` option, and the README will say to keep them when the input is untrusted.

---

## 9. Versioning, compatibility, runtime support

### 9.1 Versioning

- Semantic Versioning. 2.0.0 is a breaking rewrite of 1.0.3. Prereleases ship on the `next` dist-tag: `2.0.0-alpha.1` to `2.0.0-alpha.7` while the API was still changing, then `2.0.0-beta.0` and `2.0.0-beta.1`, with the 2.0.0 feature set complete and only fixes. `2.0.0` is on `latest`; later prereleases (for example of 2.1) ship on `next`.
- **Public API:** the exports of the five entry points, their TypeScript types, the error codes and warning codes, and the behaviour documented here. `ZipCodec` and everything not exported are internal.
- **Breaking (major):** removing or renaming an export, option or code; a narrower accepted input type; a different default that changes output (for example the injection guard or `dateZone`); dropping a runtime from §9.3; required fields added to input types.
- **Not breaking (minor):** new exports, options and optional model fields; the reader populating new optional fields (consumers must tolerate unknown fields); new warning codes; new error codes for inputs that were previously undefined behaviour.
- **Patch:** bug fixes, including output that Excel had to repair.
- Read-limit defaults may be tuned in minors, but only upward (more permissive) when backed by measurements. Making them stricter is a major.
- Deprecations are announced in a minor with a runtime-free JSDoc `@deprecated` and removed in the next major.

### 9.2 Compatibility of files

- Writes ECMA-376 transitional SpreadsheetML meant to open without repair in Excel (Windows and Mac, current), LibreOffice Calc, Apple Numbers and Google Sheets. Checked so far: every conformance file in Excel for Mac (by hand, 2026-11-17) and in LibreOffice Calc (in CI). Excel for Windows, Numbers and Google Sheets `[to verify: not checked by hand yet]`.
- Reads files produced by those four plus common generators. Tested today: files written by openpyxl and LibreOffice (reader fixtures) and the corpus re-saved by LibreOffice. Files saved by Excel, Numbers and Google Sheets `[to verify: no reader fixtures from those apps yet]`. Other generators (SheetJS, ExcelJS, Apache POI) `[to verify with fixtures]`. The cross-checks, and why openpyxl replaced the planned SheetJS comparison, are in [conformance.md](conformance.md#automated-cross-checks).

### 9.3 Runtime support matrix

| Runtime | Support | Basis |
|---|---|---|
| Node.js 22, 24 | Supported, tested in CI | `engines: { "node": ">=22" }` |
| Node.js 20 and older | Not supported | Node 20 reached end of life on 2026-04-30 |
| Chrome, Edge | 103+ (`CompressionStream('deflate-raw')`) | MDN browser-compat-data (no browser job in CI yet) |
| Firefox | 113+ | MDN browser-compat-data (no browser job in CI yet) |
| Safari (macOS, iOS) | 16.4+ | MDN browser-compat-data (no browser job in CI yet) |
| Web Workers | Same versions as their browser | |
| Deno, Bun, Cloudflare Workers | Expected to work, untested | Same web APIs |
| TypeScript (consumers) | 5.0+, `moduleResolution` `node16`, `nodenext` or `bundler` | Types are built with TypeScript 7; CI job `Consumer TS` |
| Bundlers | Vite, webpack 5, Next.js (App Router, SSR), esbuild, Rollup | `exports` map, `sideEffects: false`, no import-time globals |

The floor is set by `deflate-raw` support in `CompressionStream`/`DecompressionStream`. For Node it is fixed at 22 (decided). The browser versions above are the earliest with `deflate-raw` in both `CompressionStream` and `DecompressionStream`, according to MDN browser-compat-data 8.1.9 (checked 2026-11-16 in JSE-2).

**TypeScript.** The library is compiled, and its `.d.ts` files generated, with TypeScript 7. The declarations in this document use only long-established type-system features: interfaces, union and literal types, generics with defaults, `Readonly`/`Record`/`Pick`/`Partial`, and classes. There are no `enum`s, no `namespace`s, no `declare global` and no ambient module augmentation. Nothing depends on compiler options or syntax that TypeScript 7 removed, which concern how code is compiled, not what declarations may contain. Consumers must resolve the package `exports` map, so their `moduleResolution` must be `node16`, `nodenext` or `bundler`. The oldest TypeScript version that can consume the published types is **5.0**, the first release with `moduleResolution: bundler`. 4.7–4.9 handle `node16`/`nodenext` but not `bundler`. The CI job `Consumer TS` enforces this floor: it type-checks a consumer fixture against the packed tarball with every TypeScript minor from 5.0 to 7.0, under all three modes, with `skipLibCheck` off. If a declaration ever needs a newer compiler, that job fails, and either the floor moves up (README and this table) or the declaration changes. There is no `typesVersions` fallback: it would only serve `moduleResolution: node` (node10), which cannot resolve the `exports` subpaths the code itself is loaded from.

---

## 10. Worked examples

### 10.1 Vanilla (browser)

```ts
import { fromDataset, toBlob, borderAll } from 'javascript-excel';
import { download } from 'javascript-excel/dom';

const sheet = fromDataset(
  {
    columns: [
      { title: 'Name', key: 'name', width: 'auto' },
      { title: 'Joined', key: 'joined', type: 'date', numFmt: 'yyyy-mm-dd' },
      {
        title: 'Sales',
        children: [
          { title: 'Q1', path: 'sales.q1', numFmt: '#,##0.00', total: 'sum' },
          { title: 'Q2', path: 'sales.q2', numFmt: '#,##0.00', total: 'sum' },
        ],
      },
    ],
    data: [
      { name: 'Ada', joined: new Date(2024, 0, 15), sales: { q1: 1200.5, q2: 980 } },
      { name: 'Grace', joined: new Date(2023, 5, 1), sales: { q1: 860, q2: 1430.25 } },
    ],
  },
  {
    name: 'People',
    freezeHeader: true,
    autoFilter: true,
    headerStyle: { font: { bold: true, color: 'FFFFFF' }, fill: '305496', border: borderAll({ style: 'thin' }) },
    totals: { label: 'Total', style: { font: { bold: true } } },
  },
);

const blob = await toBlob({ sheets: [sheet], properties: { title: 'People' } });
download(blob, 'people.xlsx');
```

Exporting an HTML table:

```ts
import { toBlob } from 'javascript-excel';
import { fromTable, download } from 'javascript-excel/dom';

const sheet = fromTable(document.querySelector('table')!, { styles: 'computed', freezeHeader: true });
download(await toBlob({ sheets: [sheet] }), 'report.xlsx');
```

### 10.2 React

The engine works directly in React. react-data-export 1.0 will wrap exactly this as `exportDataset()`, `useExcelExport()` and `<ExcelExport>`, so most apps should use it rather than the code below.

```tsx
import { fromDataset, toBlob } from 'javascript-excel';
import { download } from 'javascript-excel/dom';

export function ExportButton({ rows }: { rows: Array<{ id: number; email: string }> }) {
  const onClick = async () => {
    const sheet = fromDataset({ columns: [{ title: 'ID', key: 'id' }, { title: 'Email', key: 'email' }], data: rows });
    download(await toBlob({ sheets: [sheet] }), 'users.xlsx');
  };
  return <button onClick={onClick}>Export</button>;
}
```

Nothing in `javascript-excel` touches the DOM at import, so this component renders on the server unchanged; `download` only runs in the click handler.

### 10.3 Vue 3

```vue
<script setup lang="ts">
import { fromDataset } from 'javascript-excel';
import { toCsvBlob } from 'javascript-excel/csv';
import { download } from 'javascript-excel/dom';

const props = defineProps<{ orders: Array<{ id: string; total: number; placed: Date }> }>();

function exportCsv() {
  const sheet = fromDataset({
    columns: [{ title: 'Order', key: 'id' }, { title: 'Total', key: 'total' }, { title: 'Placed', key: 'placed' }],
    data: props.orders,
  });
  download(toCsvBlob(sheet, { delimiter: ';' }), 'orders.csv'); // BOM on, injection guard on
}
</script>

<template><button @click="exportCsv">Export CSV</button></template>
```

### 10.4 Node

```ts
import { readFile, writeFile } from 'node:fs/promises';
import { toUint8Array } from 'javascript-excel';
import { read } from 'javascript-excel/read';

// Write
const bytes = await toUint8Array({
  sheets: [{
    name: 'Report',
    rows: [
      ['Item', 'Qty', 'Price', 'Line total'],
      ['Pens', 10, 1.5, { formula: 'B2*C2', value: 15 }],
      ['Pads', 4, 3.25, { formula: 'B3*C3', value: 13 }],
    ],
    colProps: [{ width: 20 }],
    view: { freeze: { rows: 1 } },
  }],
  properties: { creator: 'billing-service', created: new Date(), modified: new Date() },
}, { dateZone: 'utc' });
await writeFile('report.xlsx', bytes);

// Read an untrusted upload
const { workbook, warnings } = await read(await readFile('upload.xlsx'), {
  sheets: [0],
  styles: false,
  dateZone: 'utc',
  limits: { maxCells: 1_000_000 },
});
const first = workbook.sheets[0];
for (const row of first.rows) {
  // row?.[c] is a Cell: { type, value, formula?, style? }
}
if (warnings.length) console.warn(warnings);
```

### 10.5 Worker with progress and cancel

```ts
import { createWorkerClient } from 'javascript-excel/worker';

const client = createWorkerClient(new Worker(new URL('./excel.worker.ts', import.meta.url), { type: 'module' }));
const controller = new AbortController();
cancelButton.onclick = () => controller.abort();

const bytes = await client.write(workbook, {
  signal: controller.signal,
  onProgress: ({ ratio }) => (progressBar.value = ratio),
});
```

---

## 11. Appendix: OOXML reference tables

### 11.1 Format limits used by validation

| Limit | Value | Source |
|---|---|---|
| Rows per sheet | 1,048,576 | Excel specifications and limits |
| Columns per sheet | 16,384 (A..XFD) | Excel specifications and limits |
| Characters in a cell | 32,767 | Excel specifications and limits |
| Sheet name length | 31 | Excel UI; §3.3 |
| Column width | 255 characters | Excel specifications and limits |
| Row height | 409 points | Excel specifications and limits |
| Unique cell formats | 64,000 | Excel specifications and limits; a file with 64,000 opens without repair *(confirmed in Excel for Mac, 2026-11-17)* |
| Formula length | 8,192 characters | Excel specifications and limits |
| Zoom | 10–400 % | `CT_SheetView/@zoomScale` |

### 11.2 Built-in number formats (ECMA-376 §18.8.30)

Ids defined by the spec. Ids 14–17 and 22 render according to the user's locale in Excel even though the spec lists these codes. For 37–40 and 47 the table has the codes Excel itself uses *(confirmed in Excel for Mac, 2026-11-17; conformance.md, 10-number-formats)*. ECMA-376 lists `#,##0 ;(#,##0)`, `#,##0 ;[Red](#,##0)`, `#,##0.00;(#,##0.00)`, `#,##0.00;[Red](#,##0.00)` and `mmss.0` for them. `BUILTIN_NUM_FMTS` and `formatValue` use Excel's codes from 2.0.0-beta.1. The writer writes only the id for a built-in format, so files are unaffected.

| Id | Code | Id | Code |
|---|---|---|---|
| 0 | `General` | 18 | `h:mm AM/PM` |
| 1 | `0` | 19 | `h:mm:ss AM/PM` |
| 2 | `0.00` | 20 | `h:mm` |
| 3 | `#,##0` | 21 | `h:mm:ss` |
| 4 | `#,##0.00` | 22 | `m/d/yy h:mm` |
| 9 | `0%` | 37 | `#,##0_);(#,##0)` |
| 10 | `0.00%` | 38 | `#,##0_);[Red](#,##0)` |
| 11 | `0.00E+00` | 39 | `#,##0.00_);(#,##0.00)` |
| 12 | `# ?/?` | 40 | `#,##0.00_);[Red](#,##0.00)` |
| 13 | `# ??/??` | 45 | `mm:ss` |
| 14 | `mm-dd-yy` | 46 | `[h]:mm:ss` |
| 15 | `d-mmm-yy` | 47 | `mm:ss.0` |
| 16 | `d-mmm` | 48 | `##0.0E+0` |
| 17 | `mmm-yy` | 49 | `@` |

Ids 5–8, 23–36, 41–44 and 50–163 are not in this table: they are reserved or locale-specific (currency, accounting, East Asian dates). The writer accepts them as numbers, but their rendering depends on the user's Excel locale. Prefer custom codes.

### 11.3 Mapping from xlsx-style keys

The style model keeps the familiar shape (`font`, `fill`, `border`, `alignment`, `numFmt`) but renames a few keys. The react-data-export migration guide will carry this table.

| xlsx-style / react-data-export 0.x | javascript-excel 2.0 |
|---|---|
| `font.sz` | `font.size` |
| `font.color: { rgb: 'FFFF0000' }` | `font.color: 'FF0000'`, or `{ rgb: 'FFFF0000' }` |
| `fill: { patternType: 'solid', fgColor: { rgb } }` | `fill: 'RRGGBB'`, or `{ pattern: 'solid', fgColor }` |
| `alignment.textRotation: 135` | `alignment.rotation: -45` |
| `alignment.readingOrder: 2` | `alignment.readingOrder: 'rtl'` |
| `border: { top: { style, color } }` | same; plus `'double'`, which the 0.x types lacked |
| `numFmt: '0.00%'` | same (string = custom code); numbers are built-in ids |
| `color.theme: { theme, tint }` | `{ theme: number, tint?: number }` |

---

## 12. Design decisions

These were the open questions of the review. Each one is decided, and the sections above state the outcome as the design. The numbering is kept stable so references such as "§12 Q6" stay valid.

**Q1. Node floor.** Decided (2026-11-15): **Node ≥ 22**. `engines: { "node": ">=22" }`, CI on 22 and 24 (§6, §9.3). Kept here so the question numbers stay stable.

**Q2. Date time zone default.** Decided (2026-11-16): `'local'` by default everywhere, with `dateZone: 'utc'` available on every read, write and CSV call. A `new Date(2024, 0, 15)` built in the browser shows as 15 Jan in Excel, and read-then-write round-trips in the same zone. Servers running in UTC behave the same either way.

**Q3. Plain-data model vs classes.** Decided (2026-11-16): plain data plus free functions (§3.1). The model can cross `postMessage`, and stays tree-shakable and serialisable. A fluent wrapper may come later as a separate entry if users ask for it.

**Q4. Style inheritance on write.** Decided (2026-11-16): the writer deep-merges `defaultStyle`, then column, then row, then cell into each cell's style (§3.5.7). That is what users mean by "make column B bold", and `fromDataset` relies on it.

**Q5. Number format strings.** Decided (2026-11-16): strings are never mapped to built-in ids, except `'General'` to id 0 (§3.5.5). A string always renders literally, and a number always means the built-in, locale-aware format.

**Q6. Shared formulas.** Decided (2026-11-16), implemented in JSE-6: JSE-6 builds a small A1 reference shifter that handles relative refs, `$` anchors, ranges and sheet-qualified refs, and leaves structured references and R1C1 alone. When a formula cannot be shifted safely, the cell carries the cached value only, with warning `SHARED_FORMULA_UNRESOLVED` (§3.4.2, §7.3). JSE-62 (2.4) bounded the cost: the master is scanned once into its text between references and the references, each cell that shares it costs its references plus its own length, whether its references stay on the sheet is known in constant time, a master over 8,192 characters is not expanded, a copy longer than `maxCellTextLength` is not built (the cell keeps its cached value with the warning instead of failing the read), and `importDataset` keeps the master's text instead of shifting it. Formula text is still built eagerly for every cell: a lazily translated `formula` (an accessor) was considered and left out, because a cell would no longer be plain data (property descriptors change, libraries that copy descriptors or turn getters into computed values behave differently) and a worker transfer or `JSON.stringify` would build every copy anyway.

**Q7. `read()` return shape.** Decided (2026-11-16): `read()` returns `{ workbook, warnings }` (§5.2). Warnings stay visible without polluting the model, and `onWarning` is there for streaming UIs.

**Q8. Shared, frozen style objects in reader output.** Decided (2026-11-16): cells with the same `xf` share one `Object.freeze`d `Style` (§3.5.7). That is cheap on memory and fast to compare. The docs say to copy before editing.

**Q9. ISO/IEC 29500 Strict files.** Decided (2026-11-16): the reader reads them by namespace mapping if JSE-6 finds that cheap. JSE-6 found it free: the tokenizer ignores namespace prefixes and relationship types are matched by their last segment, so Strict files read with no extra code (§5.2). The writer writes transitional only.

**Q10. Public `ZipCodec`.** Decided (2026-11-16): internal in 2.0, so its shape can still change (§6). It is revisited with the first real request, for example a synchronous fflate path.

**Q11. `_xlfn.` prefixes.** Decided (2026-11-16): 2.0 writes and reads formula text verbatim, and the docs explain the prefix (§3.4.2). A 2.x minor adds opt-in auto-prefixing for post-2007 functions, plus a reader option that strips the prefixes for display.

**Q12. CSV BOM default.** Decided (2026-11-16): `bom: true` for `toCsvBlob`, because that file goes to Excel, which needs the BOM to detect UTF-8. `bom: false` for `toCsv`, which returns a string for the program to use (§5.3).

**Q13. `toDataset` in 2.0.** Decided (2026-11-16): 2.0 ships the minimal version in §4.3: a fixed header row, deduplicated keys and null-prototype rows. Header auto-detection, multi-row header flattening, column mapping and type inference follow with react-data-import, and live in the engine. They shipped in JSE-19 as `javascript-excel/import` (§5.6), as decided in react-data-import's API design (2026-11-16).

**Q14. Number-format rendering.** Decided (2026-11-16): `javascript-excel/format` (§5.7) ships in 2.0, from 2.0.0-alpha.3. It was first planned for a 2.x minor; react-xlsx-viewer's design needs it for its 1.0, and Afzal moved it into 2.0 together with `/import`. `autoWidth` still measures `cellText()`, not formatted text.

**Q15. Worker packaging.** Decided (2026-11-16): the app writes a two-line worker file (§5.5). Every major bundler handles `new Worker(new URL(...))` in app code. Node `worker_threads` support may come later.

**Q16. Hyperlink scheme allowlist.** Decided (2026-11-16): by default the writer allows `http`, `https` and `mailto`, configurable through `hyperlinkSchemes` (§5.1, §8). `fromTable` uses the same list.

**Q17. `fullCalcOnLoad` default.** Decided (2026-11-16): `'auto'`. The writer sets it only when some formula has no cached value (§3.4.2), so files that carry every cached value open without a forced recalculation.

**Q18. `key` vs `path` in column definitions.** Decided (2026-11-16): separate fields, with `key` read literally and `path` for nested data (§4.3). react-data-export may still accept a single field and map it.

**Q19. Invalid sheet names in builders.** Decided (2026-11-16): `fromDataset` and `fromTable` throw `INVALID_SHEET_NAME`, like the core. `sanitizeSheetName()` is exported for callers that take names from user data (§4.6).

---

## 13. Roadmap beyond 2.0

**End goal:** read, write and view every kind of Excel and CSV file. 2.0 is the first phase. Later phases add the following, and the version that delivers each is the plan as of 2026-11-16, not a commitment.

| Phase | Adds |
|---|---|
| 2.0 | xlsx read and write (cells, styles, sheet features), CSV/TSV read and write, HTML table input |
| 2.x | `.xlsm` / `.xltx` / `.xltm` read and write-back with their extra parts preserved; preservation of unknown parts for lossless round trips; comments and notes; data validation; conditional formatting; images (read and write) |
| 3.x | formula parser and evaluator (`javascript-excel/formula`), charts and drawings (read, plus their part of the render model, §5.8) |
| 4.x | legacy `.xls` (BIFF8) read, then write; `.xlsb` read; encrypted files (password, ECMA-376 agile encryption) |

The 2.x row is designed in [design/2x.md](design/2x.md) (decided 2026-11-16: phases 2.1–2.5, dependency order, and what each phase will not do).

### Guardrails for 2.0's design

These follow from the roadmap and apply to every 2.0 change.

- **The model grows by optional fields.** The writer ignores fields it does not know (§3.1, §9.1), so later phases add optional fields to `Workbook`, `Sheet` and `Cell` in minor releases. Expected additions include sheet-level comments, data validations, conditional formats, drawings and images, and Excel tables, and workbook-level preserved parts. Their names and shapes are designed in the phase that adds them; until then no 2.0 field may use those meanings.
- **The writer's part list is open.** Parts register their content types and relationships with an internal package registry (`[Content_Types].xml` defaults and overrides, `_rels/.rels`, `workbook.xml.rels`, and a relationships builder per sheet that hyperlinks already use). A new part, such as `xl/comments1.xml`, a drawing or an image, adds itself without changing the existing ones.
- **Format detection is a table.** `detectFormat` (§5.2) identifies each container and format separately, and `UNSUPPORTED_FORMAT` names the format in `details.format`. Adding a reader for `.xls` or `.xlsb` later means adding a table entry and a reader, not removing a wall.
- **The reader can keep what it does not model.** Its part handling is designed so that a later phase can carry unmodelled parts through to the writer for lossless write-back.
- **Formula text is always preserved**, verbatim with its cached value (§3.4.2), so evaluation can come later without a model change.
- **Unions may widen in later phases.** For example, `ErrorCode` may gain newer Excel errors such as `#SPILL!` once the writer can write them (§3.4). Code that switches over model unions should keep a default branch.

