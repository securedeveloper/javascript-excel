---
"javascript-excel": patch
---

`importDataset`, `inferColumnTypes` and `coerceColumns` work on each distinct cell text once per column instead of once per cell (JSE-61). Before, one long text referenced by many cells, such as a shared string of 1,048,576 spaces in 100,000 rows of one column (a 53 KB file), was trimmed and parsed again in every cell: 106 seconds with the event loop blocked. It now takes well under a second. Texts longer than 64 characters are cached per column for one pass only, so the cache never outlives the call and holds at most one entry per distinct text of the column; a cached date is copied for each cell, so no two cells share a `Date`. `importDataset` also consults its `signal` every 4,096 cells while it infers and converts column types and checks required fields, and checks each long text for blankness once there too; before, an abort was only noticed after the whole conversion. Results are unchanged: types, data and issues are the same as in 2.6.0.
