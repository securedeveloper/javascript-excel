/**
 * Open Packaging Conventions for the reader: part lookup by part-name
 * equivalence (percent-decoded once, case-insensitive, as OPC requires),
 * [Content_Types].xml and relationship parts. Internal.
 */

import { FormatError } from "../../errors";
import { excerpt } from "../excerpt";
import type { ZipEntryInfo } from "../zip/read";
import type { ReadContext } from "./context";
import type { XmlAttrs } from "./xml-reader";

export interface Relationship {
  id: string;
  /** The type URI's last path segment, e.g. 'worksheet', 'officeDocument'. Transitional and Strict URIs agree on it. */
  kind: string;
  type: string;
  /**
   * Resolved part name without a leading '/', in canonical form
   * (`canonicalPartName`), or the raw target when external. For a target OPC
   * forbids (see `forbidden`), this is how a decoder reads it: `%2F` and
   * `%5C` separate segments and `%2E` makes dot segments, as 2.4.0 resolved it.
   */
  target: string;
  /**
   * The target uses a name OPC forbids (ECMA-376 Part 2 §6.2.2): a segment
   * with `%2F` or `%5C`, a percent-encoded dot segment (`%2E`, `%2E%2E`,
   * `.%2E`), or a segment other than `.` and `..` that ends in a dot.
   */
  forbidden?: boolean;
  /** For a forbidden target, the part it names under the other reading (see resolveTarget), if that differs from `target`. */
  altTarget?: string;
  /**
   * The target is longer than any part name a zip entry can carry (TOO_LONG):
   * it was not resolved, `target` is '' and matches no part.
   */
  tooLong?: boolean;
  external: boolean;
  /**
   * Read as internal, but it may point outside the package (JSE-85): its
   * TargetMode is neither `Internal` nor `External` (in any case, not
   * trimmed); there is a second, prefixed or differently cased TargetMode
   * attribute; or the target, or any other Target-named attribute, starts
   * with a URI scheme or `//` or contains a backslash. The model still reads
   * the target as a part name; the package scan reports it as an external
   * target.
   */
  outside?: boolean;
}

/** A URI scheme (RFC 3986) at the start, after spaces; a network-path reference (`//`); or a backslash anywhere. */
export function pointsOutside(target: string): boolean {
  if (target.includes("\\")) return true;
  const t = target.trimStart();
  return t.startsWith("//") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(t);
}

/**
 * Whether the attributes of a `<Relationship>` read as internal may name a
 * target outside the package (Relationship.outside). One pass over the
 * attributes as written (duplicates included), linear in the tag.
 */
function outsideByAttributes(a: XmlAttrs): boolean {
  let modes = 0;
  for (const [q, v] of a.entries()) {
    const colon = q.indexOf(":");
    if (q === "xmlns" || (colon > 0 && q.slice(0, colon) === "xmlns")) continue;
    const len = q.length - colon - 1;
    if (len !== 10 && len !== 6) continue;
    const local = (colon === -1 ? q : q.slice(colon + 1)).toLowerCase();
    if (local === "targetmode") {
      if (q !== "TargetMode" || ++modes > 1) return true;
      const mode = v.toLowerCase();
      if (mode !== "internal" && mode !== "external") return true;
    } else if (local === "target" && pointsOutside(v)) return true;
  }
  return false;
}

/**
 * A zip entry name has at most 65,535 bytes, and each character of a target
 * stands for at least a third of a byte once decoded (`%XX` is one byte). A
 * target or PartName longer than this is not resolved or canonicalised and
 * counts as forbidden. The length is taken before dot segments are resolved,
 * so a padded target (`./` repeated) that would resolve to a real part is
 * not followed: that part is missing for `read` (2.4.0 read it).
 */
export const TOO_LONG: number = 3 * 65_535;

