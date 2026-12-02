/**
 * Streaming XML pull tokenizer for the reader (docs/api.md §5.2, §8). Internal.
 *
 * - Push-fed: `feed()` text chunks as they are inflated, then `end()`. Only
 *   the unfinished tail of a chunk is kept, so a part is never held whole.
 * - Linear in the input, however the chunks fall (JSE-43). An unfinished
 *   token (tag, comment, CDATA section, PI) is collected as a list of chunks;
 *   each new chunk alone is searched for the token's end, with the scan state
 *   (the open quote of a start tag, or the last characters that may begin a
 *   `-->`) carried over. The chunks are joined once, when the end is found.
 *   One token is limited to `maxXmlTokenLength` characters while it is read.
 *   Text is never collected: it is passed on chunk by chunk.
 * - Iterative, never recursive. Element depth is limited (`maxXmlDepth`).
 * - Any `<!DOCTYPE` is rejected (XML_DTD_FORBIDDEN), so there is no entity
 *   expansion and nothing external is ever fetched. Only the five predefined
 *   entities and numeric character references are decoded.
 * - Well-formedness is checked as far as the reader needs: tags must nest and
 *   match, attributes must be quoted, references must be valid.
 * - Names are reported without their namespace prefix (`x:row` -> `row`), so
 *   prefixed SpreadsheetML and ISO 29500 Strict parts read like transitional
 *   ones. Attributes keep their qualified names; see `XmlAttrs`.
 */

import { FormatError, LimitError } from "../../errors";
import { excerpt } from "../excerpt";
import { DEFAULT_LIMITS } from "./limits";

/** Attributes of one start tag. Names are never used as object keys. */
export class XmlAttrs {
  /** Flat [qname, value, qname, value, ...]. */
  constructor(private readonly items: string[]) {}

  /** Value of the unprefixed attribute `local`. */
  get(local: string): string | undefined {
    const items = this.items;
    for (let i = 0; i < items.length; i += 2) if (items[i] === local) return items[i + 1];
    return undefined;
  }

  /**
   * Value of a prefixed attribute with local name `local` (e.g. `r:id` for
   * "id"), whatever the prefix; `xml:` and `xmlns:` are skipped.
   */
  getPrefixed(local: string): string | undefined {
    const items = this.items;
    for (let i = 0; i < items.length; i += 2) {
      const q = items[i]!;
      const colon = q.indexOf(":");
      if (colon <= 0 || q.slice(colon + 1) !== local) continue;
      const prefix = q.slice(0, colon);
      if (prefix === "xml" || prefix === "xmlns") continue;
      return items[i + 1];
    }
    return undefined;
  }

  /** Value of the attribute with exactly this qualified name (e.g. `xml:space`, `xmlns`). */
  getQualified(qname: string): string | undefined {
    return this.get(qname);
  }

  /** Every [qualified name, value] pair, in document order. */
  *entries(): IterableIterator<[string, string]> {
    for (let i = 0; i < this.items.length; i += 2) yield [this.items[i]!, this.items[i + 1]!];
  }
}

export interface XmlHandler {
  /** A start tag. `name` is the local name. `empty` is true for `<x/>` (no close() follows). */
  open(name: string, attrs: XmlAttrs, empty: boolean): void;
  close(name: string): void;
  /** Character data (entities decoded, newlines normalised). May arrive in several pieces. */
  text(text: string): void;
  /** Called once before the first token, with controls for handlers that skip content. */
  attach?(control: XmlControl): void;
}

/** What a handler may ask of the tokenizer while it runs. */
export interface XmlControl {
  /** Current element depth (the number of open elements). */
  depth(): number;
  /**
   * Skip everything up to the end tag of the open element at `depth` (1 = the
   * root). The skipped text is found with a plain search for that end tag, so
   * it is not tokenized or checked; the elements inside it get no events. The
   * end tag itself is then processed normally (close() is called for it).
   * Used by the sheet reader to stop at ReadOptions.maxRows.
   */
  skipToEndOf(depth: number): void;
}

export function malformed(message: string): FormatError {
  return new FormatError("XML_MALFORMED", message);
}

const EMPTY_ATTRS = new XmlAttrs([]);

/** What an unfinished token waits for (see XmlTokenizer.resume). */
type Wait = 0 | 1 | 2;
const Wait = {
  None: 0,
  /** A plain terminator: `delim`. */
  Delim: 1,
  /** The '>' that ends a start tag (or a '<', which is an error), outside quoted values. */
  Tag: 2,
} as const;

