---
"javascript-excel": minor
---

Warnings: the warning cap no longer drops data-loss warnings (`isDataLossWarning`, new; for example `CSV_UNTERMINATED_QUOTE`, `CSV_ROWS_TRUNCATED`, `ROWS_TRUNCATED`, `INVALID_SHARED_STRING`, `MISSING_PART`, `UNSUPPORTED_PART`); past `maxWarnings` only informational warnings are dropped, the first 100 of each data-loss code are kept, and `WARNINGS_TRUNCATED` counts what was dropped in a new `dropped` field. `parseCsv`, `readCsv`, the worker's `parseCsv` and `importDataset` take `maxWarnings` (default 1,000). `MISSING_PART`, `BROKEN_OPTIONAL_PART` and `UNSUPPORTED_PART` carry a new `partKind` naming the kind of part.
Changed past the cap: for `read`, `WARNINGS_TRUNCATED` stays where the first warning was dropped, but data-loss warnings can now follow it, so it is not necessarily the last warning and `warnings.length` can exceed `maxWarnings + 1` (by up to 100 per data-loss code); 50 invalid cell references read with `maxWarnings: 10` gave 11 warnings and now give all 50. For CSV it stays last. Under the cap, results are unchanged apart from `partKind`.
