---
"javascript-excel": minor
---

Behaviour correction for the `'day'` column type (`importDataset`, `coerceColumns`): `'day'` now takes the day as written for ISO text with an explicit offset or `Z`; 2.3.0 took the day of the instant in `dateZone`. With `dateZone: 'utc'`, `2026-10-31T00:00:00+01:00`, `2026-10-31T00:30:00+02:00` and `2026-10-31 00:00:00+01:00` were 2026-10-30 and `2026-10-31T23:30:00-05:00` was 2026-11-01; all four are now 2026-10-31, at 00:00 of that day in `dateZone`, so a midnight reading with an offset no longer lands on the day before. This applies to every offset form the ISO parser accepts (`T` or space, optional seconds and fraction, `Z`, `±hh:mm`, `±hhmm`), in CSV fields and xlsx text cells. `'date'` and `'datetime'` are unchanged and keep the instant; text without an offset, `Date` values (including xlsx date cells), `dates: 'serial'`, two-digit years and time-only cells are unchanged, and text the parser refuses is still `null` with a `TYPE` issue.
