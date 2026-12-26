---
"javascript-excel": patch
---

render: `createRenderSheet` no longer lists each tall merge in every 64-row bucket it covers (JSE-96). A small file of tall merges made it slow and memory-hungry: 4,000 full-column merges in a 25 KB file took about 1.8 s and 700 MB of heap (Node 26, Apple M2), and 30,000 tall merges about 17 s and 4.3 GB. Merges up to 16 buckets high (about 1,000 rows) are listed per bucket as before; a taller merge is listed only in its partly covered end buckets, and the run of buckets it covers fully is indexed by aligned blocks searched by binary search, so its cost no longer grows with its height. The 25 KB file now builds in about 10 ms with 0.4 MB retained; 100,000 tall merges with unaligned ends in about 0.4 s with 9.5 MB retained. Every render query (`mergeAt`, `renderCell`, `step`, `edge`, copy and stats) returns the same results as before.
