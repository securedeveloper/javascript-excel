---
"javascript-excel": minor
---

`read` no longer takes minutes on a file with one very long XML tag or comment (a single attribute value of tens of megabytes took over 3 minutes of CPU): such tokens are now read in linear time, and a new limit, `maxXmlTokenLength` (default 16 Mi characters, far above any real workbook), refuses a longer tag, comment, CDATA section or processing instruction with `LimitError` while it is read.