export class Package {
  /** partKey(name) -> entry. */
  private readonly parts = new Map<string, ZipEntryInfo>();
  /** entry -> partKey(entry.name), computed once. */
  private readonly keys = new Map<ZipEntryInfo, string>();
  /**
   * Names OPC forbids, in the order found: zip entries (see `forbiddenName`),
   * then `[Content_Types].xml` when one of its PartNames is forbidden.
   */
  readonly forbiddenNames: string[] = [];
  /**
   * Relationships that are not well-formed, by relationships part (entry
   * name): an element without `Id` (or with an empty one) or without
   * `Target`. They are left out of `rels()`, so the model ignores them as
   * 2.4.0 did, but the package scan classifies them. One without `Type` is
   * listed with type '' (nothing to classify).
   */
  readonly malformedRels: Map<string, Relationship[]> = new Map();
  /** 2.4.0's override table (raw lower-case PartName, last wins), for format detection only. */
  private readonly legacyOverrides = new Map<string, string>();
  /** partKey(part name) -> content types, in the order [Content_Types].xml lists them. */
  private readonly overrides = new Map<string, string[]>();
  /** Extension (lower case) -> content types. */
  private readonly defaults = new Map<string, string[]>();

  /**
   * Indexes the zip entries by part name. Two entries whose names are
   * equivalent (equal in canonical form, case-insensitively) make the package
   * invalid: ZIP_INVALID, as OPC requires. Consults the signal for every
   * entry (each costs work linear in its name, up to 64 KB).
   */
  constructor(readonly ctx: ReadContext) {
    const entries = ctx.zip.entries;
    for (let i = 0; i < entries.length; i++) {
      ctx.checkAbort();
      const e = entries[i]!;
      if (e.name.endsWith("/")) continue; // directory entries
      const key = partKey(e.name);
      const earlier = this.parts.get(key);
      if (earlier) {
        const how = earlier.name.toLowerCase() === e.name.toLowerCase() ? "differ only in case" : "are equivalent (they differ only in case or percent-encoding)";
        throw new FormatError("ZIP_INVALID", `Part names ${excerpt(earlier.name)} and ${excerpt(e.name)} ${how}.`, {
          details: { entry: e.name },
        });
      }
      this.parts.set(key, e);
      this.keys.set(e, key);
      if (forbiddenName(e.name, false)) this.forbiddenNames.push(e.name);
    }
    ctx.checkAbort();
  }

  /** The lookup key of a zip entry of this package (partKey of its name, computed once). */
  keyOf(entry: ZipEntryInfo): string {
    return this.keys.get(entry) ?? partKey(entry.name);
  }

  part(name: string): ZipEntryInfo | undefined {
    if (name.length > TOO_LONG) return undefined; // cannot name a part (TOO_LONG)
    return this.parts.get(partKey(name));
  }

  get partNames(): string[] {
    return [...this.parts.values()].map((e) => e.name);
  }

  async loadContentTypes(): Promise<void> {
    const entry = this.part("[Content_Types].xml");
    if (!entry) return;
    let badPartName = false;
    await this.ctx.parse(entry, {
      open: (name, a) => {
        if (name === "Default") {
          const ext = a.get("Extension");
          const type = a.get("ContentType");
          if (ext && type) push(this.defaults, ext.toLowerCase(), type);
        } else if (name === "Override") {
          const part = a.get("PartName");
          const type = a.get("ContentType");
          if (!part || !type) return;
          this.legacyOverrides.set(stripSlash(part).toLowerCase(), type);
          if (part.length > TOO_LONG) {
            badPartName = true;
            return;
          }
          if (forbiddenName(part, false)) badPartName = true;
          // Under both readings, so a type given through a forbidden spelling still applies.
          const key = partKey(part);
          push(this.overrides, key, type);
          const decoded = partKey(resolveTarget("", part));
          if (decoded !== key) push(this.overrides, decoded, type);
        }
      },
      close: () => {},
      text: () => {},
    });
    if (badPartName) this.forbiddenNames.push(entry.name);
  }

