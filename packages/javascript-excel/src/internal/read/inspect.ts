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

import { FormatError, LimitError } from "../../errors";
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

/**
 * The encoding a part's first four bytes show when OPC does not allow it
 * (ECMA-376 Part 2: UTF-8 or UTF-16), else undefined: a UTF-32 or UCS-4 byte
 * order mark or `<`, the EBCDIC bytes of `<?xml`, the UTF-7 signature
 * (`+/v`) or a UTF-7 `<` (`+ADw`).
 */
export function signatureEncoding(b: Uint8Array): string | undefined {
  const [b0, b1, b2, b3] = [b[0], b[1], b[2], b[3]];
  if (b0 === 0x00 && b1 === 0x00 && b2 === 0xfe && b3 === 0xff) return "UTF-32BE";
  if (b0 === 0xff && b1 === 0xfe && b2 === 0x00 && b3 === 0x00) return "UTF-32LE";
  if (b0 === 0x00 && b1 === 0x00 && b2 === 0x00 && b3 === 0x3c) return "UTF-32BE";
  if (b0 === 0x3c && b1 === 0x00 && b2 === 0x00 && b3 === 0x00) return "UTF-32LE";
  if ((b0 === 0x00 && b1 === 0x00 && b2 === 0x3c && b3 === 0x00) || (b0 === 0x00 && b1 === 0x3c && b2 === 0x00 && b3 === 0x00)) return "UCS-4";
  if (b0 === 0x4c && b1 === 0x6f && b2 === 0xa7 && b3 === 0x94) return "EBCDIC";
  if (b0 === 0x2b && b1 === 0x2f && b2 === 0x76) return "UTF-7";
  if (b0 === 0x2b && b1 === 0x41 && b2 === 0x44 && (b3 === 0x77 || b3 === 0x78)) return "UTF-7";
  return undefined;
}

