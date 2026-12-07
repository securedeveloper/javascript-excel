---
"javascript-excel": minor
---

`importDataset` now lists, in `meta.droppedIssues.errorRows`, the spreadsheet row numbers of every row that had at least one `error` issue dropped by `maxIssues`, also when another error of the same row was kept (ascending, without duplicates; present only when a dropped issue had severity `error`). Before, a consumer that leaves out rows with an error could not tell which rows past the cap were bad, because dropped issues were only counted. Nothing else in the output changes, and without `maxIssues` being reached the output is identical.