  /** The content type of a part for format decisions, exactly as 2.4.0: the last Override with the same raw PartName (case-insensitive), else the last Default for its extension. */
  contentType(name: string): string | undefined {
    // Format decisions use 2.4.0's table exactly: raw lower-case PartName, the last given.
    const key = stripSlash(name).toLowerCase();
    const o = this.legacyOverrides.get(key);
    if (o) return o;
    const dot = key.lastIndexOf(".");
    return dot === -1 ? undefined : this.defaults.get(key.slice(dot + 1))?.at(-1);
  }

  /**
   * Every content type [Content_Types].xml gives the part: all Overrides with
   * an equivalent part name, else all Defaults for its extension. The package
   * scan checks each, so a later passive entry cannot hide an active one.
   */
  contentTypes(name: string): string[] {
    if (name.length > TOO_LONG) return [];
    const key = partKey(name);
    const o = this.overrides.get(key);
    if (o) return o;
    const dot = key.lastIndexOf(".");
    const slash = key.lastIndexOf("/");
    return (dot > slash ? this.defaults.get(key.slice(dot + 1)) : undefined) ?? [];
  }

  /** Content types of the overrides for format detection: one per raw PartName, the last given, exactly as 2.4.0. */
  get overrideTypes(): string[] {
    return [...this.legacyOverrides.values()];
  }

  /** The relationships part of `source` ('' for the package), whether or not it exists. */
  relsPartOf(source: string): string {
    const src = stripSlash(source);
    const slash = src.lastIndexOf("/");
    const dir = slash === -1 ? "" : src.slice(0, slash + 1);
    const file = slash === -1 ? src : src.slice(slash + 1);
    return `${dir}_rels/${file}.rels`;
  }

  /**
   * Relationships of `source` ('' for the package). Missing rels part: [].
   * Each relationships part is parsed once per read and the result shared, so
   * callers must not change the array. With `peek`, a part not read before is
   * not marked as consumed (InternalReadOptions.retainParts still keeps it).
   */
  async rels(source: string, options?: { peek?: boolean }): Promise<Relationship[]> {
    const entry = this.part(this.relsPartOf(source));
    if (!entry) return [];
    const consumed = this.ctx.consumed;
    const cached = this.relsCache.get(entry.name);
    if (cached) {
      if (!options?.peek) consumed.add(entry.name);
      return cached;
    }
    const wasConsumed = consumed.has(entry.name);
    try {
      const out = await this.parseRels(entry, source);
      this.relsCache.set(entry.name, out);
      return out;
    } finally {
      if (options?.peek && !wasConsumed) consumed.delete(entry.name);
    }
  }

  private readonly relsCache = new Map<string, Relationship[]>();

  private async parseRels(entry: ZipEntryInfo, source: string): Promise<Relationship[]> {
    const src = stripSlash(source);
    const slash = src.lastIndexOf("/");
    const dir = slash === -1 ? "" : src.slice(0, slash + 1);
    const out: Relationship[] = [];
    const malformed: Relationship[] = [];
    await this.ctx.parse(entry, {
      open: (name, a: XmlAttrs) => {
        if (name !== "Relationship") return;
        const id = a.get("Id");
        const type = a.get("Type") ?? "";
        const target = a.get("Target");
        const external = (a.get("TargetMode") ?? "").toLowerCase() === "external";
        const rel: Relationship = { id: id ?? "", type, kind: type.slice(type.lastIndexOf("/") + 1), target: "", external };
        if (!external && outsideByAttributes(a)) rel.outside = true;
        if (target === undefined) {
          malformed.push(rel); // classified by its type alone
          return;
        }
        if (external) rel.target = target;
        else if (target.trim().length > TOO_LONG) {
          rel.tooLong = true;
          rel.forbidden = true;
        } else {
          const readings = resolveReadings(dir, target);
          rel.target = readings.target;
          const key = partKey(rel.target);
          if (forbiddenName(stripFragment(target), true) || isPackageMetadata(key)) rel.forbidden = true;
          if (readings.alt !== undefined) {
            const altKey = partKey(readings.alt);
            if (altKey !== key) {
              rel.altTarget = readings.alt;
              if (isPackageMetadata(altKey)) rel.forbidden = true;
            }
          }
        }
        if (!id || !type) malformed.push(rel);
        else out.push(rel);
      },
      close: () => {},
      text: () => {},
    });
    if (malformed.length) this.malformedRels.set(entry.name, malformed);
    this.ctx.relsParsed?.(entry.name, out);
    return out;
  }
}

