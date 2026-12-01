---
"javascript-excel": minor
---

Import: new `ImportLocale.twoDigitYearPivot` (and `parseDate`'s `twoDigitYearPivot` option) accepts numeric text dates with a two-digit year, such as `31.10.26` with `dateOrder: 'DMY'` or `10/31/26` with `'MDY'`, for CSV fields and xlsx text cells. A year `yy` below the pivot is `20yy`, the rest `19yy`; `30` is Excel's rule. Off by default, so nothing changes without it; `'YMD'` and `dateOrder: 'auto'` never read two-digit years (an 'auto' column with them stays text with a `DATE_ORDER_AMBIGUOUS` issue).
