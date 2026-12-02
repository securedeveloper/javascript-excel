/**
 * inspect (docs/api.md §5.2.1, JSE-71): checks a workbook part by part with
 * read's zip and XML safety, without building cells. Internal.
 *
 * The workbook is read by readImpl itself, with every check read makes, in
 * the same order, but with no cells and no shared strings kept (the sheet
 * and shared-strings parsers count instead). So inspect refuses what read
 * refuses, with the same error, and reports the part kinds read reports;
 * whatever readImpl learns to check or report, inspect does too. Only once
 * that read has succeeded come the checks read does not make:
 * - every XML part (by content type, by name, or as the target of a
 *   relationship of a kind that is not binary), including the parts read
 *   parses, must be in UTF-8 or UTF-16, as OPC requires;
 * - every zip entry the read did not parse, or parsed only up to an error it
 *   forgave (a broken optional part), is inflated (zip limits, CRC) and its
 *   bytes searched for `<!DOCTYPE`, whatever its name or content type.
 */

import { FormatError } from "../../errors";
import type { InspectedSheet, InspectFormat, InspectOptions, InspectResult } from "../../read";
import type { ExcelPartKind } from "../../warnings";
import { excerpt } from "../excerpt";
import { newDecoder, PARSE_SLICE, withPart, type ReadContext } from "./context";
import type { Package } from "./opc";
import { readImpl, type InspectSink } from "./reader";
import type { ZipEntryInfo } from "../zip/read";

/**
 * `<!DOCTYPE` in the bytes of a part, read one byte per character: ASCII and
 * UTF-8 text, UTF-16 (one NUL between the characters) and UTF-32 (three), in
 * either byte order; and UTF-7, where `<` and `!` are base64 runs. In any
 * case, as the tokenizer refuses it.
 */
const DOCTYPE = /<(\u0000{0,3})!\1d\1o\1c\1t\1y\1p\1e|\+ADw(?:-!|AIQ-|-\+ACE-)doctype/i;
/** Characters kept between two pieces, so a declaration split across them is found: the longest match less one. */
const DOCTYPE_TAIL = 32;
/** Reads bytes as characters one to one (windows-1252: ASCII and NUL map to themselves). */
const BYTES = new TextDecoder("latin1");

/** Relationship kinds whose target is not XML. Every other internal target is treated as an XML part. */
const BINARY_KINDS: ReadonlySet<string> = new Set([
  "image",
  "oleObject",
  "package",
  "vbaProject",
  "vbaProjectSignature",
  "vbaProjectSignatureAgile",
  "vbaProjectSignatureV3",
  "printerSettings",
  "activeXControlBinary",
  "thumbnail",
  "font",
  "media",
  "audio",
  "video",
  "hyperlink",
  "attachedTemplate",
  "externalLinkPath",
  "xlBinaryIndex",
]);

/** Parts whose content type or name says XML. */
function isXmlByName(pkg: Package, name: string): boolean {
  const type = (pkg.contentType(name) ?? "").toLowerCase();
  return /[+/]xml\s*(;|$)/.test(type) || type.endsWith("vmldrawing") || /\.(xml|rels|vml|svg)$/i.test(name);
}

/** Bytes looked at for the encoding: the byte order mark and the XML declaration. */
const HEAD = 1024;

/**
 * The encoding of an XML part's first bytes when OPC does not allow it
 * (ECMA-376 Part 2: UTF-8 or UTF-16), else undefined: UTF-32 (with or
 * without a byte order mark), UTF-7, EBCDIC, or a declaration naming any
 * other encoding.
 */
