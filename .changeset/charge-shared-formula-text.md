---
"javascript-excel": patch
---

`read`: shared formula text now counts against `limits.maxTotalTextLength`. The cell that defines a shared formula holds its text for free; every other cell that shares it is charged the length of the formula text it gets, whether a copy with shifted references or, for a formula without relative references, the same text again. Before, a 53 KB file with one 8,189-character formula shared by 10,000 cells made `read` build 160 million characters of formula text, and the same formula without relative references shared by 50,000 cells (255 KB) became a 392 MB worker message; larger files of that shape ran out of memory instead of failing with an error.

Behaviour change: with formulas on (the default), `read` and the worker client's `read` now reject a workbook whose shared formula text, together with the other repeated text the limit already counts, passes `maxTotalTextLength` (256 Mi characters by default) with `LimitError` `LIMIT_EXCEEDED` and `details.limit: "maxTotalTextLength"`. At the default that takes, for example, more than 4.4 million cells sharing formulas of 60 characters; raise the limit, or pass `Infinity`, for such a workbook. `read` with `formulas: false`, `importDataset` and `inspect` build no formula text and are not affected. No new option or error code.
