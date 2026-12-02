/**
 * Per-read state shared by the part parsers: the zip, the limits, the
 * warning collector, the abort signal and progress reporting. Internal.
 */

import { FormatError, LimitError } from "../../errors";
import type { ExcelPartKind, ExcelWarning, ExcelWarningCode } from "../../warnings";
import { excerpt } from "../excerpt";
import { WarningCap } from "../warning-cap";
import { throwIfAborted, type SignalLike } from "../zip/bytes";
import type { ZipEntryInfo, ZipReader } from "../zip/read";
import { XmlTokenizer, type XmlHandler } from "./xml-reader";
import { throttleProgress } from "../progress";
import { createYielder } from "../yield";

export interface ReaderLimits {
  maxXmlDepth: number;
  maxXmlTokenLength: number;
  maxSheets: number;
  maxItems: number;
  maxCells: number;
  maxSharedStrings: number;
  maxCellTextLength: number;
  maxColumns: number;
  maxWarnings: number;
}

export interface ProgressInfo {
  phase: "prepare" | "styles" | "sheets" | "zip" | "unzip" | "parse";
  sheet?: string | undefined;
  ratio: number;
}

export interface TextDecoderLike {
  decode(input?: Uint8Array, options?: { stream?: boolean }): string;
}
type TextDecoderCtor = new (label?: string, options?: { fatal?: boolean }) => TextDecoderLike;

/** Bytes of one part tokenized between two abort checks (stored entries arrive whole). */
export const PARSE_SLICE: number = 256 * 1024;

export class ReadContext {
  private readonly cap: WarningCap;
  readonly warnings: ExcelWarning[];
  /** Names of the parts read so far (for keeping the others, see InternalReadOptions). */
  readonly consumed: Set<string> = new Set();
  cells = 0;
  /** Items other than cells built so far (maxItems). */
  items = 0;

  constructor(
    readonly zip: ZipReader,
    readonly limits: ReaderLimits,
    readonly signal: SignalLike | undefined,
    private readonly onWarning: ((w: ExcelWarning) => void) | undefined,
    onProgress: ((p: ProgressInfo) => void) | undefined,
  ) {
    this.onProgress = throttleProgress(onProgress);
    this.cap = new WarningCap(limits.maxWarnings);
    this.warnings = this.cap.warnings;
  }

  private readonly onProgress: ((p: ProgressInfo) => void) | undefined;
  /** Sees every warning before the cap applies (inspect collects UNSUPPORTED_PART with it, JSE-71). */
  tap: ((w: ExcelWarning) => void) | undefined;
  /**
   * inspect (JSE-71): sees the first four inflated bytes of every part parsed
   * as XML (fewer only when the part is shorter), however the inflater splits
   * them, and its XML declaration, whole, from the tokenizer.
   */
  sniff: ((part: string, first: Uint8Array) => void) | undefined;
  declared: ((part: string, declaration: string) => void) | undefined;
  /** inspect (JSE-71): sees every relationship part the package parses, with its relationships. */
  relsParsed: ((part: string, rels: ReadonlyArray<{ kind: string; target: string; external: boolean; altTarget?: string | undefined; tooLong?: boolean | undefined }>) => void) | undefined;
  /** Returns to the event loop about every 16 ms between chunks, so a big read does not freeze the page (JSE-24). */
  private readonly pause = createYielder();

  /**
   * Records a warning, subject to the cap (internal/warning-cap.ts). The first
   * dropped warning adds WARNINGS_TRUNCATED at that point, as in 2.0.0; its
   * `dropped` counts grow until the read ends.
   */
  warn(code: ExcelWarningCode, message: string, where?: { part?: string; sheet?: string; ref?: string; partKind?: ExcelPartKind; parts?: string[] }): void {
    const w: ExcelWarning = { code, message };
    if (where?.part !== undefined) w.part = where.part;
    if (where?.sheet !== undefined) w.sheet = where.sheet;
    if (where?.ref !== undefined) w.ref = where.ref;
    if (where?.partKind !== undefined) w.partKind = where.partKind;
    if (where?.parts !== undefined) w.parts = where.parts;
    this.tap?.(w);
    const kept = this.cap.add(w, (dropped) => {
      const t: ExcelWarning = { code: "WARNINGS_TRUNCATED", message: `More than maxWarnings (${this.limits.maxWarnings}) warnings; later ones were dropped.`, dropped };
      this.cap.warnings.push(t);
      this.onWarning?.(t);
    });
    if (kept) this.onWarning?.(w);
  }

  /** Counts one cell against maxCells. */
  countCell(): void {
    if (++this.cells > this.limits.maxCells) {
      throw new LimitError("LIMIT_EXCEEDED", `The workbook has more than maxCells (${this.limits.maxCells}) cells.`, {
        details: { limit: "maxCells", value: this.cells, max: this.limits.maxCells },
      });
    }
  }

