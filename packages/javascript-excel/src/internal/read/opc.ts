/**
 * Open Packaging Conventions for the reader: part lookup (case-insensitive,
 * as OPC requires), [Content_Types].xml and relationship parts. Internal.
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
  /** Resolved part name without a leading '/', or the raw target when external. */
  target: string;
  external: boolean;
}

export class Package {
  /** partKey(name) -> entry; the first entry of a key in zip order. */
  private readonly parts = new Map<string, ZipEntryInfo>();
  /**
   * Entries whose name is equivalent to an earlier entry's (they differ in
   * percent-encoding, e.g. `a b` and `a%20b`). No relationship can reach them,
   * so the package scan lists them as unreferenced.
   */
  readonly shadowed: ZipEntryInfo[] = [];
  /** partKey(part name) -> content type. */
  private readonly overrides = new Map<string, string>();
  /** Extension (lower case) -> content type. */
  private readonly defaults = new Map<string, string>();

  constructor(readonly ctx: ReadContext) {
    for (const e of ctx.zip.entries) {
      if (e.name.endsWith("/")) continue; // directory entries
      const key = partKey(e.name);
      const earlier = this.parts.get(key);
      if (earlier) {
        if (earlier.name.toLowerCase() !== e.name.toLowerCase()) {
          this.shadowed.push(e);
          continue;
        }
        throw new FormatError("ZIP_INVALID", `Part names ${excerpt(earlier.name)} and ${excerpt(e.name)} differ only in case.`, {
          details: { entry: e.name },
        });
      }
      this.parts.set(key, e);
    }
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
          if (ext && type) this.defaults.set(ext.toLowerCase(), type);
        } else if (name === "Override") {
          const part = a.get("PartName");
          const type = a.get("ContentType");
          if (part && type) this.overrides.set(partKey(part), type);
        }
      },
      close: () => {},
      text: () => {},
    });
  }

  contentType(name: string): string | undefined {
    const key = partKey(name);
    const o = this.overrides.get(key);
    if (o) return o;
    const dot = key.lastIndexOf(".");
    return dot === -1 ? undefined : this.defaults.get(key.slice(dot + 1));
  }

  /** Content types of all overrides (for format detection). */
  get overrideTypes(): string[] {
    return [...this.overrides.values()];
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
        out.push({
          id,
          type,
          kind: type.slice(type.lastIndexOf("/") + 1),
          target: external ? target : resolveTarget(dir, target),
          external,
        });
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

/**
 * Part-name equivalence (OPC, ECMA-376 Part 2 §6.2.2.3 and the zip mapping of
 * §7.3.4): `name` with percent-escapes decoded (as UTF-8), except `%2F`, `%5C`
 * and `%25`, which stay encoded (upper-case hex) so that an escape can never
 * become a folder separator or a new escape. Idempotent. Not lower-cased.
 */
export function canonicalPartName(name: string): string {
  if (!name.includes("%")) return name;
  let out = "";
  let i = 0;
  const bytes: number[] = [];
  const flush = (): void => {
    if (!bytes.length) return;
    // Each valid UTF-8 sequence is decoded; a byte that starts none stays an escape.
    let j = 0;
    while (j < bytes.length) {
      const lead = bytes[j]!;
      const len = lead < 0x80 ? 1 : lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
      const text = len && j + len <= bytes.length ? utf8(bytes.slice(j, j + len)) : undefined;
      if (text === undefined) {
        out += hex(lead);
        j++;
      } else {
        out += text;
        j += len;
      }
    }
    bytes.length = 0;
  };
  while (i < name.length) {
    const m = name.charCodeAt(i) === 0x25 ? /^%([0-9A-Fa-f]{2})/.exec(name.slice(i, i + 3)) : null;
    if (m) {
      const byte = parseInt(m[1]!, 16);
      if (byte === 0x2f || byte === 0x5c || byte === 0x25) {
        flush();
        out += hex(byte);
      } else bytes.push(byte);
      i += 3;
      continue;
    }
    flush();
    out += name[i];
    i++;
  }
  flush();
  return out;
}

interface FatalDecoder {
  decode(input: Uint8Array): string;
}
let utf8Decoder: FatalDecoder | undefined;

function utf8(bytes: number[]): string | undefined {
  // Created on first use, the same global the part parser uses (context.ts).
  utf8Decoder ??= new (globalThis as unknown as { TextDecoder: new (label: string, options: { fatal: boolean }) => FatalDecoder }).TextDecoder("utf-8", { fatal: true });
  try {
    return utf8Decoder.decode(new Uint8Array(bytes));
  } catch {
    return undefined;
  }
}

function hex(byte: number): string {
  return `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
}

/** The lookup key of a part name: canonical, no leading '/', lower case (part names compare case-insensitively). */
export function partKey(name: string): string {
  return canonicalPartName(stripSlash(name)).toLowerCase();
}

/**
 * Resolves a relationship target against the source part's folder. Only
 * literal `.` and `..` segments are dot segments, and only a literal `/` or
 * `\` separates segments; each segment is then put in canonical form
 * (`canonicalPartName`), so `%2E%2E`, `%2F` and `%5C` stay part of a name.
 */
export function resolveTarget(baseDir: string, target: string): string {
  let t = target;
  const hash = t.indexOf("#");
  if (hash !== -1) t = t.slice(0, hash);
  t = t.replace(/\\/g, "/");
  const segments = t.startsWith("/") ? [] : baseDir.split("/").filter((s) => s !== "");
  for (const seg of t.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") segments.pop();
    else segments.push(canonicalPartName(seg));
  }
  return segments.join("/");
}
