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
  /** For a forbidden target, the part it names when escapes are taken literally, if that differs from `target`. */
  literalTarget?: string;
  external: boolean;
}

export class Package {
  /** partKey(name) -> entry. */
  private readonly parts = new Map<string, ZipEntryInfo>();
  /** entry -> partKey(entry.name), computed once. */
  private readonly keys = new Map<ZipEntryInfo, string>();
  /** Zip entries whose names OPC forbids (see `forbiddenName`), in zip order. */
  readonly forbiddenNames: string[] = [];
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
    return this.parts.get(partKey(name));
  }

  get partNames(): string[] {
    return [...this.parts.values()].map((e) => e.name);
  }

  async loadContentTypes(): Promise<void> {
    const entry = this.part("[Content_Types].xml");
    if (!entry) return;
    await this.ctx.parse(entry, {
      open: (name, a) => {
        if (name === "Default") {
          const ext = a.get("Extension");
          const type = a.get("ContentType");
          if (ext && type) push(this.defaults, ext.toLowerCase(), type);
        } else if (name === "Override") {
          const part = a.get("PartName");
          const type = a.get("ContentType");
          if (part && type) push(this.overrides, partKey(part), type);
        }
      },
      close: () => {},
      text: () => {},
    });
  }

  /** The content type of a part: the last Override for an equivalent name, else the last Default for its extension (as 2.4.0). */
  contentType(name: string): string | undefined {
    return this.contentTypes(name).at(-1);
  }

  /**
   * Every content type [Content_Types].xml gives the part: all Overrides with
   * an equivalent part name, else all Defaults for its extension. The package
   * scan checks each, so a later passive entry cannot hide an active one.
   */
  contentTypes(name: string): string[] {
    const key = partKey(name);
    const o = this.overrides.get(key);
    if (o) return o;
    const dot = key.lastIndexOf(".");
    const slash = key.lastIndexOf("/");
    return (dot > slash ? this.defaults.get(key.slice(dot + 1)) : undefined) ?? [];
  }

  /** Content types of all overrides (for format detection). */
  get overrideTypes(): string[] {
    return [...this.overrides.values()].flat();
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
    await this.ctx.parse(entry, {
      open: (name, a: XmlAttrs) => {
        if (name !== "Relationship") return;
        const id = a.get("Id");
        const type = a.get("Type");
        const target = a.get("Target");
        if (!id || !type || target === undefined) return;
        const external = (a.get("TargetMode") ?? "").toLowerCase() === "external";
        const rel: Relationship = { id, type, kind: type.slice(type.lastIndexOf("/") + 1), target: external ? target : resolveTarget(dir, target), external };
        if (!external && forbiddenName(stripFragment(target), true)) {
          rel.forbidden = true;
          const literal = resolveTargetLiteral(dir, target);
          if (partKey(literal) !== partKey(rel.target)) rel.literalTarget = literal;
        }
        out.push(rel);
      },
      close: () => {},
      text: () => {},
    });
    return out;
  }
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
      const len = b >= 0xc2 && b <= 0xdf ? 2 : b >= 0xe0 && b <= 0xef ? 3 : b >= 0xf0 && b <= 0xf4 ? 4 : 0;
      let cp = len === 2 ? b & 0x1f : len === 3 ? b & 0x0f : b & 0x07;
      let ok = len > 0;
      for (let k = 1; ok && k < len; k++) {
        const cb = hexByte(name, i + 3 * k);
        if (cb < 0 || (cb & 0xc0) !== 0x80) ok = false;
        else if (k === 1 && ((b === 0xe0 && cb < 0xa0) || (b === 0xed && cb > 0x9f) || (b === 0xf0 && cb < 0x90) || (b === 0xf4 && cb > 0x8f))) ok = false;
        else cp = (cp << 6) | (cb & 0x3f);
      }
      if (ok) {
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
