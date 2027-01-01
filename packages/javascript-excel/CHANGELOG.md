# javascript-excel

## 2.8.0

### Minor Changes

- 0bd858e: `read`: the criteria stored with a sheet's autofilter are now read into a new optional property, `sheet.autoFilterState`, so an application can show which columns are filtered, with what, and the stored sort. Each filtered column has one entry with its sheet column (`col`, 0 = A) and its criterion: a list of values with blanks and year, month or day groups (`"values"`), one or two comparisons (`"custom"`), top or bottom N items or percent (`"top10"`), or a dynamic filter such as `"today"` or `"aboveAverage"` (`"dynamic"`). Colour and icon filters, and any criterion outside these forms, are reported as `{ col, kind: "other" }` (the column is filtered, its criteria are not modelled), never as a partial list. `sort` lists the stored sort conditions, in priority order, with `descending`. New exported types: `AutoFilterState` and `AutoFilterColumn`.
  
  Behaviour change: a workbook that stores autofilter criteria or an autofilter sort now has `sheet.autoFilterState` in `read()`'s result (and in the worker client's `read`). Workbooks without them read exactly as before; the property is absent, not `undefined`. Each column entry, value, date group, condition and sort condition counts one item against `limits.maxItems`, and each value's text counts against `limits.maxCellTextLength`; past either, `read` and `inspect` reject the file with `LimitError` `LIMIT_EXCEEDED` as for other items. A column keeps at most 10,000 values (Excel's own list size) and a sort at most 64 conditions; past that the column is `"other"` or the sort is left out. The writer ignores the property: a read-then-write keeps the autofilter range and the hidden rows and drops the criteria, as before. Filters of tables are not read. `importDataset` does not read the criteria and is unchanged.
- a17fd4c: render: view-only overrides on a `RenderSheet`, so a viewer can resize, hide, show and sort without changing the workbook. `setColWidths` and `setRowHeightOverrides` set sizes in CSS px (`null` restores the file's size), `setHiddenRows` and `setHiddenCols` hide or show rows and columns (`null` restores the file's flag), and `setRowOrder` shows the rows of one range in a given order. Once a row order is set, every row-indexed `/render` function takes and returns view rows, and each row's height, hidden flag, cells, single-row merges and hyperlinks move with it; `fileRow` and `viewRow` translate. An order that isn't a permutation of its range, or whose range touches a merge spanning more than one row, throws `RangeError` and changes nothing. `sortedRows` sorts a range by the cached values of key columns in Excel's order (numbers, text, booleans, errors, empty cells last) and accepts an `AbortSignal`. `hasViewOverrides` and `clearViewOverrides` report and remove them. Nothing changes for a handle on which no override has ever been set, `setRowHeights` included. After the first override, row offsets are exact sums of the row heights and stay so when the overrides are cleared; once overrides are set, `setRowHeights` (auto-fit) skips rows with a height override.

### Patch Changes

- 4063e03: render: `createRenderSheet` clamps row heights and column widths to Excel's limits, so the geometry it reports (`rowTop`, `rowHeight`, `colLeft`, `colWidth`, `rowAt`, `colAt`) is always finite (JSE-97). A row height is at most 409 pt and a column width at most 255 characters (`{ wpx }` at most the pixel width of 255 characters); a negative size gives 0; a size that is not a finite number gives the sheet's default; a default row height that is not finite or 0 or less gives 15 pt, and such a default column width gives 8.43 characters.
  
  Behaviour change: for a workbook with sizes outside these limits, the render model now reports the clamped sizes. For example, a 410 pt row is 545.33 px instead of 546.67 px, a column of 1,000,000 characters is 1,790 px instead of 7,000,005 px, a `NaN` or `Infinity` size no longer makes every offset `NaN`, and a default row height of 0 gives 20 px rows instead of hiding every row without its own height. A size that is not a number in a workbook built in code (`height: "20"`, `height: null`, `{ wpx: "100" }`) used to be converted to a number (or to 0) and now gives the default. The `maxDigitWidth` option, when it is not a finite number above 0 (0, negative, `NaN`, `Infinity`, a string), is now treated as 7 instead of giving `NaN` or `Infinity` widths, and a finite value is kept within [1, 1000] px. A `margin` side that is `NaN` or not a number now gives 0 extra rows or columns, a negative margin gives 0 (as before), and a fractional margin is truncated (`1.5` gives 1), so the extent is always a whole number; an `Infinity` margin still reaches the end of the sheet. The frozen row and column counts of the sheet view (`view.freeze`), as they extend the extent and as `sheetSettings` reports them, are treated the same way: a count that is not a finite number of 0 or more gives 0, a fraction is truncated, and a count beyond the sheet is capped at 1,048,576 rows or 16,384 columns. Geometry is unchanged for every size and option value inside these limits. `read()` is unchanged: the workbook model keeps the file's numbers.
- 16d48a0: csv: `toCsv` and `toCsvBlob` now pass the text of error values (`{ error }`, bare, as a cell's `value` or as a formula's cached value) through the formula-injection guard, like every other text field (JSE-102). Before, an error value whose text started with `=`, `+`, `-`, `@`, TAB or CR was written as given, so a model built from untrusted data could put a formula into the CSV. With `escapeFormulas` on (the default) such text now gets a leading `'`. Output is unchanged for every error code (they all start with `#`), for any other error text that does not start with one of those characters, and for any input with `escapeFormulas: false`. No call newly throws.
- 7186738: Writer: an array formula's range (`arrayRef`) is now written in normal form and must start at the formula's own cell (JSE-101). Before, the text was only checked to be an A1 cell or range and was written as given, so `a1:b2`, `$A$1:$B$2` or `B2:A1` reached the file unchanged, and a range anchored at another cell (for example `D1:D2` on cell `E1`, or `A1:C3` on `B2`) gave a file in which LibreOffice drops the cell. The writer now writes the range upper case, without `$` and with the top-left corner first, keeping a one-part input as one part and a two-part input as two parts, so every input that was already in that form gives the same bytes as before. Documented in `docs/api.md` §3.4.2.
  
  Behaviour change: `toUint8Array`, `toBlob` and the worker client's write throw `ValidationError` `INVALID_REF` (`details: { sheet, ref }`, `ref` being the cell) when the normalised range does not start at the formula's cell, where earlier versions wrote a file. An `arrayRef` in lower case, with `$` or with reversed corners is written in normal form, so reading the file back returns the normal form (`a1:b2` on `A1` used to come back as `a1:b2`, now as `A1:B2`). The reader is unchanged and still returns a file's range as found.
- faf6950: write: sheet names and custom property names that hold a character XML 1.0 cannot store are refused before anything is written (JSE-100). Those characters are U+0000 to U+001F other than TAB, LF and CR, U+FFFE, U+FFFF and surrogates that are not part of a pair. The file has no escape for them in these names, and the writer dropped them, so the name in the file was not the name given: a sheet `'A\u0001'` next to a sheet `'A'` became a second sheet `A`, a sheet `'\u0001'` got an empty name, a print area or autofilter on such a sheet pointed at a sheet name the file did not have, and custom properties `'k\u0001'` and `'k'` became two properties named `k`. `sanitizeSheetName` now replaces these characters with `_`, as it does `\ / ? * [ ] :`, so its result is always a name the file holds. TAB, LF, CR, U+007F to U+009F and characters outside the Basic Multilingual Plane are accepted as before, and every workbook whose names hold none of the refused characters is written byte for byte as before.
  
  Behaviour change: for a sheet name with such a character, `toUint8Array`, `toBlob` and the worker client's `write` now throw `ValidationError` `INVALID_SHEET_NAME` with `details: { sheet, index, problem: 'forbidden-char' }` and a message naming the character (`U+0001`), and `fromDataset`, `fromDatasets` and `fromTable` throw `INVALID_SHEET_NAME` with `problem: 'forbidden-char'`, where they used to return a sheet or write a file with a changed name. `validateSheetName` returns `'forbidden-char'` for such a name where it returned `null`. `sanitizeSheetName` returns `_` in place of each such character where it returned them unchanged. For a custom property name with such a character, `toUint8Array`, `toBlob` and the worker client's `write` throw `INVALID_PROPERTY` with `details: { index }`. No new option, error code or `SheetNameProblem` value.

## 2.7.4

### Patch Changes

- 8b94429: render: `createRenderSheet` no longer lists each tall merge in every 64-row bucket it covers (JSE-96). A small file of tall merges made it slow and memory-hungry: 4,000 full-column merges in a 25 KB file took about 1.8 s and 700 MB of heap (Node 26, Apple M2), and 30,000 tall merges about 17 s and 4.3 GB. Merges up to 16 buckets high (about 1,000 rows) are listed per bucket as before; a taller merge is listed only in its partly covered end buckets, and the run of buckets it covers fully is indexed by aligned blocks searched by binary search, so its cost no longer grows with its height. The 25 KB file now builds in about 10 ms with 0.4 MB retained; 100,000 tall merges with unaligned ends in about 0.4 s with 9.5 MB retained. Every render query (`mergeAt`, `renderCell`, `step`, `edge`, copy and stats) returns the same results as before.

