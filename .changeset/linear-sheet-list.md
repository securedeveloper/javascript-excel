---
"javascript-excel": minor
---

`read` and `readSheetNames` no longer take minutes on a workbook that declares a very large number of sheets (80,000 entries in a 1 MB file blocked for 26 s): the sheet list, hyperlink relationships and overlapping column ranges are now read in linear time, the abort signal is checked throughout, and a new limit, `maxSheets` (default 10,000), refuses a workbook that declares more sheets with `LimitError` while its workbook part is parsed.
