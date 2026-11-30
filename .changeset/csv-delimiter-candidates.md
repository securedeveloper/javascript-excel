---
"javascript-excel": minor
---

CSV: new `delimiterCandidates` read option (`parseCsv`, `readCsv`, the worker's `parseCsv` and `importDataset`) sets which delimiters `delimiter: 'auto'` chooses from and in which order; when the file does not separate them, the first listed one wins, so `[';', ',', '\t']` keeps a one-column file with decimal commas in one column.