/** The longest reference pump() may keep unfinished: `&` plus 11 characters (a `;` after that makes it invalid anyway). */
const MAX_REF_TAIL = 12;

/**
 * `details.value` is `max + 1`, meaning "more than max": the limit trips
 * before the token's end is read, so its real length is not known, and how
 * much of it was buffered depends on how the chunks fell.
 */
function tokenLimit(max: number): LimitError {
  return new LimitError("LIMIT_EXCEEDED", `An XML tag, comment, CDATA section or processing instruction is longer than maxXmlTokenLength (${max}).`, {
    details: { limit: "maxXmlTokenLength", value: max + 1, max },
  });
}

/** Unfinished-token chunks shorter than this are appended to the previous one, so 1-character chunks do not make a huge parts list. */
const MIN_PART = 4096;

export class XmlTokenizer implements XmlControl {
  private buf = "";
  private readonly stack: string[] = [];
  /** While skipping: the end tag being searched for ("</qname"), and the depth to keep. */
  private skipTag: string | undefined;
  private skipDepth = 0;
  /** While skipping: how many characters of `skipTag` the input seen so far ends with. */
  private skipMatched = 0;
  private rootSeen = false;
  private rootClosed = false;
  private pendingCR = false;
  /** An unfinished token, from its '<': the chunks fed so far (`buf` is empty meanwhile). */
  private wait: Wait = Wait.None;
  private parts: string[] = [];
  private partsLength = 0;
  /** Wait.Delim: the terminator, and the end of the searched text that may begin it. */
  private delim = "";
  private carry = "";
  /** Wait.Tag: the open quote (34 or 39), or 0. */
  private quote = 0;
  /** Characters examined or copied so far. A test hook for proving the scan is linear. */
  work = 0;

  constructor(
    private readonly handler: XmlHandler,
    private readonly maxDepth: number,
    private readonly maxToken: number = DEFAULT_LIMITS.maxXmlTokenLength,
    /**
     * Given each processing instruction before the root element whose target
     * is `xml` in any case (the XML declaration, and `<?XML`, which parsers
     * reject), whole: inspect reads the declared encoding from it (JSE-71).
     */
    private readonly onDeclaration?: (pi: string) => void,
  ) {
    handler.attach?.(this);
  }

  depth(): number {
    return this.stack.length;
  }

  skipToEndOf(depth: number): void {
    if (depth < 1 || depth > this.stack.length) throw new RangeError(`skipToEndOf: no open element at depth ${depth}`);
    this.skipTag = `</${this.stack[depth - 1]!}`;
    this.skipDepth = depth;
    this.skipMatched = 0;
  }

  feed(chunk: string): void {
    if (this.wait !== Wait.None) {
      if (!this.resume(chunk)) return;
    } else if (this.buf.length === 0) this.buf = chunk;
    else {
      // What pump() keeps outside a token is short (a few characters).
      this.work += this.buf.length + chunk.length;
      this.buf += chunk;
    }
    this.pump(false);
  }

  end(): void {
    if (this.wait !== Wait.None) this.unsuspend();
    this.pump(true);
    // Skip mode keeps nothing between chunks, so an end tag that never came is reported here.
    if (this.skipTag !== undefined) throw malformed(`Element <${excerpt(this.skipTag.slice(2))}> is not closed.`);
    if (this.buf.trim() !== "") throw malformed("Unexpected end of XML data.");
    if (this.stack.length > 0) throw malformed(`Element <${excerpt(this.stack.at(-1)!)}> is not closed.`);
    if (!this.rootSeen) throw malformed("XML part has no root element.");
  }

  /**
   * Feeds one chunk to the unfinished token: only `chunk` is searched. Returns
   * true when the token's end is in it; the chunks are then joined into `buf`
   * and pump() reads the token from its start, exactly as if it had arrived
   * whole. Throws when the token grows past maxXmlTokenLength.
   */
  private resume(chunk: string): boolean {
    this.work += chunk.length;
    const last = this.parts.length - 1;
    if (this.parts[last]!.length < MIN_PART) this.parts[last] += chunk;
    else this.parts.push(chunk);
    this.partsLength += chunk.length;
    let found: boolean;
    if (this.wait === Wait.Tag) {
      const e = scanTag(chunk, 0, chunk.length, this.quote);
      found = e >= 0;
      if (!found) this.quote = -1 - e;
    }
    else {
      const s = this.carry + chunk;
      found = s.indexOf(this.delim) !== -1;
      if (!found) this.carry = s.slice(Math.max(0, s.length - (this.delim.length - 1)));
    }
    if (!found) {
      if (this.partsLength > this.maxToken) throw tokenLimit(this.maxToken);
      return false;
    }
    this.unsuspend();
    return true;
  }