  /**
   * Counts `n` items the reader builds besides cells (column and row property
   * objects, merges, hyperlinks, selections, defined names, style records,
   * custom properties, rich-text runs after the first of a string) against
   * maxItems, before they are built (JSE-52). A workbook can list one small
   * part under many sheet entries, or one `<col>` can stand for 16,384 column
   * objects, so these need a budget; maxCells keeps counting cells only, as in
   * 2.1. `details.value` is `max + 1` ("more than max"), also when a batch
   * (a sheet's column objects) jumps past the limit.
   */
  charge(n: number): void {
    this.items += n;
    if (this.items > this.limits.maxItems) {
      const max = this.limits.maxItems;
      throw new LimitError("LIMIT_EXCEEDED", `The workbook builds more than maxItems (${max}) items besides cells (column and row properties, merges, hyperlinks, defined names, styles, rich-text runs).`, {
        details: { limit: "maxItems", value: max + 1, max },
      });
    }
  }

  checkAbort(): void {
    throwIfAborted(this.signal);
  }

  /**
   * For loops over workbook-level lists (sheet entries, defined names): consults
   * the signal and, once the yield budget has passed, returns a promise to await
   * before the next item (JSE-52). Returns undefined otherwise, so a loop pays
   * no microtask per item.
   */
  step(): Promise<void> | undefined {
    this.checkAbort();
    const pause = this.pause();
    return pause ? pause.then(() => this.checkAbort()) : undefined;
  }

  progress(p: ProgressInfo): void {
    this.onProgress?.(p);
  }

  /** Reads a whole part as text (for small parts: rels, content types, workbook). */
  async text(entry: ZipEntryInfo): Promise<string> {
    this.consumed.add(entry.name);
    const bytes = await this.zip.read(entry, this.signal);
    return newDecoder(bytes).decode(stripBom(bytes));
  }

  /**
   * Streams a part through the XML tokenizer. Errors from the tokenizer are
   * re-thrown with the part name in the message and `details.part`.
   */
  async parse(entry: ZipEntryInfo, handler: XmlHandler, onChunk?: (bytes: number) => void): Promise<void> {
    this.consumed.add(entry.name);
    const declared = this.declared;
    const tok = new XmlTokenizer(handler, this.limits.maxXmlDepth, this.limits.maxXmlTokenLength, declared && ((pi) => declared(entry.name, pi)));
    let decoder: TextDecoderLike | undefined;
    let head: Uint8Array | undefined = this.sniff ? new Uint8Array(0) : undefined;
    try {
      for await (const chunk of this.zip.stream(entry, this.signal)) {
        if (head) {
          head = joinHead(head, chunk, 4);
          if (head.length >= 4) {
            this.sniff!(entry.name, head);
            head = undefined;
          }
        }
        let bytes = chunk;
        if (!decoder) {
          decoder = newDecoder(chunk);
          bytes = stripBom(chunk);
        }
        // A stored (uncompressed) entry arrives as one chunk however large it
        // is: it is tokenized in slices, with the signal consulted and the
        // event loop given a turn between them (JSE-52).
        let at = 0;
        for (;;) {
          const piece = bytes.length - at > PARSE_SLICE ? bytes.subarray(at, at + PARSE_SLICE) : at === 0 ? bytes : bytes.subarray(at);
          at += piece.length;
          tok.feed(decoder.decode(piece, { stream: true }));
          if (at >= bytes.length) break;
          this.checkAbort();
          const pause = this.pause();
          if (pause) {
            await pause;
            this.checkAbort();
          }
        }
        onChunk?.(chunk.length);
        this.checkAbort();
        const pause = this.pause();
        if (pause) {
          await pause;
          this.checkAbort();
        }
      }
      if (head) this.sniff!(entry.name, head);
      if (decoder) tok.feed(decoder.decode());
      tok.end();
    } catch (err) {
      throw withPart(err, entry.name);
    }
  }
}

/** `head` with the start of `chunk` appended, up to `n` bytes in all. */
export function joinHead(head: Uint8Array, chunk: Uint8Array, n: number): Uint8Array {
  if (head.length >= n) return head;
  const out = new Uint8Array(Math.min(n, head.length + chunk.length));
  out.set(head);
  out.set(chunk.subarray(0, out.length - head.length), head.length);
  return out;
}

export function withPart(err: unknown, part: string): unknown {
  if (err instanceof FormatError && (err.code === "XML_MALFORMED" || err.code === "XML_DTD_FORBIDDEN") && !err.details?.["part"]) {
    return new FormatError(err.code, `${excerpt(part)}: ${err.message}`, { details: { ...err.details, part }, cause: err });
  }
  const limit = err instanceof LimitError ? err.details?.["limit"] : undefined;
  if (err instanceof LimitError && (limit === "maxXmlDepth" || limit === "maxXmlTokenLength" || limit === "maxCellTextLength") && !err.details?.["part"]) {
    return new LimitError(err.code, `${excerpt(part)}: ${err.message}`, { details: { ...err.details, part }, cause: err });
  }
  return err;
}

export function newDecoder(first: Uint8Array): TextDecoderLike {
  const Ctor = (globalThis as unknown as { TextDecoder: TextDecoderCtor }).TextDecoder;
  // OOXML parts are UTF-8 or UTF-16 (with a BOM).
  if (first[0] === 0xff && first[1] === 0xfe) return new Ctor("utf-16le");
  if (first[0] === 0xfe && first[1] === 0xff) return new Ctor("utf-16be");
  return new Ctor("utf-8");
}

function stripBom(b: Uint8Array): Uint8Array {
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return b.subarray(3);
  if ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff)) return b.subarray(2);
  return b;
}
