---
"javascript-excel": minor
---

`importDataset` and `coerceColumns`: a new column type `'day'` for calendar-day fields. Forced by `types` or a schema field's `type`, it converts like `'date'` and drops the time of day, giving 00:00 of the day in `dateZone`, so `toCsv` with `dates: 'iso'` writes `YYYY-MM-DD`. `'date'` is unchanged.
