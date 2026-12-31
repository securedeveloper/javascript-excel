---
"javascript-excel": patch
---

render: `createRenderSheet` clamps row heights and column widths to Excel's limits, so the geometry it reports (`rowTop`, `rowHeight`, `colLeft`, `colWidth`, `rowAt`, `colAt`) is always finite (JSE-97). A row height is at most 409 pt and a column width at most 255 characters (`{ wpx }` at most the pixel width of 255 characters); a negative size gives 0; a size that is not a finite number gives the sheet's default; a default row height that is not finite or 0 or less gives 15 pt, and such a default column width gives 8.43 characters.

Behaviour change: for a workbook with sizes outside these limits, the render model now reports the clamped sizes. For example, a 410 pt row is 545.33 px instead of 546.67 px, a column of 1,000,000 characters is 1,790 px instead of 7,000,005 px, a `NaN` or `Infinity` size no longer makes every offset `NaN`, and a default row height of 0 gives 20 px rows instead of hiding every row without its own height. Geometry is unchanged for every size inside the limits. `read()` is unchanged: the workbook model keeps the file's numbers.
