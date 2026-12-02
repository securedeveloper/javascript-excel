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
 *   relationship of a kind that is not binary, from the relationships read's
 *   package scan parsed), including the parts read parses, must be in UTF-8
 *   or UTF-16, as OPC requires;
 * - every zip entry the read did not parse, or parsed only up to an error it
 *   forgave (a broken optional part), is inflated (zip limits, CRC) and its
 *   bytes searched for `<!DOCTYPE`, whatever its name or content type.
 */

import { FormatError, LimitError } from "../../errors";
import type { InspectedSheet, InspectFormat, InspectOptions, InspectResult } from "../../read";
import type { ExcelPartKind } from "../../warnings";
import { excerpt } from "../excerpt";
import { newDecoder, PARSE_SLICE, withPart, type PartSniffer, type ReadContext } from "./context";
import { DEFAULT_LIMITS } from "./limits";
import { partKey, type Package } from "./opc";
import { readImpl, type InspectSink } from "./reader";
import type { ZipEntryInfo } from "../zip/read";

/**
 * `<!DOCTYPE` in the bytes of a part, read one byte per character: ASCII and
 * UTF-8 text, UTF-16 (one NUL between the characters) and UTF-32 (three), in
 * either byte order; and UTF-7, where `<` and `!` are base64 runs. In any
 * case, as the tokenizer refuses it.
 */
const DOCTYPE = /<(\u0000{0,3})!\1d\1o\1c\1t\1y\1p\1e|\+ADw(?:-!|AIQ-|-\+ACE-)doctype/i;
/** A processing instruction whose target is `xml` in any case, in the same byte forms as DOCTYPE. */
const XML_PI = /<(\u0000{0,3})\?\1x\1m\1l\1[ \t\r\n?]/gi;
/** Characters kept between two pieces, so a declaration split across them is found: the longest match less one. */
const DOCTYPE_TAIL = 32;
/** Reads bytes as characters one to one (windows-1252: ASCII and NUL map to themselves). */
const BYTES = new TextDecoder("latin1");