  /** Parks the unfinished token that starts at `buf[i]`. */
  private suspend(buf: string, i: number, wait: Wait, delim = "", searchFrom = 0): void {
    this.wait = wait;
    this.parts = [buf.slice(i)];
    this.partsLength = buf.length - i;
    this.delim = delim;
    this.carry = wait === Wait.Delim ? buf.slice(Math.max(searchFrom, buf.length - (delim.length - 1))) : "";
    this.buf = "";
  }

  private unsuspend(): void {
    this.buf = this.parts.length === 1 ? this.parts[0]! : this.parts.join("");
    this.work += this.buf.length;
    this.wait = Wait.None;
    this.parts = [];
    this.partsLength = 0;
    this.carry = "";
  }

  /** A token of `length` characters (from '<' to the end of its terminator) is complete. */
  private checkToken(length: number): void {
    if (length > this.maxToken) throw tokenLimit(this.maxToken);
  }

  /**
   * The token at `buf[i]` has no end in `buf`. Throws past the limit or at the
   * end of the input; otherwise parks it until more input arrives.
   */
  private unfinished(buf: string, i: number, final: boolean, message: string, wait: Wait, delim = "", searchFrom = 0): void {
    if (buf.length - i > this.maxToken) throw tokenLimit(this.maxToken);
    if (final) throw malformed(message);
    this.suspend(buf, i, wait, delim, searchFrom);
  }

  private pump(final: boolean): void {
    let buf = this.buf;
    let len = buf.length;
    this.work += len;
    let i = 0;
    while (i < len) {
      if (this.skipTag !== undefined) {
        const tag = this.skipTag;
        const end = this.skipTo(buf, i);
        if (end === -1) {
          if (final) throw malformed(`Element <${excerpt(tag.slice(2))}> is not closed.`);
          // Nothing is kept: skipMatched says how much of the end tag the input ends with.
          i = len;
          break;
        }
        this.stack.length = this.skipDepth;
        this.skipTag = undefined;
        if (end >= tag.length) i = end - tag.length;
        else {
          // The end tag began in an earlier chunk; it is exactly `tag`.
          buf = tag + buf.slice(end);
          len = buf.length;
          this.work += len;
          i = 0;
        }
        continue;
      }
      if (buf.charCodeAt(i) !== 60 /* < */) {
        let j = buf.indexOf("<", i);
        if (j === -1) {
          if (!final) {
            // Keep a trailing, possibly incomplete reference for the next chunk.
            // A tail longer than MAX_REF_TAIL cannot become a valid reference:
            // it is decoded now (after the text before it, as when it is
            // kept), which throws the error a later `;` would.
            const amp = buf.lastIndexOf("&");
            j = amp >= i && buf.indexOf(";", amp) === -1 ? amp : len;
            if (j > i) this.chars(buf.slice(i, j));
            if (j < len && len - j > MAX_REF_TAIL) this.chars(buf.slice(j)); // throws
            i = j;
            break;
          }
          j = len;
        }
        this.chars(buf.slice(i, j));
        i = j;
        continue;
      }
      // Markup. Need enough lookahead to classify it.
      if (len - i < 9 && !final && buf.startsWith("<!", i)) break;
      const c1 = buf.charCodeAt(i + 1);
      if (c1 === 63 /* ? */) {
        const e = buf.indexOf("?>", i + 2);
        if (e === -1) return this.unfinished(buf, i, final, "Unterminated processing instruction.", Wait.Delim, "?>", i + 2);
        this.checkToken(e + 2 - i);
        if (this.onDeclaration && !this.rootSeen && /^<\?xml(?![^\s?])/i.test(buf.slice(i, i + 6))) this.onDeclaration(buf.slice(i, e + 2));
        i = e + 2;
        continue;
      }
      if (c1 === 33 /* ! */) {
        if (buf.startsWith("<!--", i)) {
          const e = buf.indexOf("-->", i + 4);
          if (e === -1) return this.unfinished(buf, i, final, "Unterminated comment.", Wait.Delim, "-->", i + 4);
          this.checkToken(e + 3 - i);
          i = e + 3;
          continue;
        }
        if (buf.startsWith("<![CDATA[", i)) {
          const e = buf.indexOf("]]>", i + 9);
          if (e === -1) return this.unfinished(buf, i, final, "Unterminated CDATA section.", Wait.Delim, "]]>", i + 9);
          this.checkToken(e + 3 - i);
          if (this.stack.length === 0) throw malformed("CDATA outside the root element.");
          this.handler.text(normaliseNewlines(buf.slice(i + 9, e)));
          i = e + 3;
          continue;
        }
        if (/^<!DOCTYPE/i.test(buf.slice(i, i + 9))) {
          throw new FormatError("XML_DTD_FORBIDDEN", "XML parts must not contain a document type declaration (<!DOCTYPE).");
        }
        throw malformed("Unexpected markup declaration.");
      }
      if (c1 === 47 /* / */) {
        const e = buf.indexOf(">", i + 2);
        if (e === -1) return this.unfinished(buf, i, final, "Unterminated end tag.", Wait.Delim, ">", i + 2);
        this.checkToken(e + 1 - i);
        const qname = buf.slice(i + 2, e).trim();
        const open = this.stack.pop();
        if (open === undefined || open !== qname) {
          throw malformed(open === undefined ? `Unexpected end tag </${excerpt(qname)}>.` : `End tag </${excerpt(qname)}> does not match <${excerpt(open)}>.`);
        }
        if (this.stack.length === 0) this.rootClosed = true;
        this.handler.close(localName(qname));
        i = e + 1;
        continue;
      }
      // Start tag: find the closing '>' outside quoted attribute values,
      // within the first maxXmlTokenLength characters.
      if (len - i === 1 && !final) break; // a lone '<': not yet known to be a start tag
      const e = scanTag(buf, i + 1, Math.min(len, i + this.maxToken), 0);
      if (e < 0) {
        this.quote = -1 - e;
        return this.unfinished(buf, i, final, "Unterminated start tag.", Wait.Tag);
      }
      if (buf.charCodeAt(e) === 60 /* < */) throw malformed("'<' inside a tag.");
      this.startTag(buf, i + 1, e);
      i = e + 1;
    }
    this.buf = i >= len ? "" : buf.slice(i);
  }