/** The encoding a whole XML declaration names when it is not UTF-8 or UTF-16, cleaned for `details`; else undefined. */
export function declaredEncoding(declaration: string): string | undefined {
  const m = /\bencoding\s*=\s*(["'])([^"']*)\1/.exec(declaration);
  if (!m) return undefined;
  const name = m[2]!.trim();
  return /^utf-?(8|16(le|be)?)$/i.test(name) ? undefined : printable(name);
}

/** File text for `details`: printable ASCII only, at most 40 characters. */
function printable(s: string): string {
  const clean = s.replace(/[^\x20-\x7e]/g, "?");
  return clean.length > 40 ? `${clean.slice(0, 37)}...` : clean;
}

function encodingError(part: string, encoding: string): FormatError {
  return new FormatError("XML_MALFORMED", `${excerpt(part)}: the part is encoded in ${encoding}; XML parts must be UTF-8 or UTF-16.`, {
    details: { part, encoding },
  });
}

function doctype(): FormatError {
  return new FormatError("XML_DTD_FORBIDDEN", "XML parts must not contain a document type declaration (<!DOCTYPE).");
}

export async function inspectImpl(bytes: Uint8Array, options?: InspectOptions): Promise<InspectResult> {
  // Parts read parses: their encoding is refused only once the read has succeeded, so read's own errors come first.
  let badEncoding: { part: string; encoding: string } | undefined;
  const note = (part: string, encoding: string | undefined): void => {
    if (encoding !== undefined && !badEncoding) badEncoding = { part, encoding };
  };
  const xmlTargets = new Set<string>();
  const relsDone = new Set<string>();
  const sink: InspectSink = {
    unsupported: [],
    broken: new Set(),
    sharedStrings: 0,
    sheets: [],
    sniff: (part, first) => note(part, signatureEncoding(first)),
    declared: (part, declaration) => note(part, declaredEncoding(declaration)),
    // Relationship parts read parses are used as they are, not parsed (and counted toward maxTotalBytes) again.
    relsParsed: (part, rels) => {
      relsDone.add(part);
      for (const r of rels) if (!r.external && !BINARY_KINDS.has(r.kind)) xmlTargets.add(r.target.toLowerCase());
    },
  };
  const { workbook } = await readImpl(bytes, { limits: options?.limits, signal: options?.signal }, { inspect: sink });
  const ctx = sink.ctx!;
  const pkg = sink.pkg!;
  await relationshipTargets(ctx, pkg, sink, relsDone);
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
async function relationshipTargets(ctx: ReadContext, pkg: Package, sink: InspectSink, done: ReadonlySet<string>): Promise<void> {
  for (const name of pkg.partNames) {
    const m = /^(.*?)_rels\/([^/]+)\.rels$/i.exec(name);
    if (!m || done.has(name)) continue;
    const pause = ctx.step();
    if (pause) await pause;
    try {
      // Its relationships reach the targets through sink.relsParsed.
      await pkg.rels(`${m[1]}${m[2]}`);
    } catch (err) {
      if (err instanceof FormatError && err.code === "XML_MALFORMED") {
        sink.broken.add(name);
        continue;
      }
      throw err;
    }
  }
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
  const decl = xml ? new DeclarationReader(ctx.limits.maxXmlTokenLength) : undefined;
  try {
    for await (const chunk of ctx.zip.stream(entry, ctx.signal)) {
      // The encoding is decided on the first bytes and the whole declaration, before they are searched.
      const encoding = decl?.feed(chunk);
      if (encoding !== undefined) throw encodingError(entry.name, encoding);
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
    const encoding = decl?.end();
    if (encoding !== undefined) throw encodingError(entry.name, encoding);
  } catch (err) {
    throw withPart(err, entry.name);
  }
}

/**
 * Reads the start of a part that read does not parse, however it is chunked:
 * its first four bytes (signatureEncoding), then, decoded as UTF-8 or UTF-16
 * by its byte order mark as read decodes, its XML declaration up to `?>`,
 * bounded like any token by maxXmlTokenLength. `feed` and `end` return a
 * forbidden encoding once one is known. Linear: each chunk is decoded and
 * searched once.
 */
class DeclarationReader {
  private pending: Uint8Array[] = [];
  private pendingLength = 0;
  private decoder: ReturnType<typeof newDecoder> | undefined;
  private text = "";
  private searched = 0;
  private done = false;

  constructor(private readonly maxToken: number) {}

  feed(chunk: Uint8Array): string | undefined {
    if (this.done) return undefined;
    if (!this.decoder) {
      this.pending.push(chunk);
      this.pendingLength += chunk.length;
      if (this.pendingLength < 4) return undefined;
      return this.start();
    }
    return this.more(this.decoder.decode(chunk, { stream: true }));
  }

  end(): string | undefined {
    if (this.done) return undefined;
    if (!this.decoder) {
      const found = this.start();
      if (found !== undefined || this.done) return found;
    }
    return this.more(this.decoder!.decode(), true);
  }

  private start(): string | undefined {
    const head = new Uint8Array(this.pendingLength);
    let at = 0;
    for (const p of this.pending) {
      head.set(p, at);
      at += p.length;
    }
    this.pending = [];
    const sig = signatureEncoding(head);
    if (sig !== undefined) {
      this.done = true;
      return sig;
    }
    this.decoder = newDecoder(head);
    return this.more(this.decoder.decode(head, { stream: true }));
  }

  private more(text: string, final = false): string | undefined {
    this.text += text;
    const t = this.text;
    // Before the declaration: a byte order mark (dropped by the decoder) and nothing else; leading space is let through.
    const lead = t.length - t.trimStart().length;
    const rest = t.slice(lead, lead + 6);
    // Too short to tell yet: what has come is the start of "<?xml" (the sixth character, a space or "?", decides).
    if (rest.length < 6 && !final && "<?xml".startsWith(rest.toLowerCase())) return this.bound();
    if (!/^<\?xml(?![^\s?])/i.test(rest)) {
      this.done = true;
      return undefined;
    }
    const close = t.indexOf("?>", Math.max(lead, this.searched - 1));
    if (close === -1) {
      this.searched = t.length;
      if (final) this.done = true;
      return final ? undefined : this.bound();
    }
    this.done = true;
    if (close + 2 - lead > this.maxToken) this.bound(true);
    return declaredEncoding(t.slice(lead, close + 2));
  }

  /** A declaration (with the space before it) longer than maxXmlTokenLength is refused, as the tokenizer refuses a token. */
  private bound(over = false): undefined {
    if (over || this.text.length > this.maxToken) {
      throw new LimitError("LIMIT_EXCEEDED", `An XML tag, comment, CDATA section or processing instruction is longer than maxXmlTokenLength (${this.maxToken}).`, {
        details: { limit: "maxXmlTokenLength", value: this.maxToken + 1, max: this.maxToken },
      });
    }
    return undefined;
  }
}