/**
 * A relationships part (`…/_rels/<name>.rels`) or `[Content_Types].xml`, by
 * part key: package metadata that OPC forbids as a relationship target.
 */
export function isPackageMetadata(key: string): boolean {
  if (key === "[content_types].xml") return true;
  if (!key.endsWith(".rels")) return false;
  const slash = key.lastIndexOf("/");
  const parent = key.slice(0, slash === -1 ? 0 : slash);
  return parent === "_rels" || parent.endsWith("/_rels");
}

/** The owner of a relationships part (`a/_rels/b.xml.rels` -> `a/b.xml`, `_rels/.rels` -> ''), or undefined if `name` is not one. */
export function relsOwner(name: string): string | undefined {
  const slash = name.lastIndexOf("/");
  const file = name.slice(slash + 1);
  if (slash === -1 || !/\.rels$/i.test(file)) return undefined;
  const parent = name.slice(0, slash);
  const parentSlash = parent.lastIndexOf("/");
  if (parent.slice(parentSlash + 1).toLowerCase() !== "_rels") return undefined;
  return parent.slice(0, parentSlash + 1) + file.slice(0, -5);
}

function stripSlash(name: string): string {
  return name.startsWith("/") ? name.slice(1) : name;
}

function push(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function stripFragment(target: string): string {
  const hash = target.indexOf("#");
  return hash === -1 ? target : target.slice(0, hash);
}

/**
 * True when a part name or relationship target uses a segment OPC forbids
 * (ECMA-376 Part 2 §6.2.2): one containing `%2F` or `%5C`, a percent-encoded
 * dot segment (`%2E`, `%2E%2E`, `.%2E`, `%2E.`), or one ending in a dot. For
 * a relationship target (`isTarget`), the literal `.` and `..` segments of a
 * relative reference are allowed; in a zip entry name they are forbidden too.
 * Segments are split on `/` and, in a target, on `\`. Linear in the length.
 */
export function forbiddenName(name: string, isTarget: boolean): boolean {
  const n = name.length;
  let segStart = 0;
  for (let i = 0; i <= n; i++) {
    const c = i < n ? name.charCodeAt(i) : 0x2f;
    if (c !== 0x2f && !(isTarget && c === 0x5c)) continue;
    if (i > segStart && forbiddenSegment(name, segStart, i, isTarget)) return true;
    segStart = i + 1;
  }
  return false;
}

function forbiddenSegment(s: string, from: number, to: number, isTarget: boolean): boolean {
  // Scan the segment once: encoded separators, and whether it ends in a (possibly encoded) dot.
  let lastIsDot = false;
  let literalDotSegment = true;
  for (let i = from; i < to; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x25 && i + 2 < to) {
      const h = (s.charCodeAt(i + 1) << 8) | (s.charCodeAt(i + 2) | 0x20);
      if (h === ((0x32 << 8) | 0x66) || h === ((0x35 << 8) | 0x63)) return true; // %2F, %5C
      if (h === ((0x32 << 8) | 0x65)) {
        lastIsDot = true; // %2E
        literalDotSegment = false;
        i += 2;
        continue;
      }
    }
    lastIsDot = c === 0x2e;
    if (!lastIsDot) literalDotSegment = false;
  }
  if (!lastIsDot) return false;
  if (isTarget && literalDotSegment && to - from <= 2) return false; // "." and ".." in a relative reference
  return true;
}