  /**
   * Searches buf[from..] for the end tag being skipped (`skipTag` followed by
   * '>' or a space), continuing a match the previous chunk ended in. Returns
   * the index just after the matched `skipTag`, or -1 (then `skipMatched`
   * holds the partial match). Linear: '<' occurs in `skipTag` only at its
   * start, so after a mismatch the match can only restart at a later '<'.
   */
  private skipTo(buf: string, from: number): number {
    const tag = this.skipTag!;
    const len = buf.length;
    let q = this.skipMatched;
    let p = from;
    while (p < len) {
      if (q === 0) {
        const lt = buf.indexOf("<", p);
        if (lt === -1) break;
        p = lt;
      }
      while (q < tag.length && p < len && buf.charCodeAt(p) === tag.charCodeAt(q)) {
        p++;
        q++;
      }
      if (p === len) break;
      if (q === tag.length && isNameEnd(buf.charCodeAt(p))) {
        this.skipMatched = 0;
        return p;
      }
      // Mismatch, or "</sheetDataX": restart at the next '<' (buf[p] may be one).
      q = 0;
    }
    this.skipMatched = q;
    return -1;
  }

  private chars(raw: string): void {
    if (this.stack.length === 0) {
      if (raw.trim() !== "") throw malformed("Text outside the root element.");
      return;
    }
    let s = raw.indexOf("&") === -1 ? raw : decodeReferences(raw);
    // Line-end normalisation across chunk boundaries (CR LF -> LF, CR -> LF).
    if (this.pendingCR) {
      if (s.charCodeAt(0) === 10) s = s.slice(1);
      this.pendingCR = false;
    }
    if (s.length > 0 && s.charCodeAt(s.length - 1) === 13) {
      this.pendingCR = true;
    }
    if (s.indexOf("\r") !== -1) s = s.replace(/\r\n?/g, "\n");
    if (s.length > 0) this.handler.text(s);
  }

