---
"javascript-excel": patch
---

CSV: a quoted field is no longer built past the field limits before it is refused. Once a quoted field is longer than min(`maxFieldBytes`, `maxCellTextLength`) characters, `parseCsv`, `readCsv`, `importDataset` on CSV and the worker client count the rest of it instead of building it, and refuse it with the same `LimitError` as before (same message and `details`, including the field's actual size in `details.value`). Before, a single quoted field of escaped quotes (`""`) took about 18 bytes of memory per input byte before the check: a 60 MiB field peaked at 1.25 GB. No change to what is read or to any error; no new option or error code.
