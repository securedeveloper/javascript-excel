---
"javascript-excel": patch
---

csv: `toCsv` and `toCsvBlob` now pass the text of error values (`{ error }`, bare, as a cell's `value` or as a formula's cached value) through the formula-injection guard, like every other text field (JSE-102). Before, an error value whose text started with `=`, `+`, `-`, `@`, TAB or CR was written as given, so a model built from untrusted data could put a formula into the CSV. With `escapeFormulas` on (the default) such text now gets a leading `'`. Output is unchanged for every error code (they all start with `#`), for any other error text that does not start with one of those characters, and for any input with `escapeFormulas: false`. No call newly throws.
