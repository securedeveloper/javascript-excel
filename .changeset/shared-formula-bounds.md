---
"javascript-excel": minor
---

Shared formulas no longer multiply a small file into minutes of work and gigabytes of memory. A master formula longer than 8,192 characters (Excel's own formula limit) is no longer expanded into the cells that share it: they keep their cached values, with `SHARED_FORMULA_UNRESOLVED` naming the master cell and its length. Before, a 3 KB file with a 1,048,576-character master shared by 100 cells took 15 s and 3.1 GB in `read`, and with 1,000 cells ran out of memory; it now reads in about 0.1 s. Each shifted copy of a shared formula now counts against `maxCellTextLength` like any other cell text, and is refused (`LimitError`, `details.ref` naming the cell) before it is built. Shifting itself scans the master once and builds each copy once as a flat string, so 1,000 × 100 cells sharing a 999-character formula read with formulas in about 1.3 s and 240 MB instead of 5.4 s and 1.9 GB.

`importDataset` uses cell values, so it no longer shifts shared formulas at all: the cells that share one carry the master's text, which tells the same as each shifted copy whether a cell has a formula and whether the totals row is `SUBTOTAL(…)` (`skipTotals: 'auto'`). Its results are unchanged. The 1,000 × 100 file above imports in 0.35 s and 140 MB instead of 5.4 s and 1.9 GB, and 10,000 × 90 such cells in 2.4 s instead of no result after 10 minutes.
