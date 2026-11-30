---
"javascript-excel": minor
---

Warnings: the warning cap no longer drops data-loss warnings (such as `CSV_UNTERMINATED_QUOTE`, `CSV_ROWS_TRUNCATED`, `ROWS_TRUNCATED`, `INVALID_SHARED_STRING`, `MISSING_PART`); past `maxWarnings` only informational ones are dropped, the first 100 of each data-loss code are kept, and `WARNINGS_TRUNCATED` counts what was dropped in a new `dropped` field. New `isDataLossWarning` helper; `parseCsv`, `readCsv`, the worker's `parseCsv` and `importDataset` take `maxWarnings` (default 1,000).
`MISSING_PART`, `BROKEN_OPTIONAL_PART` and `UNSUPPORTED_PART` warnings carry a new `partKind` field naming the kind of part (`'worksheet'`, `'sharedStrings'`, `'styles'`, `'theme'`, …).
