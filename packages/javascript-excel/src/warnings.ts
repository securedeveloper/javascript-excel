/**
 * Warnings (docs/api.md §7.3).
 *
 * The reader and the CSV parser collect warnings for damage they can recover
 * from, instead of throwing. Each warning is plain data.
 */

/** Every warning code the library reports. */
export type ExcelWarningCode =
  // xlsx reader
  | "UNSUPPORTED_PART"
  | "INVALID_STYLE_INDEX"
  | "INVALID_SHARED_STRING"
  | "CELL_OUT_OF_BOUNDS"
  | "INVALID_CELL_REF"
  | "DUPLICATE_CELL"
  | "INVALID_DATE_SERIAL"
  | "SHARED_FORMULA_UNRESOLVED"
  | "MISSING_PART"
  | "BROKEN_OPTIONAL_PART"
  | "HYPERLINK_RANGE_REDUCED"
  | "SPLIT_PANE_IGNORED"
  | "ROWS_TRUNCATED"
  // builders
  | "COERCION_FAILED"
  | "NON_FINITE_NUMBER"
  | "HYPERLINK_DROPPED"
  // CSV parser
  | "CSV_UNTERMINATED_QUOTE"
  | "CSV_STRAY_QUOTE"
  | "CSV_FIELD_COUNT"
  | "CSV_INVALID_ENCODING"
  | "CSV_ROWS_TRUNCATED"
  // any collector
  | "WARNINGS_TRUNCATED";

/**
 * The kind of package part a `MISSING_PART`, `BROKEN_OPTIONAL_PART` or
 * `UNSUPPORTED_PART` warning is about. The names are the last segment of the
 * OOXML relationship type (`.../relationships/worksheet` is `'worksheet'`),
 * in camelCase for the document-property parts. The kinds the package scan
 * adds are named for what they are: `'activeX'` (ActiveX controls),
 * `'embeddedPackage'` (embedded files), `'customUI'` (ribbon customisation),
 * `'webExtension'` (Office web add-ins), `'invalidPartName'` (a part name,
 * relationship target, Override PartName or relationship OPC forbids) and `'unreferencedPart'` (a part no relationship reaches).
 * `'externalTarget'` (since 2.6) is any relationship that is not a hyperlink
 * and is external, or may be read as external (an odd or duplicate
 * TargetMode, an internal target with a URI scheme, `//` or a backslash),
 * whatever its kind, such as a linked picture Excel fetches when the file
 * is opened. Kinds may be added in a minor
 * release, so a `switch` over it needs a `default` branch.
 */
export type ExcelPartKind =
  // parts the reader reads
  | "worksheet"
  | "sharedStrings"
  | "styles"
  | "theme"
  | "coreProperties"
  | "extendedProperties"
  | "customProperties"
  // parts the model does not represent (UNSUPPORTED_PART)
  | "drawing"
  | "vmlDrawing"
  | "comments"
  | "threadedComment"
  | "pivotTable"
  | "pivotCacheDefinition"
  | "table"
  | "oleObject"
  | "ctrlProp"
  | "image"
  | "vbaProject"
  | "externalLink"
  | "connections"
  | "queryTable"
  | "slicer"
  | "slicerCache"
  | "timeline"
  | "chartsheet"
  | "dialogsheet"
  | "macrosheet"
  // found by the package scan, wherever they sit (UNSUPPORTED_PART, since 2.5)
  | "activeX"
  | "embeddedPackage"
  | "customUI"
  | "webExtension"
  | "invalidPartName"
  | "unreferencedPart"
  // a relationship to a target outside the package (UNSUPPORTED_PART, since 2.6)
  | "externalTarget";

/** What the warning cap left out; on `WARNINGS_TRUNCATED` only. */
export interface DroppedWarnings {
  /** Warnings not recorded, in total. */
  total: number;
  /**
   * Of those, data-loss warnings (see `isDataLossWarning`). They are dropped only
   * after the first 100 of their code were kept, so every
   * kind of data loss that occurred is still in the list at least once.
   */
  dataLoss: number;
  /** Warnings not recorded, per code. */
  byCode: Partial<Record<ExcelWarningCode, number>>;
}