export function forbiddenEncoding(b: Uint8Array): string | undefined {
  const [b0, b1, b2, b3] = [b[0], b[1], b[2], b[3]];
  if (b0 === 0x00 && b1 === 0x00 && b2 === 0xfe && b3 === 0xff) return "UTF-32BE";
  if (b0 === 0xff && b1 === 0xfe && b2 === 0x00 && b3 === 0x00) return "UTF-32LE";
  if (b0 === 0x00 && b1 === 0x00 && b2 === 0x00 && b3 === 0x3c) return "UTF-32BE";
  if (b0 === 0x3c && b1 === 0x00 && b2 === 0x00 && b3 === 0x00) return "UTF-32LE";
  if ((b0 === 0x00 && b1 === 0x00 && b2 === 0x3c && b3 === 0x00) || (b0 === 0x00 && b1 === 0x3c && b2 === 0x00 && b3 === 0x00)) return "UCS-4";
  if (b0 === 0x4c && b1 === 0x6f && b2 === 0xa7 && b3 === 0x94) return "EBCDIC";
  if (b0 === 0x2b && b1 === 0x2f && b2 === 0x76) return "UTF-7";
  const text = newDecoder(b).decode(b.subarray(0, HEAD));
  if (/^﻿?\s*\+AD[wx]/.test(text)) return "UTF-7";
  const decl = /^﻿?\s*<\?xml\s[^>]*?\bencoding\s*=\s*(["'])([^"']*)\1/.exec(text);
  if (decl && !/^utf-?(8|16(le|be)?)$/i.test(decl[2]!.trim())) return decl[2]!.trim();
  return undefined;
}

function encodingError(part: string, encoding: string): FormatError {
  return new FormatError("XML_MALFORMED", `${excerpt(part)}: the part is encoded in ${excerpt(encoding)}; XML parts must be UTF-8 or UTF-16.`, {
    details: { part, encoding },
  });
}

function doctype(): FormatError {
  return new FormatError("XML_DTD_FORBIDDEN", "XML parts must not contain a document type declaration (<!DOCTYPE).");
}

export async function inspectImpl(bytes: Uint8Array, options?: InspectOptions): Promise<InspectResult> {
  let badEncoding: { part: string; encoding: string } | undefined;
  const sink: InspectSink = {
    unsupported: [],
    broken: new Set(),
    sharedStrings: 0,
    sheets: [],
    // Parts read parses: their encoding is refused only once the read has succeeded, so read's own errors come first.
    sniff: (part, first) => {
      if (badEncoding) return;
      const encoding = forbiddenEncoding(first);
      if (encoding !== undefined) badEncoding = { part, encoding };
    },
  };
  const { workbook } = await readImpl(bytes, { limits: options?.limits, signal: options?.signal }, { inspect: sink });
  const ctx = sink.ctx!;
  const pkg = sink.pkg!;
  const xmlTargets = await relationshipTargets(ctx, pkg, sink);
  if (badEncoding) throw encodingError(badEncoding.part, badEncoding.encoding);
  for (const entry of ctx.zip.entries) {
    if (ctx.consumed.has(entry.name) && !sink.broken.has(entry.name)) continue;
    const pause = ctx.step();
    if (pause) await pause;
    await scanPart(ctx, entry, isXmlByName(pkg, entry.name) || xmlTargets.has(entry.name.toLowerCase()));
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
 * The parts (lower case) that some relationship of the package targets with
 * a kind that is not binary: XML parts, whatever their names. Every
 * relationship part is parsed, as read parses the ones it needs; one read
 * does not need and that is not well-formed is left to the byte search (as a
 * broken part), not refused, as read would not refuse it.
 */
async function relationshipTargets(ctx: ReadContext, pkg: Package, sink: InspectSink): Promise<Set<string>> {
  const out = new Set<string>();
  for (const name of pkg.partNames) {
    const m = /^(.*?)_rels\/([^/]+)\.rels$/i.exec(name);
    if (!m) continue;
    const pause = ctx.step();
    if (pause) await pause;
    let rels;
    try {
      rels = await pkg.rels(`${m[1]}${m[2]}`);
    } catch (err) {
      if (err instanceof FormatError && err.code === "XML_MALFORMED") {
        sink.broken.add(name);
        continue;
      }
      throw err;
    }
    for (const r of rels) if (!r.external && !BINARY_KINDS.has(r.kind)) out.add(r.target.toLowerCase());
  }
  return out;
}

/**
 * Inflates one entry to its end, so the zip limits and its CRC are checked;
 * searches its bytes for `<!DOCTYPE`; and, for an XML part, checks the
 * encoding of its first bytes. The bytes are searched in PARSE_SLICE pieces
 * with the signal consulted and the event loop given a turn between them, as
 * ctx.parse does, so a large stored entry is not one long step.
 */
async function scanPart(ctx: ReadContext, entry: ZipEntryInfo, xml: boolean): Promise<void> {
  let tail = "";
  let head: Uint8Array | undefined = xml ? new Uint8Array(0) : undefined;
  try {
    for await (const chunk of ctx.zip.stream(entry, ctx.signal)) {
      if (head) {
        // The encoding is decided on the first bytes, before they are searched.
        const more = new Uint8Array(Math.min(HEAD, head.length + chunk.length));
        more.set(head);
        more.set(chunk.subarray(0, more.length - head.length), head.length);
        head = more;
        const encoding = forbiddenEncoding(head);
        if (encoding !== undefined) throw encodingError(entry.name, encoding);
        if (head.length >= HEAD) head = undefined;
      }
      for (let at = 0; at < chunk.length; ) {
        const piece = chunk.subarray(at, at + PARSE_SLICE);
        at += piece.length;
        const s = tail + BYTES.decode(piece);
        if (DOCTYPE.test(s)) throw doctype();
        tail = s.slice(-DOCTYPE_TAIL);
        if (at < chunk.length) {
          const pause = ctx.step();
          if (pause) await pause;
        }
      }
      const pause = ctx.step();
      if (pause) await pause;
    }
  } catch (err) {
    throw withPart(err, entry.name);
  }
}