## 2.7.3

### Patch Changes

- 7e580e5: `createWorkerClient`: worker clients that share one worker no longer receive each other's results. Every client numbered its requests from 1, so two clients created on the same worker issued the same ids: a client could resolve with the other client's result (another workbook), reject with an `AbortError` when the other client aborted, and aborting a call in one client cancelled the other client's call in the worker. Request ids now come from one counter per copy of the library in a JavaScript realm, shared by every client and starting at a random offset, so clients of one copy never issue the same id and clients of other copies or realms posting to one worker are unlikely to. No API or message change: clients and workers of any 2.x version keep working together.

## 2.7.2

### Patch Changes

- d81d339: CSV: a quoted field is no longer built past the field limits before it is refused. Once a quoted field is longer than min(`maxFieldBytes`, `maxCellTextLength`) characters, `parseCsv`, `readCsv`, `importDataset` on CSV and the worker client count the rest of it instead of building it, and refuse it with the same `LimitError` as before (same message and `details`, including the field's actual size in `details.value`). Before, a single quoted field of escaped quotes (`""`) took about 18 bytes of memory per input byte before the check: a 60 MiB field peaked at 1.25 GB. No change to what is read or to any error; no new option or error code.

## 2.7.1

### Patch Changes

- becb046: `read`: shared formula text now counts against `limits.maxTotalTextLength`. The cell that defines a shared formula holds its text for free; every other cell that shares it is charged the length of the formula text it gets, whether a copy with shifted references or, for a formula without relative references, the same text again. Before, a 53 KB file with one 8,189-character formula shared by 10,000 cells made `read` build 160 million characters of formula text, and the same formula without relative references shared by 50,000 cells (255 KB) became a 392 MB worker message; larger files of that shape ran out of memory instead of failing with an error.
  
  Behaviour change: with formulas on (the default), `read` and the worker client's `read` now reject a workbook whose shared formula text, together with the other repeated text the limit already counts, passes `maxTotalTextLength` (256 Mi characters by default) with `LimitError` `LIMIT_EXCEEDED` and `details.limit: "maxTotalTextLength"`. At the default that takes, for example, more than 4.4 million cells sharing formulas of 60 characters; raise the limit, or pass `Infinity`, for such a workbook. `read` with `formulas: false`, `importDataset` and `inspect` build no formula text and are not affected. No new option or error code.

## 2.7.0

### Minor Changes

- 137a1ed: `importDataset` now lists, in `meta.droppedIssues.errorRows`, the spreadsheet row numbers of every row that had at least one `error` issue dropped by `maxIssues`, also when another error of the same row was kept (ascending, without duplicates; present only when a dropped issue had severity `error`). Before, a consumer that leaves out rows with an error could not tell which rows past the cap were bad, because dropped issues were only counted. Nothing else in the output changes, and without `maxIssues` being reached the output is identical.
- 5fdff1b: New reader limit `maxTotalTextLength` (`ReadLimits`, default 256 Mi characters, `Infinity` turns it off): a per-call budget for text taken more than once. A string's first use is free; each further use is charged its length: a shared string taken by a cell after the first, a hyperlink target taken by a link after the first through the same relationship, and in `importDataset` each key built as a new string (a title joined from a header of several rows, a deduplicated key such as `Title_2`). In the worker client, `importDataset` also charges the part of each key longer than 256 characters that structured clone writes once per row object, before the result is posted, against the same budget as the worker-side call. `readCsv` accepts the option too (CSV charges nothing). Past it the call throws `LimitError` (`LIMIT_EXCEEDED`, `details: { limit: 'maxTotalTextLength', value, max }`). Before, a few kilobytes of file could make gigabytes: a header of 1,000 cells on one 1 Mi shared string took `importDataset` 76 s and 1 GB, one long relationship target behind 10,000 hyperlinks cost 2.9 GB, and 1,000 cells sharing one 1 Mi string were 1.05 GB in a worker message. Files within the budget give the same results as before. Formula text is not counted yet, including a shared formula's per-cell copies in a worker `read` result; read untrusted files with `formulas: false`.

### Patch Changes

- 3ac24b9: Header detection, multi-row header titles and package relationship ids no longer scan every merged range or every relationship for each cell or relationship. Merges are indexed once per scanned row and relationships are looked up in a map, so a sheet with tens of thousands of merges is no longer quadratic. The detected header rows, titles, keys and relationship ids are unchanged.
- c60b454: `importDataset`, `inferColumnTypes` and `coerceColumns` work on each distinct cell text once per column instead of once per cell (JSE-61). Before, one long text referenced by many cells, such as a shared string of 1,048,576 spaces in 100,000 rows of one column (a 53 KB file), was trimmed and parsed again in every cell: 106 seconds with the event loop blocked. It now takes well under a second. Texts longer than 64 characters are cached per column for one pass only, so the cache never outlives the call and holds at most one entry per distinct text of the column; a cached date is copied for each cell, so no two cells share a `Date`. `importDataset` also consults its `signal` every 4,096 cells while it infers and converts column types and checks required fields, and checks each long text for blankness once there too; before, an abort was only noticed after the whole conversion. Results are unchanged: types, data and issues are the same as in 2.6.0.

## 2.6.0

### Minor Changes

- e6012a0: `read`, `inspect` and `importDataset` now report relationships to targets outside the file (JSE-85), failing closed. Every relationship in any relationships part of the package (root, workbook, sheets, drawings, charts, external links, any other) that is not a hyperlink and that is external (`TargetMode="External"`, any letter case), whatever its kind, gives one `UNSUPPORTED_PART` warning with the new `partKind` `'externalTarget'`. Example: a linked picture, an `image` relationship of a drawing with an `http(s)`, UNC (`\\host\share\…`) or `file:` target, which Excel fetches when the file is opened (a tracking beacon; a UNC target can send the user's NTLM credentials to that host). Before, nothing reported it. Relationships already reported as another kind are reported here too: a linked OLE object gives `'oleObject'` and `'externalTarget'`, an external link `'externalLink'` and, for its path, `'externalTarget'`. Also reported, while the model still reads the target as a part name as before:
  - a `TargetMode` that is neither `Internal` nor `External` (`" External"`, `"1"`, `""`, …);
  - a second, namespace-prefixed or differently cased `TargetMode`;
  - an internal target, or a second, prefixed or differently cased `Target` attribute, that starts with a URI scheme (after leading whitespace) or `//`, or contains a backslash.
  
  Hyperlinks are never reported. The warning's `part` is the first relationships part that holds one, `parts` lists every such relationships part once (bounded by `maxEntries`), and the new `relationshipTypes` field gives the first 16 distinct relationship types, excerpted. Targets are never included, resolved or fetched, and any number of such relationships is one warning. No new refusals: files that read in 2.5.0 still read, with at most this one more warning. `ExcelPartKind` gains `'externalTarget'` (a `switch` over it needs a `default` branch, as documented) and `ExcelWarning` gains the optional `relationshipTypes`. Files this library writes have none: their hyperlinks are not reported.

## 2.5.0

### Minor Changes

- ad9bfee: `readCsv` can now tell whether an upload is text, within limits. All new options are off by default, so files 2.4 read are read the same way.
  
  - `rejectBinary: true` scans the decoded text once, before any record is parsed, and refuses a control character that text files do not contain with `FormatError` `CSV_BINARY_INPUT` (`details: { offset, byteOffset?, codePoint, encoding? }`, never file text). Refused: U+0000–U+0008, U+000E–U+001A, U+001C–U+001F and DEL; TAB, LF, CR, VT, FF and ESC are allowed. U+0080–U+009F are refused only in text decoded as Windows-1252, where they come from its undefined bytes. A PNG, PDF or zip renamed `.csv` is refused at its first control byte.
  - `encoding: 'auto'`: a UTF-8 or UTF-16 BOM still wins; otherwise strict UTF-8, then strict Windows-1252 (0x81, 0x8D, 0x8F, 0x90 and 0x9D are not text). Bytes that are neither, or invalid after their BOM, throw `FormatError` `CSV_INVALID_ENCODING` (`details: { encodings, byteOffset? }`) instead of being replaced. UTF-16 without a BOM is not guessed.
  - The result has a new `encoding` field for byte input: the encoding used, by its WHATWG name (`'utf-8'`, `'utf-16le'`, `'utf-16be'`, `'windows-1252'`, …). `importDataset` reports the one `'auto'` chose in `meta.encoding`.
  - `maxInputBytes` refuses larger binary input with the same `LimitError` as `ReadLimits.maxInputBytes` for xlsx, and is validated the same way (a positive number; `null` is a `TypeError`); a `Blob` is checked by its size before it is read. It does not apply to string input. `importDataset` applies `limits.maxInputBytes` to CSV when it is given (CSV stays unlimited by default).
  - `keepRows: false` (also for `parseCsv`) parses and checks every record, with the same limits, strict mode and warnings, but keeps none, so a check of a large upload holds only its bytes, its text and one record.
  - `importDataset` takes `rejectBinary` for CSV input, and the worker client's `parseCsv` passes the new options through. With `limits.maxInputBytes` given, `importDataset` checks a `Blob`'s size before reading it, for every format. For uploads that must be CSV, pass `format: 'csv'`: with format detection a zip or xlsx input is read as a workbook and does not go through `rejectBinary`, which only checks that the input decodes to text (HTML, script or polyglot content passes).
  - `readCsv` results for byte input gain an `encoding` key, so deep-equal comparisons of a whole result (`toEqual`) see one more key.
  - `ExcelErrorCode` gains `CSV_BINARY_INPUT` and `CSV_INVALID_ENCODING`: an exhaustive `switch` with a `never` default needs the two new cases.
- 39e324a: New `inspect(input, { limits, signal })` in `javascript-excel/read` checks an `.xlsx`, `.xlsm`, `.xltx` or `.xltm` file part by part without building its cells, for servers and browsers that must accept or refuse an upload without reading it into the model. Under the same limits it refuses every file `read` refuses, with the same error class, code and details (zip and reader limits, encryption, CFB and other formats, `NOT_XLSX`, `XML_DTD_FORBIDDEN`, malformed XML in the parts `read` parses, every sheet to its last row), and it returns `read`'s `UNSUPPORTED_PART` warnings with their `partKinds` (VBA, macro sheets, external links, connections, OLE objects, query tables, …), the format, the worksheets with their cell counts (as `maxCells` counts them) and used ranges, and the counts of parts, inflated bytes, cells and shared strings. It also inflates every part `read` never opens (zip limits and CRC-32 apply) and searches its bytes for `<!DOCTYPE` (ASCII-compatible, UTF-16 and UTF-32 forms, whatever the part's name or content type, so a declaration inside an XML comment or an embedded file is refused too), and it refuses an XML part, including the parts `read` parses, whose byte order mark, first bytes or complete XML declaration show any encoding but UTF-8 or UTF-16, whose declaration does not follow the XMLDecl grammar, or that has a `<?xml` declaration anywhere but at its very start (`XML_MALFORMED`); so it can refuse files `read` accepts. Set `maxItems` with it: the styles table and the defined names are held, bounded by that limit. It keeps no cells, no shared strings and no more than 8 MiB of shared-formula text per sheet under any `maxCellTextLength` (a master's text waits only until a copy needs it; then a few numbers per master, and with a small limit per relative reference, all counted against `maxItems`): on a 19.8 MiB file of 3,420,000 cells its peak heap was about 30 MB, against about 410 MB for `read`, and it checks that file with the old generation limited to 32 MB. `read` is unchanged.
- 170129d: `read` (and `importDataset`, which passes read warnings on) now walks the whole relationship graph of the package and reports more content it does not read as `UNSUPPORTED_PART`, with six new `partKind` values: `'activeX'` (ActiveX controls), `'embeddedPackage'` (a `package` relationship, such as a `.docx` embedded under `xl/embeddings/`), `'customUI'` (a ribbon customisation: the root `ui/extensibility` relationship of Office 2007 or 2010), `'webExtension'` (Office web add-ins), `'invalidPartName'` (a zip entry name, relationship target or Override PartName OPC forbids: `%2F` or `%5C` in a segment, a percent-encoded dot segment, a segment ending in a dot, a target naming a relationships part or `[Content_Types].xml`, a target or PartName over 196,605 characters, which is not resolved; or a `<Relationship>` without `Id` or `Target`, which the model still ignores) and `'unreferencedPart'` (a part no relationship reaches, such as a `vbaProject.bin` or an executable placed in the zip). The last two come as one warning each, with every name in a new `parts` field on the warning (bounded by `maxEntries`). Nothing is exempt by name: discarded parts Office 2007/2010 left under `[trash]/` are reported too; a consumer that accepts them can check that every name in `parts` starts with `[trash]/`. The scan also finds `'oleObject'`, `'vbaProject'` (now also attached toolbars and VBA signatures), `'externalLink'`, `'connections'`, `'queryTable'` and `'macrosheet'` where they were not reported before: under a drawing, under a table, or on a sheet left out by the `sheets` option. Excel 4 macro sheets with Microsoft's `xlMacrosheet` and `xlIntlMacrosheet` relationship types are now reported as `'macrosheet'`. Relationship types are compared case-insensitively, and a part with the content type of an ActiveX control, OLE object, VBA project, macro sheet, web add-in or embedded Office file (documents, templates, add-ins, slides) is reported as that kind whatever relationship reaches it; equivalent Overrides in `[Content_Types].xml` are all checked. Drawings, images, comments and the other passive kinds are reported as before. Every relationships part in the zip is classified, also one whose owner nothing reaches. The scan reads only relationships parts, within the existing zip and XML limits, never inflates the parts it reports, and consults the signal throughout; a relationships part that is not well-formed XML is reported as unreferenced instead of failing the read. Existing warnings keep their shape; a `switch` over `ExcelPartKind` needs a `default` branch, as documented. The test corpus (files from LibreOffice and openpyxl, and every file of the conformance corpus this library writes) gives no new warnings.
  
  Behaviour changes against 2.4.0: part names are compared in OPC canonical form (percent-escapes decoded once, as UTF-8, on both sides; `%2F`, `%5C`, `%25` and invalid bytes kept encoded), so percent-encoded zip entry names are now found where 2.4.0 reported `MISSING_PART` or `NOT_XLSX`, while a target matched to an entry only because 2.4.0 decoded the target and not the entry name (a literal `%` spelled differently on the two sides) no longer matches. Two zip entries with equivalent names (for example `a b` and `a%20b`) now throw `ZIP_INVALID`, as names that differ only in case already did. Because the scan parses every relationships part in the zip, a DTD or an over-deep XML in one of them (also under a sheet that is not read, or in an orphan relationships part) now throws `XML_DTD_FORBIDDEN` or `LIMIT_EXCEEDED`; 2.4.0 read such a file. A relationship target or Override PartName longer than 196,605 characters is not resolved and is reported as `'invalidPartName'`; the length is checked before dot segments are resolved, so a part reachable only through such a padded target (for example 200 KB of `./` before `worksheets/sheet1.xml`) is now missing for `read`, where 2.4.0 read it.

## 2.4.0

### Minor Changes

- 30d8fdb: Behaviour correction for the `'day'` column type (`importDataset`, `coerceColumns`): `'day'` now takes the day as written for ISO text with an explicit offset or `Z`; 2.3.0 took the day of the instant in `dateZone`. With `dateZone: 'utc'`, `2026-10-31T00:00:00+01:00`, `2026-10-31T00:30:00+02:00` and `2026-10-31 00:00:00+01:00` were 2026-10-30 and `2026-10-31T23:30:00-05:00` was 2026-11-01; all four are now 2026-10-31, at 00:00 of that day in `dateZone`, so a midnight reading with an offset no longer lands on the day before. This applies to every offset form the ISO parser accepts (`T` or space, optional seconds and fraction, `Z`, `±hh:mm`, `±hhmm`), in CSV fields and xlsx text cells. `'date'` and `'datetime'` are unchanged and keep the instant; text without an offset, `Date` values (including xlsx date cells), `dates: 'serial'`, two-digit years and time-only cells are unchanged, and text the parser refuses is still `null` with a `TYPE` issue.
- 104631c: A wide sheet can no longer make an import run out of memory. A new read limit, `maxColumns`, bounds the highest column any kept cell uses on each sheet read, checked as each cell is kept (not from `<dimension>`), and refuses a wider sheet with `LimitError` (`details: { limit: 'maxColumns', value, max, part, ref }`) at its first cell past the limit. Its default is Excel's own width, 16,384 (`XFD`), so no valid sheet is refused; servers and browsers reading untrusted files should set it low, for example 256. It applies to `read`, `importDataset` (`limits.maxColumns`, for xlsx and CSV) and the worker client, and `parseCsv`/`readCsv` take `maxColumns` as a CSV option for the fields of one record (default 1,048,576, wider than any spreadsheet).
  
  `importDataset` now counts the empty fields its dataset pads short rows with (a `null` for every column a row has no cell in) against `limits.maxCells`, for xlsx and CSV, before any row is built, and rejects past it with `LimitError` (`details: { limit: 'maxCells', value, max, rows, columns }`). Before, a 614 KB file with a title in each of 16,384 columns over 10,000 three-cell rows held only about 46,000 cells, so `maxCells` never tripped, and `importDataset` built 164 million fields and exhausted a 4 GB heap; under the default limits it is now refused in about 0.6 s. Cells with a value or formula are not counted, so dense data within the limits imports exactly as before; a cell that only carries a hyperlink or a style counts as an empty field.
  
  Other differences from 2.3: the dataset count is checked while the dataset is built, so it can win over errors 2.3 raised later for the same input (a `types` key naming no column, `maxRows`). CSV imports are counted too: more than 500,000 rows of 10 fields under a 30-column header pad more than 10 M empty fields (20 per row) and are refused under the defaults (raise `maxCells`). CSV imports now validate `limits.maxCells` (a bad value throws `TypeError`, where 2.3 ignored it), and spreading `DEFAULT_READ_LIMITS` into a CSV import passes `maxColumns: 16384`, so a wider record is a `LimitError` instead of 2.3's `ValidationError`. The public `toDataset` is not bounded by the dataset count; when calling it on untrusted sheets, set `maxColumns` on the `read`. A caller reading untrusted files should also lower `maxItems` (default 10,000,000), because hyperlink cells are built by the read before the dataset count can refuse them (measured: 5.1 million hyperlink cells in an 11.4 MB file reached about 1.7 GB before the refusal).
- 880fa4f: Shared formulas no longer multiply a small file into minutes of work and gigabytes of memory. In `read`, a master formula longer than 8,192 characters (Excel's own formula limit) is no longer expanded into the cells that share it: they keep their cached values, with `SHARED_FORMULA_UNRESOLVED` naming the master cell and its length. Before, a 3 KB file with a 1,048,576-character master shared by 100 cells took 15 s and 3.1 GB, and with 1,000 cells ran out of memory; it now reads in about 0.1 s. A shifted copy longer than `maxCellTextLength` is not built either: that cell keeps its cached value with the same warning (saying the copy's length) and the read goes on, so no text longer than the limit is produced and a file 2.3.0 read is not refused. Shifting scans the master once, by character code, and builds each copy once as a flat string, so 1,000 × 100 cells sharing a 999-character formula read with formulas in about 1.3 s and 240 MB instead of 5.4 s and 1.9 GB.
  
  `importDataset` uses cell values, so it no longer shifts shared formulas at all: the cells that share one carry the master's text, which tells the same as each shifted copy whether a cell has a formula and whether the totals row is `SUBTOTAL(…)` (`skipTotals: 'auto'`). Its results are the same as 2.3.0's for every file, including masters longer than 8,192 characters. The 1,000 × 100 file above imports in 0.35 s and 140 MB instead of 5.4 s and 1.9 GB, and 10,000 × 90 such cells in 2.4 s instead of no result after 10 minutes.
  
  Still not covered by the limits: a full `read` with formulas on is bounded only by `maxCells` times the length of a copy (at most `maxCellTextLength`), so set `formulas: false` when the formula text is not needed; long header titles as row keys and worker copies are also still open.

## 2.3.0

### Minor Changes

- 392f85b: One cell's text, each other text the reader keeps, every message and the `importDataset` issue list are now bounded. A new read limit, `maxCellTextLength` (default 1,048,576 characters, 32 times Excel's own 32,767-character cell limit), refuses a shared string, inline string, `<v>` or formula text that is longer, with `LimitError` (`details.limit: 'maxCellTextLength'`), while the text streams in. The same limit applies to header and footer text, defined-name formulas and document property values (Excel's own limits there are 255 and 8,192). A document property (core, extended or custom) longer than the limit fails the whole read with `LimitError`, where broken XML in those optional parts only warns. It applies to `read`, `readSheetNames` (defined names), `importDataset` (`limits.maxCellTextLength`, for xlsx and CSV) and the worker client, and `parseCsv`/`readCsv` take it as a CSV option alongside `maxFieldBytes`. Before, a 305 KB file with one 16,000,000-character shared string read under every limit, and `maxXmlTokenLength` (whose documentation now says so) never limited text.
  
  Messages now quote an excerpt of long file and cell text instead of all of it: text over 128 characters becomes its first 64 characters, `…` and its length, in `importDataset` issues (`TYPE`, `DATE_ORDER_AMBIGUOUS`, `ERROR_CELL`), reader warnings that quote file text (`INVALID_CELL_REF`, `INVALID_SHARED_STRING`, `ROWS_TRUNCATED`, `MISSING_PART`, `BROKEN_OPTIONAL_PART`, `HYPERLINK_RANGE_REDUCED`, `CELL_OUT_OF_BOUNDS`) and XML and zip errors. Codes and fields (`ref`, `sheet`, `part`, `column`, `details`) are unchanged, and messages of 128 characters or less are as before. With the limit raised, 10,000 rows sharing a 16,000,000-character date cell used to exhaust a 4 GB heap through their TYPE messages; they now import in about 0.2 s with messages of at most 112 characters.
  
  `importDataset` has a new option, `maxIssues` (default 100,000; `Infinity` for no cap): past it, issues are counted in `meta.droppedIssues` (`{ total, byCode }`) instead of kept, except the first issue of each code, so every kind of issue, and an error whenever one occurred, is still listed. This also fixes a crash: with 500,000 bad cells 2.2.0 threw `RangeError: Maximum call stack size exceeded`.
  
  Not covered by these limits: work and memory multiplied by references, such as one long shared string used by many cells, shared formulas, long header titles as row keys and worker copies. A shared formula shifted for a cell can be about 1.7 times `maxCellTextLength`, and a hyperlink target with a location is kept as target, `#` and location from two attributes, so it can reach twice `maxXmlTokenLength`. The security section of the docs now gives settings for servers reading untrusted files (tighter limits, and a worker thread with a memory limit and a timeout).
- bc10979: `importDataset` and `coerceColumns`: a new column type `'day'` for calendar-day fields. Forced by `types` or a schema field's `type`, it converts like `'date'` and drops the time of day, giving 00:00 of the day in `dateZone`, so `toCsv` with `dates: 'iso'` and the same `dateZone` writes `YYYY-MM-DD`. A time-only xlsx cell (1900 system) is not a day: `null` with a `TYPE` issue. `'date'` is unchanged. `ColumnType`, and so `ImportedColumn.type`, can now be `'day'`: an exhaustive `switch` or `Record` over `ColumnType` needs a case for it.
- fb8cb34: Import: new `ImportLocale.twoDigitYearPivot` (and `parseDate`'s `twoDigitYearPivot` option) accepts numeric text dates with a two-digit year, such as `31.10.26` with `dateOrder: 'DMY'` or `10/31/26` with `'MDY'`, for CSV fields and xlsx text cells. A year `yy` below the pivot is `20yy`, the rest `19yy`; `30` is Excel's rule. Off by default, so nothing changes without it; `'YMD'` and `dateOrder: 'auto'` never read two-digit years (an 'auto' column with them stays text with a `DATE_ORDER_AMBIGUOUS` issue).

## 2.2.0

### Minor Changes

- 15f396d: `read` and `readSheetNames` no longer take minutes on a workbook that declares a very large number of sheets (80,000 entries in a 1 MB file blocked for 26 s): the sheet list, hyperlink relationships and overlapping column ranges are now read in linear time, the abort signal is checked throughout, and a new limit, `maxSheets` (default 10,000), refuses a workbook that declares more sheets with `LimitError` while its workbook part is parsed.
  
  New limit `maxItems` (default 10,000,000) counts what a read builds besides cells: column and row properties, merges, hyperlinks, selections, defined names, style records, custom properties and rich-text runs, across all sheets. Without it, many sheet entries naming one small part, or one column definition spanning every column, could build gigabytes. A workbook that builds more such items than the limit is now refused with `LimitError` (`details.limit: 'maxItems'`); raise it with `limits: { maxItems: ... }`. `maxCells` still counts only cells, as before.

## 2.1.0

### Minor Changes

- a854e61: CSV: new `delimiterCandidates` read option (`parseCsv`, `readCsv`, the worker's `parseCsv` and `importDataset`) sets which delimiters `delimiter: 'auto'` chooses from and in which order; when the file does not separate them, the first listed one wins, so `[';', ',', '\t']` keeps a one-column file with decimal commas in one column.
- f4f75e1: `read` has a new opt-in option, `rawText: true`, which adds `cell.rawText` to number and ISO-date cells: the `<v>` text exactly as stored in the file (for example `50.30`, `1E-7` or `1234567890123456789`), while `value` and `type` stay as before. Without the option the result is unchanged.
- 2568125: Warnings: the warning cap no longer drops data-loss warnings (`isDataLossWarning`, new; for example `CSV_UNTERMINATED_QUOTE`, `CSV_ROWS_TRUNCATED`, `ROWS_TRUNCATED`, `INVALID_SHARED_STRING`, `MISSING_PART`, `UNSUPPORTED_PART`); past `maxWarnings` only informational warnings are dropped, the first 100 of each data-loss code are kept, and `WARNINGS_TRUNCATED` counts what was dropped in a new `dropped` field. `parseCsv`, `readCsv`, the worker's `parseCsv` and `importDataset` take `maxWarnings` (default 1,000). `MISSING_PART`, `BROKEN_OPTIONAL_PART` and `UNSUPPORTED_PART` carry a new `partKind` naming the kind of part.
  Changed past the cap: for `read`, `WARNINGS_TRUNCATED` stays where the first warning was dropped, but data-loss warnings can now follow it, so it is not necessarily the last warning and `warnings.length` can exceed `maxWarnings + 1` (by up to 100 per data-loss code); 50 invalid cell references read with `maxWarnings: 10` gave 11 warnings and now give all 50. For CSV it stays last. Under the cap, results are unchanged apart from `partKind`.
- c09d98b: `read` no longer takes minutes on a file with one very long XML tag or comment (a single attribute value of tens of megabytes took over 3 minutes of CPU): such tokens are now read in linear time, and a new limit, `maxXmlTokenLength` (default 16 Mi characters, far above any real workbook), refuses a longer tag, comment, CDATA section or processing instruction with `LimitError` while it is read.

## 2.0.0

2.0 is a from-scratch rewrite. It reads and writes `.xlsx` and `.csv` in browsers, Web Workers and Node.js, in TypeScript, with no runtime dependencies.

### Breaking changes from 1.x

1.0.3 exported a single default function, `downloadExcel()`, that zipped a placeholder text file with `jszip` and saved it with `file-saver`. None of that API remains:

- **The default export is gone.** There is no default export; use the named exports of the entry points (`javascript-excel`, `/read`, `/csv`, `/dom`, `/worker`, `/format`, `/render`, `/import`). To save a file in the browser, build a workbook, then call `toBlob` or `toUint8Array` and `download` from `javascript-excel/dom`.
- **No runtime dependencies.** `jszip` and `file-saver` are no longer installed with the package. The zip codec is built in, on the native `CompressionStream`/`DecompressionStream`.
- **ESM and CommonJS builds with types, from `exports`.** The old `lib/` paths (`lib/javascript-excel.js`, `lib/index.js`) are gone; deep imports outside the documented entry points are not supported.
- **Runtimes:** Node.js 22 or later, and current browsers with `CompressionStream` (`engines.node` is `>=22`). Consumer TypeScript 5.0 or later.
- **File I/O is async.** Writers and readers return promises.

The full API is in [docs/api.md](https://github.com/securedeveloper/javascript-excel/blob/main/docs/api.md). Prereleases `2.0.0-alpha.1` to `2.0.0-beta.1` stay on the `next` dist-tag; their entries below are folded into this section.

### Minor Changes

- 6a8ee72: Add `javascript-excel/csv`: `parseCsv`, `readCsv`, `toCsv` and `toCsvBlob`. RFC 4180 parsing with delimiter detection, BOM and CRLF/LF/CR handling, lenient or strict modes, optional type inference, and an async `readCsv` with encoding detection and AbortSignal support. Serialization with quoting, BOM, ISO dates and a formula-injection guard that is on by default.
- 8e8348f: Add the dataset builders:
  - `fromDataset({ columns, data }, options)`: `key`, `path` and function accessors; header groups as merged header cells; falsy (conditional) columns skipped; per-column `type` coercion, `numFmt`, `width` (including `'auto'`), `hidden` and styles.
  - Freeze and autofilter on the header rows, and a totals row with `SUBTOTAL` formulas whose cached values are computed from the data.
  - `fromDatasets` stacks several blocks on one sheet.
  - `toDataset(sheet)` reads a sheet back into `{ columns, data }` with null-prototype rows.
- 252a056: `fromDatasets` blocks take an optional `placement: 'below' | 'right'`. `'below'` (the default) is the existing behaviour. `'right'` puts a block on the previous block's top row, `gap` empty columns after its last column, with `offset.cols` and `offset.rows` adding to that. A `'below'` block after `'right'` blocks starts below the lowest of them, so blocks do not overlap. Existing calls give the same output as before.
- 9f81c95: Add `javascript-excel/dom`:
  - `fromTable(table, options)` turns an HTML `<table>` into a sheet. It reads the rows of `<thead>`, then `<tbody>`, then `<tfoot>`, and turns `colspan`/`rowspan` into merges (including `rowspan="0"`). It understands `data-type`, `data-value` and `data-numfmt` hints, and skips hidden and `data-export-ignore` rows and cells.
  - In a cell, `<br>` becomes a newline with wrapping, and the first link becomes the cell's hyperlink, limited to `http`, `https` and `mailto` unless `hyperlinkSchemes` allows more.
  - Optional computed-style mapping covers bold, italic, underline, strike, colour, background (including a row's background) and explicit alignment. There are also header, freeze, autofilter and auto-width options, a per-cell hook, and `onWarning` for data that cannot be coerced or for dropped links.
  - `download(data, filename)` saves bytes, a Blob or a string through a temporary `<a download>` and an object URL, with no dependencies. The module never touches globals at import.
  
  Also adds the `HYPERLINK_DROPPED` warning code and the `AutoWidthOptions` type.
- 4669375: New entry `javascript-excel/import` turns a user's `.xlsx` or `.csv` file into `{ columns, data }` with `importDataset`. It handles:
  
  - the format, detected from the bytes
  - the sheet: the first visible one, or one picked by name or index
  - the header row, detected (title rows skipped, multi-row headers flattened)
  - column types, inferred all-or-nothing, with explicit number and date locales
  - column mapping to a schema by name or alias
  - per-row issues with their cell refs, and `maxRows` / `preview`
  
  The building blocks are exported too: `detectHeader`, `inferColumnTypes`, `coerceColumns`, `parseNumber`, `parseDate`, `mapColumns` and `applyMapping`.
  
  Other additions:
  
  - `read` gains `maxRows`. Rows past it are skipped without tokenizing them, while merges and sheet views are still read. It comes with a `ROWS_TRUNCATED` warning.
  - `toDataset` gains `headerRows` and `join` for multi-row headers.
  - The worker client gains `importDataset`.
  - New error codes: `SHEET_NOT_FOUND`, and `VALIDATION_FAILED` (reserved for react-data-import).
- 07706d3: `importDataset` issues now name the field as it appears in `data` rows. With a schema, `TYPE`, `ERROR_CELL` and `DATE_ORDER_AMBIGUOUS` issues use the schema field name; they used the source column key. The new optional `column` property on `ImportIssue` holds the source column key (also set by `coerceColumns` and on `applyMapping`'s `REQUIRED`). A value that doesn't convert to a forced type in a required field gives one `TYPE` issue, no longer a `REQUIRED` issue as well. Issues on columns the mapping drops are left out.
  
  Migration: if you grouped issues by the source column key, group by `issue.column`.
- 6e84545: Add the workbook model types and typed errors to the core entry. The model types (`Workbook`, `Sheet`, `Cell`, `CellInput`, `CellValue`, `Style`, `Font`, `Fill`, `Border`, `Alignment`, `NumFmt`, `Color`, `Theme`, `SheetView`, `PrintSetup`, `ColumnProps`, `RowProps`, `DocProperties`, `DefinedName` and the rest) are type-only, so they add no runtime code. Optional properties accept an explicit `undefined`, for projects using `exactOptionalPropertyTypes`. The errors are `ExcelError`, `ValidationError`, `FormatError`, `LimitError`, `CsvError` and `EnvironmentError`, with the `ExcelErrorCode` union and `isExcelError`, which also recognises errors from another ESM/CJS copy of the package or another realm. Internally, the package now has its own zip reader and writer built on the native `CompressionStream`/`DecompressionStream('deflate-raw')`, with no runtime dependencies; the zip codec is not part of the public API.
- 68d2df8: New entry `javascript-excel/format`: `formatValue(value, numFmt, options)` and `formatCell(cell, options)` render values the way Excel shows them in a cell. They cover number-format sections, conditions and colours, digit placeholders, grouping and scaling, percent, scientific, fractions, text, `_x` spacing and `*x` fills, General, dates and times from serials (time-zone free), elapsed time, built-in ids and locale tags. Separators, month and day names and the short date come from `Intl` for the given locale.
- 7f50ecf: New entry `javascript-excel/render`: the render model a sheet viewer draws from. `createRenderSheet(workbook, sheet, options)` returns a handle with:
  - **geometry:** row and column offsets in pixels from prefix sums, plus hit testing;
  - **cells:** the merge map, concrete `#RRGGBB` styles cached per style object, resolved border edges, display text through an optional `format` hook (`formatCell` from `/format` fits), formula-bar text and hyperlink checks;
  - **navigation:** one-cell steps and Excel's Ctrl+arrow data edges;
  - **copy:** TSV/HTML builders and a selection summary.
  
  The core entry gains `resolveColor`, which resolves theme (with tint), indexed, RGB and automatic colours to ARGB.
- 3fcf25b: `javascript-excel/render`: `setRowHeights(sheet, heights)` sets measured heights for rows without a stored height (a viewer's auto-fit). It grows rows only, clamped to 409 pt, and rebuilds the offsets from the first changed row. `hasStoredRowHeight(sheet, row)` tells which rows the file sized.
- f0c9cf1: `toDataset` gains `skipTotals: 'auto' | boolean`. The default `'auto'` drops a trailing row whose formulas are all `SUBTOTAL(…)`, which is the totals row `fromDataset` writes. So `toDataset(read(write(fromDataset(ds))))` no longer returns the totals as a data row. Pass `skipTotals: false` to keep it.
- 6ce413a: `importDataset` and `applyMapping`: a schema field without a column is now `null` in every row, and `columns` lists every schema field. An unmapped field's column has an empty title and letter, `type: 'empty'`, and its `field`. Rows always have the schema's shape, so validators such as Zod's `.nullable()` accept them; before this change the key was missing. A required field without a column still gives one `MAPPING_MISSING` issue, and is `null` in the rows.
- e6a4a94: Add `javascript-excel/worker`: `exposeWorker()` for the app's two-line worker file and `createWorkerClient(worker)` with `write`, `read`, `toCsv` and `parseCsv`; progress, warnings and AbortSignal work across the boundary, results are transferred, errors keep their class and code. Performance: the shared strings table is written in chunks (no long main-thread block for large tables), CRC-32 uses slicing-by-8, and `onProgress` is throttled to one event per 50 ms.
- bf744b1: Add `javascript-excel/read`: `read`, `readSheetNames`, `detectFormat` and `DEFAULT_READ_LIMITS`. Reads .xlsx (and .xlsm, and ISO 29500 Strict) into the workbook model: values, shared/inline/rich strings, cached formula values and formula text with shared formulas expanded, styles as shared frozen objects, merges, column widths, row heights, freeze panes, views, print setup, hyperlinks, defined names, document properties and both date systems. Untrusted input is bounded by measured limits (zip sizes and ratio counted on inflated bytes, XML depth, cells, shared strings), and the streaming XML tokenizer rejects DOCTYPE. .xls, .xlsb, .ods and encrypted files are rejected with UNSUPPORTED_FORMAT.
- 54d805b: Add the xlsx writer: `toUint8Array` and `toBlob`. It writes strings (shared or inline), numbers, booleans, dates (1900 and 1904 systems), error values, rich text, formulas with cached values and styled empty cells. It also writes the full style model: fonts, pattern and gradient fills, all border styles with a colour per side, alignment, protection, and built-in and custom number formats. Styles are layered sheet → column → row → cell and deduplicated. Sheet order, names, visibility, the active sheet, the default font and document properties are written too, and the model and options are validated with typed errors. Also adds `dateToSerial`, `serialToDate`, `mergeStyles` and the A1 address helpers, and exports the shared `BinaryInput`, `BlobType`, `AbortSignalLike` and `ExcelWarning` types from the core entry.
- 8ab2b97: The xlsx writer now writes sheet features:
  - column widths (characters, pixels or the new `'auto'`), column and row styles, row heights, hidden rows and columns, outline levels;
  - merges, autofilter, freeze panes and the sheet view (right-to-left, zoom, gridlines, selection), tab colours and default sizes;
  - hyperlinks, external or internal. External URLs are limited to `http`, `https` and `mailto` unless `hyperlinkSchemes` allows more;
  - defined names, and print setup: orientation, paper size, fit to page, scale, margins, print area and titles, headers and footers.
  
  These model fields are no longer ignored, and they are validated with the new `INVALID_SHEET_PROPERTY` and `INVALID_DEFINED_NAME` codes. An invalid sheet `state` now reports `INVALID_SHEET_PROPERTY` instead of `INVALID_SHEET_NAME`. This release also adds `cellText`, `validateSheetName` and `sanitizeSheetName`.

### Patch Changes

- README: drop the beta notice; install from `latest`.
- 46ad4e1: `fromDataset` shares style objects across rows (one per column, and one per column and `rowStyle` object for banding) instead of building a new one per cell. The writer then resolves each distinct style once from its identity cache. In a local run of 1M rows × 4 styled, banded columns, building went from 2.6 s to 0.5 s and writing from 11.7 s to 7.3 s.
- c100c46: Built-in number formats 37–40 and 47 now use the codes Excel itself shows, checked in Excel for Mac: `#,##0_);(#,##0)`, `#,##0_);[Red](#,##0)`, `#,##0.00_);(#,##0.00)`, `#,##0.00_);[Red](#,##0.00)` and `mm:ss.0`. The ECMA-376 table lists other codes. This changes `BUILTIN_NUM_FMTS` and what `formatValue`/`formatCell` show for those ids: positive numbers keep a trailing space where the `)` would be (`1,234.50 `), and 47 shows `31:00.0` instead of `3100.0`. Files are unaffected, because the writer writes only the id.
- 8886d76: `fromTable` with `styles: 'computed'` now maps text and background colours that browsers report as `lab()`, `lch()`, `oklab()`, `oklch()` or `color()` (for example Tailwind v4 colours), converting them to sRGB. Before, only `rgb()`, hex and named colours were kept.
- 6e37bc8: `dateToSerial`, and so the writer, now accepts 1899-12-31, Excel's day 0, as serials 0 to below 1. `serialToDate` returns time-only values on that day, so a time-only cell read back by `read()` can now be written again; it used to throw `INVALID_DATE`.
- 3d1b402: The `exports` map now names the type declarations explicitly: each subpath has `import: { types: "./dist/x.d.ts", default: "./dist/x.js" }` and `require: { types: "./dist/x.d.cts", default: "./dist/x.cjs" }`. TypeScript already found the declarations next to the JavaScript files; the explicit `types` conditions don't depend on that lookup.
- 5020077: `toDataset` with `headerRows` (and `importDataset` with a multi-row header) now carries a group title right across the empty upper-row cells that follow it when there are no merges, as in CSV: `Name,Q1,` over `,Jan,Feb` gives `Name`, `Q1 / Jan`, `Q1 / Feb` instead of `Name`, `Q1 / Jan`, `Feb`. Merged cells still decide where they are present, and a column with no text in the lower header rows is not filled.
- f26fe0c: `read` with `maxRows` decodes shared strings lazily. They are read after the sheets, and only up to the highest index the rows read use, so previews of string-heavy files no longer parse the whole shared strings table: 412 → 166 ms on a 100,000 × 10 sheet of unique strings. Without `maxRows` nothing changes.
- 938a6c6: `read` now returns to the event loop about every 16 ms while it parses, and feeds the decompressor in slices, so reading a large file on the main thread no longer freezes the page: frames render, timers and input run, and an abort from a timer or a click takes effect while the read is in flight. The resulting model is unchanged.
- 21d9d36: A full package README: install, quick starts for writing, datasets, reading, CSV, HTML tables and the worker (each type-checked in CI), what ships, runtime support and links to the new guides. `DetectedFormat` is now spelled out as a union in the published types instead of referring to an internal alias; the type is unchanged.
- 244577a: README: link the live playground (https://javascript-excel-playground.vercel.app/).
- bc50cd3: `serialToDate` accepts serials from 0 to below 1 in the 1900 date system (Excel's day 0, used for time-only values such as 0.5 = 12:00) and returns them on 1899-12-31. It used to throw `INVALID_DATE`.
- 15f8238: Sheet names are limited to 31 code points, as in Excel, instead of 31 UTF-16 units. `validateSheetName`, the writer and `sanitizeSheetName` now accept a name such as 30 letters plus an emoji (Excel for Mac accepts it), and `sanitizeSheetName` cuts long names to 31 code points without splitting a surrogate pair. `History` stays reserved in any case (Excel refuses it), and `sanitizeSheetName` turns it into `Sheet`.
- 65c5275: The writer's content-keyed style cache now applies only to styles made of plain objects. A style containing an object with `toJSON` (or another non-plain object) could share a cache key with a valid style and skip validation: an invalid colour `{ toJSON: () => "FF0000" }` was written as red instead of throwing `INVALID_STYLE`. Such styles are now resolved as they are.
- f7e976d: `detectHeader` (and `importDataset` with `header: 'auto'`) now recognises a two-row header without merges, as CSV files have: a second all-text row whose text cells all sit on columns of typed data joins the header (`Region,Sales,Sales` over `,Q1,Q2` gives `Sales / Q1`, `Sales / Q2`). Two text rows that only fill the table together (`Name,Q1,` over `,Jan,Feb`) are also a two-row header. When the row under the header is all text but only partly fits, it stays data and the confidence is `'low'`.
- 33ba222: `toUint8Array` and `toBlob` now return to the event loop about every 16 ms while they write, so a large export on the main thread no longer freezes the page: frames render, timers and input run, and an abort from a timer or a click takes effect while the write is in flight. The output bytes are unchanged.

## 2.0.0-beta.1

The conformance corpus was checked by hand in **Excel for Mac** (2026-11-17): every file opens with no repair prompt. The results are in `docs/conformance.md`. Excel for Windows and Apple Numbers were not checked by hand; for them only the automated LibreOffice and openpyxl checks apply. What changes for users:

- **Two-row headers without merges** (CSV) are detected by `header: 'auto'`, and a group title carries right over its sub-columns, so header groups written to CSV import back as `Q1 / Jan`, `Q1 / Feb`.
- **Built-in number formats 37–40 and 47** use the codes Excel shows, not the ECMA-376 ones. This affects `BUILTIN_NUM_FMTS` and the formatted text; written files are unchanged.
- **Sheet names** are limited to 31 characters counted as Excel counts them (code points), so a name with an emoji at the limit is no longer rejected.

### Patch Changes

- c100c46: Built-in number formats 37–40 and 47 now use the codes Excel itself shows, checked in Excel for Mac: `#,##0_);(#,##0)`, `#,##0_);[Red](#,##0)`, `#,##0.00_);(#,##0.00)`, `#,##0.00_);[Red](#,##0.00)` and `mm:ss.0`. The ECMA-376 table lists other codes. This changes `BUILTIN_NUM_FMTS` and what `formatValue`/`formatCell` show for those ids: positive numbers keep a trailing space where the `)` would be (`1,234.50 `), and 47 shows `31:00.0` instead of `3100.0`. Files are unaffected, because the writer writes only the id.
- 5020077: `toDataset` with `headerRows` (and `importDataset` with a multi-row header) now carries a group title right across the empty upper-row cells that follow it when there are no merges, as in CSV: `Name,Q1,` over `,Jan,Feb` gives `Name`, `Q1 / Jan`, `Q1 / Feb` instead of `Name`, `Q1 / Jan`, `Feb`. Merged cells still decide where they are present, and a column with no text in the lower header rows is not filled.
- 15f8238: Sheet names are limited to 31 code points, as in Excel, instead of 31 UTF-16 units. `validateSheetName`, the writer and `sanitizeSheetName` now accept a name such as 30 letters plus an emoji (Excel for Mac accepts it), and `sanitizeSheetName` cuts long names to 31 code points without splitting a surrogate pair. `History` stays reserved in any case (Excel refuses it), and `sanitizeSheetName` turns it into `Sheet`.
- f7e976d: `detectHeader` (and `importDataset` with `header: 'auto'`) now recognises a two-row header without merges, as CSV files have: a second all-text row whose text cells all sit on columns of typed data joins the header (`Region,Sales,Sales` over `,Q1,Q2` gives `Sales / Q1`, `Sales / Q2`). Two text rows that only fill the table together (`Name,Q1,` over `,Jan,Feb`) are also a two-row header. When the row under the header is all text but only partly fits, it stays data and the confidence is `'low'`.

## 2.0.0-beta.0

First beta of 2.0.0, on the `next` dist-tag. The 2.0.0 feature set is complete: everything in the 2.0.0-alpha releases below. Changes before 2.0.0 should be limited to fixes found in testing, including the manual conformance check in Excel and Numbers.

### Patch Changes

- 244577a: README: link the live playground (https://javascript-excel-playground.vercel.app/).

## 2.0.0-alpha.7

### Minor Changes

- 252a056: `fromDatasets` blocks take an optional `placement: 'below' | 'right'`. `'below'` (the default) is the existing behaviour. `'right'` puts a block on the previous block's top row, `gap` empty columns after its last column, with `offset.cols` and `offset.rows` adding to that. A `'below'` block after `'right'` blocks starts below the lowest of them, so blocks do not overlap. Existing calls give the same output as before.

### Patch Changes

- 938a6c6: `read` now returns to the event loop about every 16 ms while it parses, and feeds the decompressor in slices, so reading a large file on the main thread no longer freezes the page: frames render, timers and input run, and an abort from a timer or a click takes effect while the read is in flight. The resulting model is unchanged.
- 33ba222: `toUint8Array` and `toBlob` now return to the event loop about every 16 ms while they write, so a large export on the main thread no longer freezes the page: frames render, timers and input run, and an abort from a timer or a click takes effect while the write is in flight. The output bytes are unchanged.

## 2.0.0-alpha.6

### Minor Changes

- 07706d3: `importDataset` issues now name the field as it appears in `data` rows. With a schema, `TYPE`, `ERROR_CELL` and `DATE_ORDER_AMBIGUOUS` issues use the schema field name; they used the source column key. The new optional `column` property on `ImportIssue` holds the source column key (also set by `coerceColumns` and on `applyMapping`'s `REQUIRED`). A value that doesn't convert to a forced type in a required field gives one `TYPE` issue, no longer a `REQUIRED` issue as well. Issues on columns the mapping drops are left out.
  
  Migration: if you grouped issues by the source column key, group by `issue.column`.

### Patch Changes

- 8886d76: `fromTable` with `styles: 'computed'` now maps text and background colours that browsers report as `lab()`, `lch()`, `oklab()`, `oklch()` or `color()` (for example Tailwind v4 colours), converting them to sRGB. Before, only `rgb()`, hex and named colours were kept.

## 2.0.0-alpha.5

### Minor Changes

- 3fcf25b: `javascript-excel/render`: `setRowHeights(sheet, heights)` sets measured heights for rows without a stored height (a viewer's auto-fit). It grows rows only, clamped to 409 pt, and rebuilds the offsets from the first changed row. `hasStoredRowHeight(sheet, row)` tells which rows the file sized.

## 2.0.0-alpha.4

### Minor Changes

- 6ce413a: `importDataset` and `applyMapping`: a schema field without a column is now `null` in every row, and `columns` lists every schema field. An unmapped field's column has an empty title and letter, `type: 'empty'`, and its `field`. Rows always have the schema's shape, so validators such as Zod's `.nullable()` accept them; before this change the key was missing. A required field without a column still gives one `MAPPING_MISSING` issue, and is `null` in the rows.

## 2.0.0-alpha.3

### Minor Changes

- 4669375: New entry `javascript-excel/import` turns a user's `.xlsx` or `.csv` file into `{ columns, data }` with `importDataset`. It handles:
  
  - the format, detected from the bytes
  - the sheet: the first visible one, or one picked by name or index
  - the header row, detected (title rows skipped, multi-row headers flattened)
  - column types, inferred all-or-nothing, with explicit number and date locales
  - column mapping to a schema by name or alias
  - per-row issues with their cell refs, and `maxRows` / `preview`
  
  The building blocks are exported too: `detectHeader`, `inferColumnTypes`, `coerceColumns`, `parseNumber`, `parseDate`, `mapColumns` and `applyMapping`.
  
  Other additions:
  
  - `read` gains `maxRows`. Rows past it are skipped without tokenizing them, while merges and sheet views are still read. It comes with a `ROWS_TRUNCATED` warning.
  - `toDataset` gains `headerRows` and `join` for multi-row headers.
  - The worker client gains `importDataset`.
  - New error codes: `SHEET_NOT_FOUND`, and `VALIDATION_FAILED` (reserved for react-data-import).
- 68d2df8: New entry `javascript-excel/format`: `formatValue(value, numFmt, options)` and `formatCell(cell, options)` render values the way Excel shows them in a cell. They cover number-format sections, conditions and colours, digit placeholders, grouping and scaling, percent, scientific, fractions, text, `_x` spacing and `*x` fills, General, dates and times from serials (time-zone free), elapsed time, built-in ids and locale tags. Separators, month and day names and the short date come from `Intl` for the given locale.
- 7f50ecf: New entry `javascript-excel/render`: the render model a sheet viewer draws from. `createRenderSheet(workbook, sheet, options)` returns a handle with:
  - **geometry:** row and column offsets in pixels from prefix sums, plus hit testing;
  - **cells:** the merge map, concrete `#RRGGBB` styles cached per style object, resolved border edges, display text through an optional `format` hook (`formatCell` from `/format` fits), formula-bar text and hyperlink checks;
  - **navigation:** one-cell steps and Excel's Ctrl+arrow data edges;
  - **copy:** TSV/HTML builders and a selection summary.
  
  The core entry gains `resolveColor`, which resolves theme (with tint), indexed, RGB and automatic colours to ARGB.
- f0c9cf1: `toDataset` gains `skipTotals: 'auto' | boolean`. The default `'auto'` drops a trailing row whose formulas are all `SUBTOTAL(…)`, which is the totals row `fromDataset` writes. So `toDataset(read(write(fromDataset(ds))))` no longer returns the totals as a data row. Pass `skipTotals: false` to keep it.

### Patch Changes

- f26fe0c: `read` with `maxRows` decodes shared strings lazily. They are read after the sheets, and only up to the highest index the rows read use, so previews of string-heavy files no longer parse the whole shared strings table: 412 → 166 ms on a 100,000 × 10 sheet of unique strings. Without `maxRows` nothing changes.
- 21d9d36: A full package README: install, quick starts for writing, datasets, reading, CSV, HTML tables and the worker (each type-checked in CI), what ships, runtime support and links to the new guides. `DetectedFormat` is now spelled out as a union in the published types instead of referring to an internal alias; the type is unchanged.

## 2.0.0-alpha.2

### Minor Changes

- 8e8348f: Add the dataset builders:
  - `fromDataset({ columns, data }, options)`: `key`, `path` and function accessors; header groups as merged header cells; falsy (conditional) columns skipped; per-column `type` coercion, `numFmt`, `width` (including `'auto'`), `hidden` and styles.
  - Freeze and autofilter on the header rows, and a totals row with `SUBTOTAL` formulas whose cached values are computed from the data.
  - `fromDatasets` stacks several blocks on one sheet.
  - `toDataset(sheet)` reads a sheet back into `{ columns, data }` with null-prototype rows.
- e6a4a94: Add `javascript-excel/worker`: `exposeWorker()` for the app's two-line worker file and `createWorkerClient(worker)` with `write`, `read`, `toCsv` and `parseCsv`; progress, warnings and AbortSignal work across the boundary, results are transferred, errors keep their class and code. Performance: the shared strings table is written in chunks (no long main-thread block for large tables), CRC-32 uses slicing-by-8, and `onProgress` is throttled to one event per 50 ms.

### Patch Changes

- 46ad4e1: `fromDataset` shares style objects across rows (one per column, and one per column and `rowStyle` object for banding) instead of building a new one per cell. The writer then resolves each distinct style once from its identity cache. In a local run of 1M rows × 4 styled, banded columns, building went from 2.6 s to 0.5 s and writing from 11.7 s to 7.3 s.
- 6e37bc8: `dateToSerial`, and so the writer, now accepts 1899-12-31, Excel's day 0, as serials 0 to below 1. `serialToDate` returns time-only values on that day, so a time-only cell read back by `read()` can now be written again; it used to throw `INVALID_DATE`.
- 3d1b402: The `exports` map now names the type declarations explicitly: each subpath has `import: { types: "./dist/x.d.ts", default: "./dist/x.js" }` and `require: { types: "./dist/x.d.cts", default: "./dist/x.cjs" }`. TypeScript already found the declarations next to the JavaScript files; the explicit `types` conditions don't depend on that lookup.
- 65c5275: The writer's content-keyed style cache now applies only to styles made of plain objects. A style containing an object with `toJSON` (or another non-plain object) could share a cache key with a valid style and skip validation: an invalid colour `{ toJSON: () => "FF0000" }` was written as red instead of throwing `INVALID_STYLE`. Such styles are now resolved as they are.

## 2.0.0-alpha.1

### Minor Changes

- 6a8ee72: Add `javascript-excel/csv`: `parseCsv`, `readCsv`, `toCsv` and `toCsvBlob`. RFC 4180 parsing with delimiter detection, BOM and CRLF/LF/CR handling, lenient or strict modes, optional type inference, and an async `readCsv` with encoding detection and AbortSignal support. Serialization with quoting, BOM, ISO dates and a formula-injection guard that is on by default.
- 9f81c95: Add `javascript-excel/dom`:
  - `fromTable(table, options)` turns an HTML `<table>` into a sheet. It reads the rows of `<thead>`, then `<tbody>`, then `<tfoot>`, and turns `colspan`/`rowspan` into merges (including `rowspan="0"`). It understands `data-type`, `data-value` and `data-numfmt` hints, and skips hidden and `data-export-ignore` rows and cells.
  - In a cell, `<br>` becomes a newline with wrapping, and the first link becomes the cell's hyperlink, limited to `http`, `https` and `mailto` unless `hyperlinkSchemes` allows more.
  - Optional computed-style mapping covers bold, italic, underline, strike, colour, background (including a row's background) and explicit alignment. There are also header, freeze, autofilter and auto-width options, a per-cell hook, and `onWarning` for data that cannot be coerced or for dropped links.
  - `download(data, filename)` saves bytes, a Blob or a string through a temporary `<a download>` and an object URL, with no dependencies. The module never touches globals at import.
  
  Also adds the `HYPERLINK_DROPPED` warning code and the `AutoWidthOptions` type.
- 6e84545: Add the workbook model types and typed errors to the core entry. The model types (`Workbook`, `Sheet`, `Cell`, `CellInput`, `CellValue`, `Style`, `Font`, `Fill`, `Border`, `Alignment`, `NumFmt`, `Color`, `Theme`, `SheetView`, `PrintSetup`, `ColumnProps`, `RowProps`, `DocProperties`, `DefinedName` and the rest) are type-only, so they add no runtime code. Optional properties accept an explicit `undefined`, for projects using `exactOptionalPropertyTypes`. The errors are `ExcelError`, `ValidationError`, `FormatError`, `LimitError`, `CsvError` and `EnvironmentError`, with the `ExcelErrorCode` union and `isExcelError`, which also recognises errors from another ESM/CJS copy of the package or another realm. Internally, the package now has its own zip reader and writer built on the native `CompressionStream`/`DecompressionStream('deflate-raw')`, with no runtime dependencies; the zip codec is not part of the public API.
- bf744b1: Add `javascript-excel/read`: `read`, `readSheetNames`, `detectFormat` and `DEFAULT_READ_LIMITS`. Reads .xlsx (and .xlsm, and ISO 29500 Strict) into the workbook model: values, shared/inline/rich strings, cached formula values and formula text with shared formulas expanded, styles as shared frozen objects, merges, column widths, row heights, freeze panes, views, print setup, hyperlinks, defined names, document properties and both date systems. Untrusted input is bounded by measured limits (zip sizes and ratio counted on inflated bytes, XML depth, cells, shared strings), and the streaming XML tokenizer rejects DOCTYPE. .xls, .xlsb, .ods and encrypted files are rejected with UNSUPPORTED_FORMAT.
- 54d805b: Add the xlsx writer: `toUint8Array` and `toBlob`. It writes strings (shared or inline), numbers, booleans, dates (1900 and 1904 systems), error values, rich text, formulas with cached values and styled empty cells. It also writes the full style model: fonts, pattern and gradient fills, all border styles with a colour per side, alignment, protection, and built-in and custom number formats. Styles are layered sheet → column → row → cell and deduplicated. Sheet order, names, visibility, the active sheet, the default font and document properties are written too, and the model and options are validated with typed errors. Also adds `dateToSerial`, `serialToDate`, `mergeStyles` and the A1 address helpers, and exports the shared `BinaryInput`, `BlobType`, `AbortSignalLike` and `ExcelWarning` types from the core entry.
- 8ab2b97: The xlsx writer now writes sheet features:
  - column widths (characters, pixels or the new `'auto'`), column and row styles, row heights, hidden rows and columns, outline levels;
  - merges, autofilter, freeze panes and the sheet view (right-to-left, zoom, gridlines, selection), tab colours and default sizes;
  - hyperlinks, external or internal. External URLs are limited to `http`, `https` and `mailto` unless `hyperlinkSchemes` allows more;
  - defined names, and print setup: orientation, paper size, fit to page, scale, margins, print area and titles, headers and footers.
  
  These model fields are no longer ignored, and they are validated with the new `INVALID_SHEET_PROPERTY` and `INVALID_DEFINED_NAME` codes. An invalid sheet `state` now reports `INVALID_SHEET_PROPERTY` instead of `INVALID_SHEET_NAME`. This release also adds `cellText`, `validateSheetName` and `sanitizeSheetName`.

### Patch Changes

- bc50cd3: `serialToDate` accepts serials from 0 to below 1 in the 1900 date system (Excel's day 0, used for time-only values such as 0.5 = 12:00) and returns them on 1899-12-31. It used to throw `INVALID_DATE`.
