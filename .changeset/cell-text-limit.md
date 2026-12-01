---
"javascript-excel": minor
---

Long cell text can no longer make a read or an import run out of memory. A new read limit, `maxCellTextLength` (default 1,048,576 characters, 32 times Excel's own 32,767-character cell limit), refuses a shared string, inline string, `<v>` or formula text that is longer, with `LimitError` (`details.limit: 'maxCellTextLength'`), while the text streams in. It applies to `read`, `importDataset` (`limits.maxCellTextLength`, for xlsx and CSV) and the worker client, and `parseCsv`/`readCsv` take it as a CSV option alongside `maxFieldBytes`. Before, a 305 KB file with one 16,000,000-character shared string read under every limit, and `maxXmlTokenLength` (whose documentation now says so) never limited text.

Messages now quote an excerpt of long file and cell text instead of all of it: text over 128 characters becomes its first 64 characters, `…` and its length, in `importDataset` issues (`TYPE`, `DATE_ORDER_AMBIGUOUS`, `ERROR_CELL`), reader warnings that quote file text (`INVALID_CELL_REF`, `INVALID_SHARED_STRING`, `ROWS_TRUNCATED`, `MISSING_PART`, `BROKEN_OPTIONAL_PART`, `HYPERLINK_RANGE_REDUCED`, `CELL_OUT_OF_BOUNDS`) and XML and zip errors. Codes and fields (`ref`, `sheet`, `part`, `column`, `details`) are unchanged, and messages of 128 characters or less are as before. With the limit raised, 10,000 rows sharing a 16,000,000-character date cell used to exhaust a 4 GB heap through their TYPE messages; they now import in about 0.2 s with messages of at most 112 characters.

`importDataset` has a new option, `maxIssues` (default 100,000): past it, issues are counted in `meta.droppedIssues` (`{ total, byCode }`) instead of kept, except the first issue of each code, so every kind of issue, and an error whenever one occurred, is still listed.
