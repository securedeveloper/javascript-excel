/** Reader limit defaults, re-exported as DEFAULT_READ_LIMITS from /read. Internal. */

import type { ReadLimits } from "../../read";

/** Default limits (docs/api.md §5.2; the measurements behind each value are listed there). */
export const DEFAULT_LIMITS: Readonly<Required<ReadLimits>> = Object.freeze({
  maxInputBytes: 256 * 1024 * 1024,
  maxEntries: 10_000,
  maxEntryBytes: 512 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
  maxRatio: 1000,
  maxXmlDepth: 64,
  maxXmlTokenLength: 16 * 1024 * 1024,
  maxSheets: 10_000,
  maxCells: 10_000_000,
  maxItems: 10_000_000,
  maxSharedStrings: 5_000_000,
  maxCellTextLength: 1_048_576,
  maxColumns: 16_384,
  maxWarnings: 1000,
  maxTotalTextLength: 256 * 1024 * 1024,
});