  private startTag(buf: string, start: number, end: number): void {
    let selfClosing = false;
    let stop = end;
    if (buf.charCodeAt(end - 1) === 47 /* / */) {
      selfClosing = true;
      stop = end - 1;
    }
    // Element name.
    let p = start;
    while (p < stop && !isSpace(buf.charCodeAt(p))) p++;
    const qname = buf.slice(start, p);
    if (qname.length === 0) throw malformed("Start tag without a name.");
    if (this.rootClosed) throw malformed("Content after the root element.");
    const items: string[] = [];
    // Attributes: name = "value" | 'value'
    for (;;) {
      while (p < stop && isSpace(buf.charCodeAt(p))) p++;
      if (p >= stop) break;
      const nameStart = p;
      while (p < stop && buf.charCodeAt(p) !== 61 /* = */ && !isSpace(buf.charCodeAt(p))) p++;
      const aname = buf.slice(nameStart, p);
      while (p < stop && isSpace(buf.charCodeAt(p))) p++;
      if (buf.charCodeAt(p) !== 61 || aname.length === 0) throw malformed(`Malformed attribute in <${excerpt(qname)}>.`);
      p++;
      while (p < stop && isSpace(buf.charCodeAt(p))) p++;
      const q = buf.charCodeAt(p);
      if (q !== 34 && q !== 39) throw malformed(`Unquoted attribute value in <${excerpt(qname)}>.`);
      const close = buf.indexOf(q === 34 ? '"' : "'", p + 1);
      if (close === -1 || close >= stop) throw malformed(`Unterminated attribute value in <${excerpt(qname)}>.`);
      const raw = buf.slice(p + 1, close);
      if (raw.indexOf("<") !== -1) throw malformed(`'<' in an attribute value of <${excerpt(qname)}>.`);
      items.push(aname, normaliseAttr(raw));
      p = close + 1;
    }
    this.rootSeen = true;
    const attrs = items.length ? new XmlAttrs(items) : EMPTY_ATTRS;
    if (!selfClosing) {
      this.stack.push(qname);
      if (this.stack.length > this.maxDepth) {
        throw new LimitError("LIMIT_EXCEEDED", `XML nesting is deeper than maxXmlDepth (${this.maxDepth}).`, {
          details: { limit: "maxXmlDepth", value: this.stack.length, max: this.maxDepth },
        });
      }
    } else if (this.stack.length === 0) {
      this.rootClosed = true;
    }
    this.handler.open(localName(qname), attrs, selfClosing);
  }
}

function isNameEnd(c: number): boolean {
  return c === 62 /* > */ || isSpace(c);
}

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

export function localName(qname: string): string {
  const colon = qname.indexOf(":");
  return colon === -1 ? qname : qname.slice(colon + 1);
}

/**
 * Index of the first '>' or '<' outside quoted values in buf[from, to),
 * starting inside the quote `quote` (34, 39 or 0). When there is none,
 * returns `-1 - q`, where q is the quote open at `to`.
 */
function scanTag(buf: string, from: number, to: number, quote: number): number {
  for (let i = from; i < to; i++) {
    const c = buf.charCodeAt(i);
    if (quote !== 0) {
      if (c === quote) quote = 0;
    } else if (c === 34 || c === 39) quote = c;
    else if (c === 62 /* > */ || c === 60 /* < */) return i;
  }
  return -1 - quote;
}

function normaliseNewlines(s: string): string {
  return s.indexOf("\r") === -1 ? s : s.replace(/\r\n?/g, "\n");
}

/** Attribute-value normalisation (XML 1.0 §3.3.3): literal TAB, CR, LF become spaces; references are decoded after. */
function normaliseAttr(raw: string): string {
  let s = raw;
  if (/[\t\n\r]/.test(s)) s = s.replace(/\r\n|[\t\n\r]/g, " ");
  return s.indexOf("&") === -1 ? s : decodeReferences(s);
}

/** Decodes the five predefined entities and numeric character references. */
export function decodeReferences(s: string): string {
  let out = "";
  let last = 0;
  for (let i = s.indexOf("&"); i !== -1; i = s.indexOf("&", last)) {
    const semi = s.indexOf(";", i + 1);
    if (semi === -1 || semi - i > 12) throw malformed("Unterminated character or entity reference.");
    const ref = s.slice(i + 1, semi);
    let ch: string;
    switch (ref) {
      case "lt":
        ch = "<";
        break;
      case "gt":
        ch = ">";
        break;
      case "amp":
        ch = "&";
        break;
      case "quot":
        ch = '"';
        break;
      case "apos":
        ch = "'";
        break;
      default: {
        let cp: number;
        if (/^#x[0-9A-Fa-f]{1,6}$/.test(ref)) cp = parseInt(ref.slice(2), 16);
        else if (/^#[0-9]{1,7}$/.test(ref)) cp = parseInt(ref.slice(1), 10);
        else throw malformed(`Unknown entity &${ref}; (only the five predefined entities are allowed).`);
        if (!isXmlChar(cp)) throw malformed(`Character reference &${ref}; is not a valid XML character.`);
        ch = String.fromCodePoint(cp);
      }
    }
    out += s.slice(last, i) + ch;
    last = semi + 1;
  }
  return out + s.slice(last);
}

/** XML 1.0 Char production. */
function isXmlChar(cp: number): boolean {
  return cp === 0x9 || cp === 0xa || cp === 0xd || (cp >= 0x20 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff);
}
