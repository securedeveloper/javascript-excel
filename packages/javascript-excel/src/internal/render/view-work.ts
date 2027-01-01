/**
 * @internal Work counters for tests of the render model's view overrides:
 * `rowsRebuilt` and `colsRebuilt` count offset-table entries rewritten by a
 * setter, `orderRows` each entry of a row order checked, `mergeChecks` each
 * merge checked against a row order's range, and `comparisons` each
 * comparison `sortedRows` makes. Never read by the library itself.
 */
export const __viewWork = { rowsRebuilt: 0, colsRebuilt: 0, orderRows: 0, mergeChecks: 0, comparisons: 0 };
