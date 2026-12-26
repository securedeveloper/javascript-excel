---
"javascript-excel": patch
---

`createWorkerClient`: worker clients that share one worker no longer receive each other's results. Every client numbered its requests from 1, so two clients created on the same worker issued the same ids: a client could resolve with the other client's result (another workbook), reject with an `AbortError` when the other client aborted, and aborting a call in one client cancelled the other client's call in the worker. Request ids now come from one counter per copy of the library in a JavaScript realm, shared by every client and starting at a random offset, so clients of one copy never issue the same id and clients of other copies or realms posting to one worker are unlikely to. No API or message change: clients and workers of any 2.x version keep working together.
