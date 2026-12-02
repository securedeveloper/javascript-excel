/**
 * inspect (docs/api.md §5.2.1, JSE-71): checks a workbook part by part with
 * read's zip and XML safety, without building cells. Internal.
 *
 * The workbook is read by readImpl itself, with every check read makes, in
 * the same order, but with no cells and no shared strings kept (the sheet
 * and shared-strings parsers count instead). So inspect refuses what read
 * refuses, with the same error, and reports the part kinds read reports;
 * whatever readImpl learns to check or report, inspect does too. Then every
 * zip entry the read did not parse, or parsed only up to an error it forgave
 * (a broken optional part), is inflated (zip limits, CRC) and, when it is
 * XML, searched for a document type declaration.
 */

import { FormatError } from "../../errors";
import type { InspectedSheet, InspectFormat, InspectOptions, InspectResult } from "../../read";
import type { ExcelPartKind } from "../../warnings";
import { newDecoder, PARSE_SLICE, withPart, type ReadContext, type TextDecoderLike } from "./context";
import type { Package } from "./opc";
import { readImpl, type InspectSink } from "./reader";
import type { ZipEntryInfo } from "../zip/read";

/**
 * A document type declaration, also in UTF-16 text decoded as UTF-8 (a NUL
 * between the characters). The tokenizer refuses `<!DOCTYPE` in any case;
 * so does this.
 */
const DOCTYPE = /<(\u0000?)!\1d\1o\1c\1t\1y\1p\1e/i;
/** Characters kept between two pieces, so a declaration split across them is found: the longest match less one. */
const DOCTYPE_TAIL = 16;

/** Parts whose content type or name says XML. Parts that are not (images, VBA, OLE objects) are inflated but not searched. */
function isXmlPart(pkg: Package, name: string): boolean {
  const type = (pkg.contentType(name) ?? "").toLowerCase();
  return /[+/]xml\s*(;|$)/.test(type) || /\.(xml|rels|vml|svg)$/i.test(name);
}

function doctype(): FormatError {
  return new FormatError("XML_DTD_FORBIDDEN", "XML parts must not contain a document type declaration (<!DOCTYPE).");
}

export async function inspectImpl(bytes: Uint8Array, options?: InspectOptions): Promise<InspectResult> {
  const sink: InspectSink = { unsupported: [], broken: new Set(), sharedStrings: 0, sheets: [] };
  const { workbook } = await readImpl(bytes, { limits: options?.limits, signal: options?.signal }, { inspect: sink });
  const ctx = sink.ctx!;
  const pkg = sink.pkg!;
  for (const entry of ctx.zip.entries) {
    if (ctx.consumed.has(entry.name) && !sink.broken.has(entry.name)) continue;
    const pause = ctx.step();
    if (pause) await pause;
    await scanPart(ctx, entry, isXmlPart(pkg, entry.name));
  }
  const kinds = new Set<ExcelPartKind>();
  for (const w of sink.unsupported) if (w.partKind !== undefined) kinds.add(w.partKind);
  const sheets = workbook.sheets.map((s, index): InspectedSheet => {
    const out: InspectedSheet = { name: s.name, index, state: s.state ?? "visible", cells: sink.sheets[index]!.cells };
    const part = sink.sheets[index]!.part;
    if (part !== undefined) out.part = part;
    if (s.dimension !== undefined) out.dimension = s.dimension;
    return out;
  });
  return {
    format: sink.format!.format as InspectFormat,
    sheets,
    partKinds: [...kinds],
    warnings: sink.unsupported,
    parts: pkg.partNames.length,
    inflatedBytes: ctx.zip.totalBytesRead,
    cells: ctx.cells,
    sharedStrings: sink.sharedStrings,
  };
}

/**
 * Inflates one entry to its end, so the zip limits and its CRC are checked,
 * and searches XML text for `<!DOCTYPE`. Text is decoded in PARSE_SLICE
 * pieces with the signal consulted and the event loop given a turn between
 * them, as ctx.parse does, so a large stored entry is not one long step.
 */
async function scanPart(ctx: ReadContext, entry: ZipEntryInfo, xml: boolean): Promise<void> {
  let decoder: TextDecoderLike | undefined;
  let tail = "";
  const search = (text: string): void => {
    const s = tail + text;
    if (DOCTYPE.test(s)) throw doctype();
    tail = s.slice(-DOCTYPE_TAIL);
  };
  try {
    for await (const chunk of ctx.zip.stream(entry, ctx.signal)) {
      if (xml) {
        // A byte order mark selects UTF-16 and is dropped by the decoder, as in ctx.parse.
        decoder ??= newDecoder(chunk);
        for (let at = 0; at < chunk.length; ) {
          const piece = chunk.subarray(at, at + PARSE_SLICE);
          at += piece.length;
          search(decoder.decode(piece, { stream: true }));
          if (at < chunk.length) {
            const pause = ctx.step();
            if (pause) await pause;
          }
        }
      }
      const pause = ctx.step();
      if (pause) await pause;
    }
    if (decoder) search(decoder.decode());
  } catch (err) {
    throw withPart(err, entry.name);
  }
}
