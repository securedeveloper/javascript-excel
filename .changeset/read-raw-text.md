---
"javascript-excel": minor
---

`read` has a new opt-in option, `rawText: true`, which adds `cell.rawText` to number and ISO-date cells: the `<v>` text exactly as stored in the file (for example `50.30`, `1E-7` or `1234567890123456789`), while `value` and `type` stay as before. Without the option the result is unchanged.
