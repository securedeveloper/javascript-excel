/**
 * The warning cap shared by the xlsx reader and the CSV parser (docs/api.md
 * §7.3). Internal.
 *
 * Until `max` warnings are kept, every warning is kept, as in 2.0.0. After
 * that, informational warnings are dropped, and a data-loss warning is still
 * kept while fewer than DATA_LOSS_PER_CODE of its code have been kept since
 * the start. So the list stays bounded (at most `max`, plus one
 * WARNINGS_TRUNCATED, plus DATA_LOSS_PER_CODE per data-loss code), and every
 * kind of data loss that occurred is in it.
 */

import { DATA_LOSS_PER_CODE, isDataLossWarning, type DroppedWarnings, type ExcelWarning, type ExcelWarningCode } from "../warnings";

export class WarningCap {
  readonly warnings: ExcelWarning[] = [];
  /** Null until the first drop. */
  dropped: DroppedWarnings | null = null;
  private full = false;
  private readonly kept = new Map<ExcelWarningCode, number>();

  constructor(private readonly max: number) {}

  /**
   * Keeps or counts `w`. Returns true when it was kept; `firstDrop` is called
   * once, at the first warning that is not.
   */
  add(w: ExcelWarning, firstDrop?: (dropped: DroppedWarnings) => void): boolean {
    const loss = isDataLossWarning(w.code);
    if (!this.full && this.warnings.length >= this.max) this.full = true;
    const n = loss ? (this.kept.get(w.code) ?? 0) : 0;
    if (this.full && (!loss || n >= DATA_LOSS_PER_CODE)) {
      const first = this.dropped === null;
      const d = (this.dropped ??= { total: 0, dataLoss: 0, byCode: {} });
      d.total++;
      if (loss) d.dataLoss++;
      d.byCode[w.code] = (d.byCode[w.code] ?? 0) + 1;
      if (first) firstDrop?.(d);
      return false;
    }
    if (loss) this.kept.set(w.code, n + 1);
    this.warnings.push(w);
    return true;
  }
}

/** Validates a `maxWarnings` value as `read` does for `limits.maxWarnings`. */
export function checkMaxWarnings(name: string, v: unknown): void {
  if (typeof v !== "number" || !(v > 0)) throw new TypeError(`${name} must be a positive number`);
}