/**
 * Part-name equivalence (OPC, ECMA-376 Part 2 §6.2.2.3 and the zip mapping of
 * §7.3.4): `name` with its percent-escapes decoded once, as UTF-8. Kept
 * encoded (upper-case hex), so that nothing decoded can act as structure or
 * as a new escape: `%2F`, `%5C`, `%25`, a `%` that does not start an escape
 * (written `%25`), and each byte that is not part of a valid UTF-8 sequence.
 * Not lower-cased. Idempotent: canonicalPartName(canonicalPartName(s)) ===
 * canonicalPartName(s). One linear pass, no decoder calls.
 */
export function canonicalPartName(name: string): string {
  let i = name.indexOf("%");
  if (i === -1) return name;
  const n = name.length;
  let out = "";
  /** Start of the input not yet copied: text that canonicalises to itself is copied in one slice. */
  let from = 0;
  const emit = (end: number, text: string, next: number): void => {
    out += name.slice(from, end) + text;
    from = next;
  };
  while (i < n) {
    if (name.charCodeAt(i) !== 0x25) {
      i = name.indexOf("%", i);
      if (i === -1) break;
      continue;
    }
    const b = hexByte(name, i);
    if (b < 0) {
      emit(i, "%25", i + 1); // a '%' that starts no escape
      i++;
      continue;
    }
    if (b === 0x25 || b === 0x2f || b === 0x5c || b >= 0x80) {
      // Kept encoded unless it starts a valid UTF-8 sequence.
      const len = b >= 0x80 ? utf8Length(name, i, b) : 0;
      if (len) {
        let cp = len === 2 ? b & 0x1f : len === 3 ? b & 0x0f : b & 0x07;
        for (let k = 1; k < len; k++) cp = (cp << 6) | (hexByte(name, i + 3 * k) & 0x3f);
        emit(i, String.fromCodePoint(cp), i + 3 * len);
        i += 3 * len;
      } else {
        // Already canonical when written with upper-case hex digits.
        if (name.charCodeAt(i + 1) > 0x60 || name.charCodeAt(i + 2) > 0x60) emit(i, HEX[b]!, i + 3);
        i += 3;
      }
      continue;
    }
    emit(i, String.fromCharCode(b), i + 3);
    i += 3;
  }
  return from === 0 ? name : out + name.slice(from);
}