/** Relationship kinds (lower case) whose target is not XML. Every other internal target is treated as an XML part. */
const BINARY_KINDS: ReadonlySet<string> = new Set([
  "image",
  "oleobject",
  "package",
  "vbaproject",
  "vbaprojectsignature",
  "vbaprojectsignatureagile",
  "vbaprojectsignaturev3",
  "attachedtoolbars",
  "printersettings",
  "activexcontrolbinary",
  "thumbnail",
  "font",
  "media",
  "audio",
  "video",
  "hyperlink",
  "attachedtemplate",
  "externallinkpath",
  "xlbinaryindex",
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

/**
 * The XMLDecl production (XML 1.0 §2.8), strictly: `<?xml`, then version,
 * encoding and standalone in that order, each once, quoted, only the first
 * required, with spaces as XML counts them.
 */
const XML_DECLARATION = /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.[0-9]+"|'1\.[0-9]+')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"([A-Za-z][A-Za-z0-9._-]*)"|'([A-Za-z][A-Za-z0-9._-]*)'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>$/;

/** A whole declaration at the start of a part: undefined when it is well-formed and names UTF-8, UTF-16 or nothing. */
export function checkDeclaration(part: string, declaration: string): FormatError | undefined {
  const m = XML_DECLARATION.exec(declaration);
  if (!m) {
    return new FormatError("XML_MALFORMED", `${excerpt(part)}: the XML declaration is not well-formed (XML 1.0 XMLDecl).`, { details: { part, declaration: printable(declaration) } });
  }
  const name = m[1] ?? m[2];
  return name === undefined || /^utf-?(8|16(le|be)?)$/i.test(name) ? undefined : encodingError(part, printable(name));
}

function misplacedDeclaration(part: string): FormatError {
  return new FormatError("XML_MALFORMED", `${excerpt(part)}: an XML declaration (<?xml …?>) appears other than at the very start of the part.`, { details: { part } });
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
  // Parts read parses: what their checks find is refused only once the read has succeeded, so read's own errors come first.
  let deferred: unknown;
  const maxToken = (options?.limits?.maxXmlTokenLength as number | undefined) ?? DEFAULT_LIMITS.maxXmlTokenLength;
  const xmlTargets = new Set<string>();
  const relsDone = new Set<string>();
  const sink: InspectSink = {
    unsupported: [],
    broken: new Set(),
    sharedStrings: 0,
    sheets: [],
    sniff: (part) => new PartCheck(part, maxToken, (err) => (deferred ??= err)),
    // read parses every relationships part once (the package scan, scan.ts): their relationships are used as they are,
    // and the parts are not inflated (and counted toward maxTotalBytes) again.
    relsParsed: (part, rels) => {
      relsDone.add(part);
      for (const r of rels) {
        if (r.external || r.tooLong || r.target === "" || BINARY_KINDS.has(r.kind.toLowerCase())) continue;
        xmlTargets.add(partKey(r.target));
        if (r.altTarget !== undefined) xmlTargets.add(partKey(r.altTarget));
      }
    },
  };
  const { workbook } = await readImpl(bytes, { limits: options?.limits, signal: options?.signal }, { inspect: sink });
  const ctx = sink.ctx!;
  const pkg = sink.pkg!;
  if (deferred !== undefined) throw deferred;
  for (const entry of ctx.zip.entries) {
    if ((ctx.consumed.has(entry.name) || relsDone.has(entry.name)) && !sink.broken.has(entry.name)) continue;
    const pause = ctx.step();
    if (pause) await pause;
    await scanPart(ctx, entry, isXmlByName(pkg, entry.name) || xmlTargets.has(pkg.keyOf(entry)));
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
 * Inflates one entry to its end, so the zip limits and its CRC are checked;
 * searches its bytes for `<!DOCTYPE`; and, for an XML part, checks the
 * encoding of its first bytes. The bytes are searched in PARSE_SLICE pieces
 * with the signal consulted and the event loop given a turn between them, as
 * ctx.parse does, so a large stored entry is not one long step.
 */
async function scanPart(ctx: ReadContext, entry: ZipEntryInfo, xml: boolean): Promise<void> {
  let tail = "";
  let offset = 0;
  let lastPi = -1;
  let failure: unknown;
  const check = xml ? new PartCheck(entry.name, ctx.limits.maxXmlTokenLength, (err) => (failure ??= err)) : undefined;
  try {
    for await (const chunk of ctx.zip.stream(entry, ctx.signal)) {
      // The encoding and the declaration are decided on the first bytes, before they are searched.
      check?.feed(chunk);
      if (failure !== undefined) throw failure;
      for (let at = 0; at < chunk.length; ) {
        const piece = chunk.subarray(at, at + PARSE_SLICE);
        const s = tail + BYTES.decode(piece);
        if (DOCTYPE.test(s)) throw doctype();
        if (check) {
          // Every `<?xml` processing instruction, each counted once though the tail is searched twice.
          const base = offset + at - tail.length;
          XML_PI.lastIndex = 0;
          for (let m = XML_PI.exec(s); m; m = XML_PI.exec(s)) {
            if (base + m.index > lastPi) {
              lastPi = base + m.index;
              check.pi();
            }
          }
        }
        at += piece.length;
        tail = s.slice(-DOCTYPE_TAIL);
        if (at < chunk.length) {
          const pause = ctx.step();
          if (pause) await pause;
        }
      }
      offset += chunk.length;
      const pause = ctx.step();
      if (pause) await pause;
    }
    check?.end();
    if (failure !== undefined) throw failure;
  } catch (err) {
    throw withPart(err, entry.name);
  }
}

/**
 * The checks of one XML part, parsed by read (through ctx.sniff) or not
 * (scanPart): its first bytes and its declaration (DeclarationReader), and
 * that no `<?xml` processing instruction stands anywhere but at the very start.
 * What it finds is reported once, through `fail`.
 */
class PartCheck implements PartSniffer {
  private readonly reader: DeclarationReader;
  private instructions = 0;
  private failed = false;

  constructor(
    private readonly part: string,
    maxToken: number,
    private readonly fail: (err: unknown) => void,
  ) {
    this.reader = new DeclarationReader(part, maxToken);
  }

  feed(chunk: Uint8Array): void {
    if (!this.failed) this.report(() => this.reader.feed(chunk));
  }

  pi(): void {
    this.instructions++;
  }

  end(): void {
    if (!this.failed) this.report(() => this.reader.end());
    if (!this.failed && this.instructions > (this.reader.hasDeclaration ? 1 : 0)) this.report(() => misplacedDeclaration(this.part));
  }

  private report(step: () => FormatError | undefined): void {
    let err: unknown;
    try {
      err = step();
    } catch (thrown) {
      err = withPart(thrown, this.part);
    }
    if (err !== undefined) {
      this.failed = true;
      this.fail(err);
    }
  }
}

/**
 * Reads the start of an XML part, however it is chunked: its first four bytes
 * (signatureEncoding), then, decoded as UTF-8 or UTF-16 by its byte order mark
 * or, without one, by `<?` in UTF-16, its XML declaration up to `?>`, bounded
 * like any token by maxXmlTokenLength, which must stand at the very start
 * (checkDeclaration). Linear: each chunk is decoded and searched once.
 */
class DeclarationReader {
  hasDeclaration = false;
  private pending: Uint8Array[] = [];
  private pendingLength = 0;
  private decoder: { decode(input?: Uint8Array, options?: { stream?: boolean }): string } | undefined;
  private text = "";
  private searched = 0;
  private done = false;

  constructor(
    private readonly part: string,
    private readonly maxToken: number,
  ) {}

  feed(chunk: Uint8Array): FormatError | undefined {
    if (this.done) return undefined;
    if (!this.decoder) {
      this.pending.push(chunk);
      this.pendingLength += chunk.length;
      if (this.pendingLength < 4) return undefined;
      return this.start();
    }
    return this.more(this.decoder.decode(chunk, { stream: true }));
  }

  end(): FormatError | undefined {
    if (this.done) return undefined;
    if (!this.decoder) {
      const found = this.start();
      if (found !== undefined || this.done) return found;
    }
    return this.more(this.decoder!.decode(), true);
  }

  private start(): FormatError | undefined {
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
      return encodingError(this.part, sig);
    }
    const Ctor = (globalThis as unknown as { TextDecoder: new (label: string) => NonNullable<DeclarationReader["decoder"]> }).TextDecoder;
    if (head[0] === 0x3c && head[1] === 0x00 && head[2] === 0x3f && head[3] === 0x00) this.decoder = new Ctor("utf-16le");
    else if (head[0] === 0x00 && head[1] === 0x3c && head[2] === 0x00 && head[3] === 0x3f) this.decoder = new Ctor("utf-16be");
    else this.decoder = newDecoder(head);
    return this.more(this.decoder.decode(head, { stream: true }));
  }

  private more(text: string, final = false): FormatError | undefined {
    this.text += text;
    const t = this.text;
    // Too short to tell yet: what has come is the start of "<?xml" (the sixth character, a space or "?", decides).
    if (t.length < 6 && !final && "<?xml".startsWith(t.slice(0, 5).toLowerCase())) return this.bound();
    if (!/^<\?xml[ \t\r\n?]/i.test(t)) {
      this.done = true;
      return undefined;
    }
    this.hasDeclaration = true;
    const close = t.indexOf("?>", Math.max(0, this.searched - 1));
    if (close === -1) {
      this.searched = t.length;
      if (!final) return this.bound();
      this.done = true;
      return checkDeclaration(this.part, t);
    }
    this.done = true;
    if (close + 2 > this.maxToken) this.bound(true);
    return checkDeclaration(this.part, t.slice(0, close + 2));
  }

  /** A declaration longer than maxXmlTokenLength is refused, as the tokenizer refuses a token. */
  private bound(over = false): undefined {
    if (over || this.text.length > this.maxToken) {
      throw new LimitError("LIMIT_EXCEEDED", `An XML tag, comment, CDATA section or processing instruction is longer than maxXmlTokenLength (${this.maxToken}).`, {
        details: { limit: "maxXmlTokenLength", value: this.maxToken + 1, max: this.maxToken },
      });
    }
    return undefined;
  }
}
