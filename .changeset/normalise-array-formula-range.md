---
"javascript-excel": patch
---

Writer: an array formula's range (`arrayRef`) is now written in normal form and must start at the formula's own cell (JSE-101). Before, the text was only checked to be an A1 cell or range and was written as given, so `a1:b2`, `$A$1:$B$2` or `B2:A1` reached the file unchanged, and a range anchored at another cell (for example `D1:D2` on cell `E1`, or `A1:C3` on `B2`) gave a file in which LibreOffice drops the cell. The writer now writes the range upper case, without `$` and with the top-left corner first, keeping a one-part input as one part and a two-part input as two parts, so every input that was already in that form gives the same bytes as before. Documented in `docs/api.md` §3.4.2.

Behaviour change: `toUint8Array`, `toBlob` and the worker client's write throw `ValidationError` `INVALID_REF` (`details: { sheet, ref }`, `ref` being the cell) when the normalised range does not start at the formula's cell, where earlier versions wrote a file. An `arrayRef` in lower case, with `$` or with reversed corners is written in normal form, so reading the file back returns the normal form (`a1:b2` on `A1` used to come back as `a1:b2`, now as `A1:B2`). The reader is unchanged and still returns a file's range as found.
