/**
 * ReadLimits.maxTotalTextLength (JSE-63): one budget per call for text taken
 * again. A string's first use is free (distinct file text is bounded by the
 * byte limits); each further use is charged its length: a shared-string
 * reference after the first (internal/read/sheet.ts), a title joined from a
 * multi-row header and a deduplicated dataset key, each a new string (dataset.ts),
 * a hyperlink target per link after the
 * first (sheet.ts), the formula text of each cell that shares a formula beyond
 * the cell that defines it (JSE-91, sheet.ts formula()), and in the worker client the row keys structured clone
 * writes per row object (worker.ts, chargeRowKeys below). Internal.
 */

import { LimitError } from "../errors";
import type { RichText } from "../model";

export class TextBudget {
  /** Characters charged so far. */
  used = 0;

  constructor(readonly max: number) {}

  /** Adds `n` characters; throws LimitError once the total passes `max` (`details.value` is the new total). */
  charge(n: number): void {
    this.used += n;
    if (this.used > this.max) {
      throw new LimitError(
        "LIMIT_EXCEEDED",
        `The text taken more than once (shared strings used again, shared formula text, dataset keys, hyperlink targets used again, worker copies) passes maxTotalTextLength (${this.max}) characters.`,
        { details: { limit: "maxTotalTextLength", value: this.used, max: this.max } },
      );
    }
  }
}

/** Characters of a cell's text: a string's length, or the sum of a rich text's runs. */
export function textLength(v: string | RichText): number {
  if (typeof v === "string") return v.length;
  let n = 0;
  for (const r of v.richText) n += r.text.length;
  return n;
}

/** Key length a row object's copy may repeat for free (worker client, JSE-63). */
const LONG_KEY = 256;

/**
 * What structured clone multiplies that the call did not charge already (worker client, JSE-63):
 * the property names of row objects. Each row object of a dataset-shaped result is written with
 * all its keys, so the copy holds the keys once per row. Ordinary keys cost about what a cell
 * costs and are bounded by maxCells, so only the part of each key past LONG_KEY (256)
 * characters is charged, times (rows - 1), from the columns and the row count alone (no walk
 * over the result). String values repeated by reference were charged when they were taken
 * (shared strings, hyperlink targets, built keys); a `read` result's cells carry only the model's
 * fixed short field names and a `parseCsv` result has arrays, so neither is charged here.
 * A shared formula's text, copied once per cell, was charged when each cell took it (JSE-91).
 */
export function chargeRowKeys(result: { columns: ReadonlyArray<{ key: string }>; data: readonly unknown[] }, budget: TextBudget): void {
  if (budget.max === Number.POSITIVE_INFINITY || result.data.length < 2) return;
  let long = 0;
  for (const c of result.columns) long += Math.max(0, c.key.length - LONG_KEY);
  if (long > 0) budget.charge(long * (result.data.length - 1));
}
