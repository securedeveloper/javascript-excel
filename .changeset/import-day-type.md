---
"javascript-excel": minor
---

`importDataset` and `coerceColumns`: a new column type `'day'` for calendar-day fields. Forced by `types` or a schema field's `type`, it converts like `'date'` and drops the time of day, giving 00:00 of the day in `dateZone`, so `toCsv` with `dates: 'iso'` and the same `dateZone` writes `YYYY-MM-DD`. A time-only xlsx cell (1900 system) is not a day: `null` with a `TYPE` issue. `'date'` is unchanged. `ColumnType`, and so `ImportedColumn.type`, can now be `'day'`: an exhaustive `switch` or `Record` over `ColumnType` needs a case for it.
