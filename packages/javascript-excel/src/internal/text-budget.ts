/**
 * ReadLimits.maxTotalTextLength (JSE-63): one budget per call for text taken
 * again. A string's first use is free (distinct file text is bounded by the
 * byte limits); each further use is charged its length: a shared-string
 * reference after the first (internal/read/sheet.ts), a deduplicated dataset
 * key and, per data row after the first, a key's length past 256 characters
 * (dataset.ts), a hyperlink target per link after the
 * first (sheet.ts), and each repeated string value the worker client posts
 * (worker.ts, chargeCopies below). Internal.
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
        `The text taken more than once (shared strings used again, dataset keys, hyperlink targets used again, worker copies) passes maxTotalTextLength (${this.max}) characters.`,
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

/**
 * Charges what structured clone copies more than once in `root`: it writes a
 * string once per reference, but an object once (later references point back
 * to it). So every string value reached a second time through a different
 * reference is charged its length, and an object reached again is not walked
 * again (a rich-text value shared by many cells is copied once). Property
 * names are not charged: the model's own names are fixed and bounded by
 * maxCells, and a dataset row's keys (header text) are charged per row by
 * the dataset already for their length past 256 characters (toDatasetDetailed),
 * which stands for their copies; shorter keys are bounded like the model's names.
 * A Set of the values seen: V8 keeps a string's hash on the string, so a
 * value shared by many references is hashed once, and hashing a distinct
 * value costs what the value's memory already cost. The signal is consulted
 * every 4,096 objects. With the budget turned off (`Infinity`) nothing is walked.
 */
export function chargeCopies(root: unknown, budget: TextBudget, checkAbort?: () => void): void {
  if (budget.max === Number.POSITIVE_INFINITY) return; // turned off: nothing to charge
  const strings = new Set<string>();
  const objects = new Set<object>();
  const stack: unknown[] = [root];
  let walked = 0;
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === "string") {
      if (strings.has(v)) budget.charge(v.length);
      else strings.add(v);
      continue;
    }
    if (typeof v !== "object" || v === null) continue;
    if (objects.has(v)) continue;
    objects.add(v);
    if ((++walked & 4095) === 4095) checkAbort?.();
    if (v instanceof Date || ArrayBuffer.isView(v) || v instanceof ArrayBuffer) continue;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) stack.push(v[i]);
    } else if (v instanceof Map) {
      for (const [k, x] of v) stack.push(k, x);
    } else if (v instanceof Set) {
      for (const x of v) stack.push(x);
    } else {
      const o = v as Record<string, unknown>;
      for (const k of Object.keys(o)) stack.push(o[k]);
    }
  }
}
