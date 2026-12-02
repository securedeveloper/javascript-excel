---
"javascript-excel": minor
---

`readCsv` can now tell whether an upload is text, within limits. All new options are off by default, so files 2.4 read are read the same way.

- `rejectBinary: true` scans the decoded text once, before any record is parsed, and refuses a control character that text files do not contain with `FormatError` `CSV_BINARY_INPUT` (`details: { offset, byteOffset?, codePoint, encoding? }`, never file text). Refused: U+0000–U+0008, U+000E–U+001A, U+001C–U+001F and DEL; TAB, LF, CR, VT, FF and ESC are allowed. U+0080–U+009F are refused only in text decoded as Windows-1252, where they come from its undefined bytes. A PNG, PDF or zip renamed `.csv` is refused at its first control byte.
- `encoding: 'auto'`: a UTF-8 or UTF-16 BOM still wins; otherwise strict UTF-8, then strict Windows-1252 (0x81, 0x8D, 0x8F, 0x90 and 0x9D are not text). Bytes that are neither, or invalid after their BOM, throw `FormatError` `CSV_INVALID_ENCODING` (`details: { encodings, byteOffset? }`) instead of being replaced. UTF-16 without a BOM is not guessed.
- The result has a new `encoding` field for byte input: the encoding used, by its WHATWG name (`'utf-8'`, `'utf-16le'`, `'utf-16be'`, `'windows-1252'`, …). `importDataset` reports the one `'auto'` chose in `meta.encoding`.
- `maxInputBytes` refuses larger binary input with the same `LimitError` as `ReadLimits.maxInputBytes` for xlsx; a `Blob` is checked by its size before it is read. `importDataset` applies `limits.maxInputBytes` to CSV when it is given (CSV stays unlimited by default).
- `keepRows: false` (also for `parseCsv`) parses and checks every record, with the same limits, strict mode and warnings, but keeps none, so a check of a large upload holds only its bytes, its text and one record.
- `importDataset` takes `rejectBinary` for CSV input, and the worker client's `parseCsv` passes the new options through.
