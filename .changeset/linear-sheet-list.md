---
"javascript-excel": minor
---

`read` and `readSheetNames` no longer take minutes on a workbook that declares a very large number of sheets (80,000 entries in a 1 MB file blocked for 26 s): the sheet list, hyperlink relationships and overlapping column ranges are now read in linear time, the abort signal is checked throughout, and a new limit, `maxSheets` (default 10,000), refuses a workbook that declares more sheets with `LimitError` while its workbook part is parsed.

New limit `maxItems` (default 10,000,000) counts what a read builds besides cells: column and row properties, merges, hyperlinks, selections, defined names, style records, custom properties and rich-text runs, across all sheets. Without it, many sheet entries naming one small part, or one column definition spanning every column, could build gigabytes. A workbook that builds more such items than the limit is now refused with `LimitError` (`details.limit: 'maxItems'`); raise it with `limits: { maxItems: ... }`. `maxCells` still counts only cells, as before.