/** A recoverable problem found while reading or building. */
export interface ExcelWarning {
  code: ExcelWarningCode;
  message: string;
  /** Zip part, e.g. `'xl/worksheets/sheet2.xml'`. */
  part?: string | undefined;
  sheet?: string | undefined;
  /** Cell or range, e.g. `'B3'`. For CSV, the cell the record and field map to. */
  ref?: string | undefined;
  /** On `MISSING_PART`, `BROKEN_OPTIONAL_PART` and `UNSUPPORTED_PART`: the kind of part. */
  partKind?: ExcelPartKind | undefined;
  /**
   * On `UNSUPPORTED_PART` with `partKind` `'unreferencedPart'` or
   * `'invalidPartName'` (since 2.5): every such name, in the order found
   * (`part` is the first). With `'externalTarget'` (since 2.6): every
   * relationships part that holds such a relationship, in the order the
   * package scan reads them. Each is a zip entry name, at most once, so the
   * list is bounded by `maxEntries`.
   */
  parts?: string[] | undefined;
  /**
   * On `UNSUPPORTED_PART` with `partKind` `'externalTarget'` (since 2.6): the
   * relationship types of those relationships, the first 16 distinct ones
   * (compared without regard to case), each as written when it is at most
   * 128 characters, else its first 64, `…` and its length. Targets are never
   * included.
   */
  relationshipTypes?: string[] | undefined;
  /**
   * On `WARNINGS_TRUNCATED`: counts of the warnings that were not recorded. The
   * counts are final in the returned `warnings` only. `read` calls `onWarning`
   * with this warning at the first drop: on the main thread it is the same object,
   * updated until the read ends; through the worker client it is a copy taken at
   * that moment (`total: 1`).
   */
  dropped?: DroppedWarnings | undefined;
}

/**
 * Which codes mean that data was lost: a value was dropped, replaced, cut or
 * decoded wrongly, or rows or parts are missing (docs/api.md §7.3). The others
 * are informational: the data is all there, perhaps in another form.
 * Typed as a full record, so a new code cannot be added without classifying it.
 */
export const WARNING_DATA_LOSS: Readonly<Record<ExcelWarningCode, boolean>> = Object.freeze({
  UNSUPPORTED_PART: true,
  INVALID_STYLE_INDEX: false,
  INVALID_SHARED_STRING: true,
  CELL_OUT_OF_BOUNDS: true,
  INVALID_CELL_REF: true,
  DUPLICATE_CELL: true,
  INVALID_DATE_SERIAL: false,
  SHARED_FORMULA_UNRESOLVED: true,
  MISSING_PART: true,
  BROKEN_OPTIONAL_PART: true,
  HYPERLINK_RANGE_REDUCED: true,
  SPLIT_PANE_IGNORED: false,
  ROWS_TRUNCATED: true,
  COERCION_FAILED: false,
  NON_FINITE_NUMBER: true,
  HYPERLINK_DROPPED: true,
  CSV_UNTERMINATED_QUOTE: true,
  CSV_STRAY_QUOTE: false,
  CSV_FIELD_COUNT: false,
  CSV_INVALID_ENCODING: true,
  CSV_ROWS_TRUNCATED: true,
  WARNINGS_TRUNCATED: false,
});

/** Data-loss warnings of one code kept past `maxWarnings`, counted from the start of the read. */
export const DATA_LOSS_PER_CODE = 100;

/**
 * True when the warning (or code) means data was lost: a value was dropped,
 * replaced, cut or decoded wrongly, or rows or parts are missing. The warning
 * cap never hides a kind of data loss, so checking every returned warning is
 * enough to refuse a damaged file. Unknown codes give false.
 */
export function isDataLossWarning(warning: ExcelWarning | ExcelWarningCode): boolean {
  const code = typeof warning === "string" ? warning : warning.code;
  return Object.prototype.hasOwnProperty.call(WARNING_DATA_LOSS, code) && WARNING_DATA_LOSS[code];
}
