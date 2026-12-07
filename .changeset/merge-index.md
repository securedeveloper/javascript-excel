---
"javascript-excel": patch
---

Header detection, multi-row header titles and package relationship ids no longer scan every merged range or every relationship for each cell or relationship. Merges are indexed once per scanned row and relationships are looked up in a map, so a sheet with tens of thousands of merges is no longer quadratic. The detected header rows, titles, keys and relationship ids are unchanged.