const HEX: readonly string[] = Array.from({ length: 256 }, (_, b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`);

/**
 * The length in bytes of the valid UTF-8 sequence whose lead byte `b` is the
 * escape at `i` (its continuation bytes are the escapes that follow), or 0.
 * Rejects overlong forms, surrogates and code points above U+10FFFF.
 */
function utf8Length(name: string, i: number, b: number): number {
  const len = b >= 0xc2 && b <= 0xdf ? 2 : b >= 0xe0 && b <= 0xef ? 3 : b >= 0xf0 && b <= 0xf4 ? 4 : 0;
  for (let k = 1; k < len; k++) {
    const cb = hexByte(name, i + 3 * k);
    if (cb < 0 || (cb & 0xc0) !== 0x80) return 0;
    if (k === 1 && ((b === 0xe0 && cb < 0xa0) || (b === 0xed && cb > 0x9f) || (b === 0xf0 && cb < 0x90) || (b === 0xf4 && cb > 0x8f))) return 0;
  }
  return len;
}

/** The byte of the escape `%XX` at `i`, or -1. */
function hexByte(s: string, i: number): number {
  if (s.charCodeAt(i) !== 0x25 || i + 2 >= s.length) return -1;
  const h = hexDigit(s.charCodeAt(i + 1));
  const l = hexDigit(s.charCodeAt(i + 2));
  return h < 0 || l < 0 ? -1 : (h << 4) | l;
}

function hexDigit(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  const l = c | 0x20;
  return l >= 0x61 && l <= 0x66 ? l - 0x61 + 10 : -1;
}

/** The lookup key of a part name: canonical, no leading '/', lower case (part names compare case-insensitively). */
export function partKey(name: string): string {
  return canonicalPartName(stripSlash(name)).toLowerCase();
}

/**
 * Resolves a relationship target against the source part's folder, as a
 * decoder reads it (and as 2.4.0 did): `/`, `\`, `%2F` and `%5C` separate
 * segments, and a segment that is `.` or `..` once `%2E` is decoded is a dot
 * segment. Each other segment is put in canonical form once. For a target
 * OPC allows this is the only reading; for others, see resolveTargetLiteral.
 */
export function resolveTarget(baseDir: string, target: string): string {
  return resolveReadings(baseDir, target).target;
}

/**
 * Both readings of a relationship target. `target` is the one `read` uses,
 * as 2.4.0 resolved it: decoded (resolveTargetDecoded), or, when the target
 * has an escape that is not valid UTF-8 or a `%` that starts no escape (2.4.0's
 * decodeURIComponent threw and the target was kept raw), literal
 * (resolveTargetLiteral). `alt` is the other reading, when the target has
 * an escape that can change its structure (`%2F`, `%5C`, `%2E`).
 */
export function resolveReadings(baseDir: string, target: string): { target: string; alt?: string } {
  const t = stripFragment(target);
  const structural = /%(2f|5c|2e)/i.test(t);
  if (malformedEscapes(t)) {
    const literal = resolveTargetLiteral(baseDir, t);
    return structural ? { target: literal, alt: resolveTargetDecoded(baseDir, t) } : { target: literal };
  }
  const decoded = resolveTargetDecoded(baseDir, t);
  return structural ? { target: decoded, alt: resolveTargetLiteral(baseDir, t) } : { target: decoded };
}

/** True when decodeURIComponent would throw: a `%` that starts no escape, or escapes that are not valid UTF-8. Linear. */
export function malformedEscapes(name: string): boolean {
  let i = name.indexOf("%");
  while (i !== -1) {
    const b = hexByte(name, i);
    if (b < 0) return true;
    if (b < 0x80) i += 3;
    else {
      const len = utf8Length(name, i, b);
      if (!len) return true;
      i += 3 * len;
    }
    i = name.indexOf("%", i);
  }
  return false;
}

/**
 * The decoder's reading: `/`, `\`, `%2F` and `%5C` separate segments, and a
 * segment that is `.` or `..` once `%2E` is decoded is a dot segment. Each
 * other segment is put in canonical form once.
 */
export function resolveTargetDecoded(baseDir: string, target: string): string {
  const t = stripFragment(target).replace(/%2f|%5c|\\/gi, "/");
  const segments = t.startsWith("/") ? [] : baseDir.split("/").filter((s) => s !== "");
  for (const seg of t.split("/")) {
    const dots = seg.length <= 6 ? seg.replace(/%2e/gi, ".") : seg;
    if (dots === "" || dots === ".") continue;
    if (dots === "..") segments.pop();
    else segments.push(canonicalPartName(seg));
  }
  return segments.join("/");
}

/**
 * Resolves a relationship target taking every escape literally: only `/` and
 * `\` separate segments and only literal `.` and `..` are dot segments, so
 * `%2E%2E`, `%2F` and `%5C` stay part of a name.
 */
export function resolveTargetLiteral(baseDir: string, target: string): string {
  const t = stripFragment(target).replace(/\\/g, "/");
  const segments = t.startsWith("/") ? [] : baseDir.split("/").filter((s) => s !== "");
  for (const seg of t.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") segments.pop();
    else segments.push(canonicalPartName(seg));
  }
  return segments.join("/");
}
