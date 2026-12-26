---
"javascript-excel": patch
---

render: `createRenderSheet` no longer stores each merge once per 64 rows it covers (JSE-96). A small file of tall merges made it slow and memory-hungry: 4,000 full-column merges in a 25 KB file took about 1.8 s and 700 MB of heap (Node 26, Apple M2), and the column maximum of 16,384 about 10 s and 5 GB. Merges are now indexed by aligned row blocks, so each merge is stored a bounded number of times whatever its height, and a cell lookup is a binary search. The same file builds in about 10 ms with under 1 MB retained. Every render query (`mergeAt`, `renderCell`, `step`, `edge`, copy and stats) returns the same results as before.
