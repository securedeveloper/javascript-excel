/**
 * Bytes -> text for readCsv (docs/api.md §5.3): a UTF-8, UTF-16LE or UTF-16BE
 * BOM wins; otherwise the `encoding` label applies (default utf-8). Invalid
 * bytes become U+FFFD and the caller adds a CSV_INVALID_ENCODING warning.
 *
 * `encoding: 'auto'` (JSE-73): a BOM still wins; otherwise strict UTF-8, then
 * strict Windows-1252 (the five bytes it leaves undefined are not text). Bytes
 * that are neither throw FormatError CSV_INVALID_ENCODING.
 *
 * The binary check (`findBinary`) looks at the decoded text.
 */

import { EnvironmentError, FormatError } from "../../errors";

interface TextDecoderLike {
  readonly encoding: string;
  decode(input: Uint8Array): string;
}
type TextDecoderCtor = new (label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean }) => TextDecoderLike;

export interface Decoded {
  text: string;
  bom: boolean;
  /** The label used: the BOM's encoding or the caller's label, as given (for messages). */
  encoding: string;
  /** The decoder's WHATWG name for it, e.g. 'windows-1252' for 'latin1'. */
  canonical: string;
  invalid: boolean;
  /** Bytes before the text (the BOM). */
  bomBytes: number;
}

function decoderCtor(): TextDecoderCtor {
  const Ctor = (globalThis as unknown as { TextDecoder?: TextDecoderCtor }).TextDecoder;
  if (typeof Ctor !== "function") {
    throw new EnvironmentError("ENVIRONMENT_UNSUPPORTED", "TextDecoder is not available in this runtime.", { details: { api: "TextDecoder" } });
  }
  return Ctor;
}

function sniffBom(bytes: Uint8Array): { encoding: string; length: number } | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { encoding: "utf-8", length: 3 };
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { encoding: "utf-16le", length: 2 };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { encoding: "utf-16be", length: 2 };
  return undefined;
}

export function decodeBytes(bytes: Uint8Array, label: string): Decoded {
  const Ctor = decoderCtor();
  const sniffed = sniffBom(bytes);
  const encoding = sniffed ? sniffed.encoding : label;
  const bomBytes = sniffed ? sniffed.length : 0;
  const body = sniffed ? bytes.subarray(bomBytes) : bytes;
  let strict: TextDecoderLike;
  try {
    strict = new Ctor(encoding, { fatal: true, ignoreBOM: true });
  } catch {
    throw new TypeError(`encoding ${JSON.stringify(label)} is not supported by this runtime's TextDecoder`);
  }
  const canonical = strict.encoding;
  try {
    return { text: strict.decode(body), bom: sniffed !== undefined, encoding, canonical, invalid: false, bomBytes };
  } catch {
    const loose = new Ctor(encoding, { fatal: false, ignoreBOM: true });
    return { text: loose.decode(body), bom: sniffed !== undefined, encoding, canonical, invalid: true, bomBytes };
  }
}

/** The bytes Windows-1252 leaves undefined (WHATWG's decoder maps them to C1 controls). */
function isUndefined1252(b: number): boolean {
  return b === 0x81 || b === 0x8d || b === 0x8f || b === 0x90 || b === 0x9d;
}

/** `encoding: 'auto'`: BOM, else strict UTF-8, else strict Windows-1252, else CSV_INVALID_ENCODING. */
export function decodeAuto(bytes: Uint8Array): Decoded {
  const Ctor = decoderCtor();
  const sniffed = sniffBom(bytes);
  if (sniffed) {
    try {
      const text = new Ctor(sniffed.encoding, { fatal: true, ignoreBOM: true }).decode(bytes.subarray(sniffed.length));
      return { text, bom: true, encoding: sniffed.encoding, canonical: sniffed.encoding, invalid: false, bomBytes: sniffed.length };
    } catch {
      throw new FormatError("CSV_INVALID_ENCODING", `The input starts with a ${sniffed.encoding} byte order mark but is not valid ${sniffed.encoding}.`, {
        details: { encodings: [sniffed.encoding] },
      });
    }
  }
  try {
    const text = new Ctor("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { text, bom: false, encoding: "utf-8", canonical: "utf-8", invalid: false, bomBytes: 0 };
  } catch {
    // Not UTF-8: Windows-1252, unless a byte it leaves undefined occurs.
  }
  for (let i = 0; i < bytes.length; i++) {
    if (isUndefined1252(bytes[i]!)) {
      throw new FormatError("CSV_INVALID_ENCODING", `The input is neither valid UTF-8 nor valid Windows-1252 (byte ${i} is undefined in Windows-1252).`, {
        details: { encodings: ["utf-8", "windows-1252"], byteOffset: i },
      });
    }
  }
  const text = new Ctor("windows-1252", { ignoreBOM: true }).decode(bytes);
  return { text, bom: false, encoding: "windows-1252", canonical: "windows-1252", invalid: false, bomBytes: 0 };
}

/**
 * True for a character rejectBinary refuses: C0 controls other than TAB, LF, VT, FF,
 * CR and ESC, and DEL; with `c1`, also U+0080..U+009F (Windows-1252 text, where only
 * the undefined bytes decode to them).
 */
function isBinaryChar(c: number, c1: boolean): boolean {
  if (c < 0x20) return c < 0x09 || (c > 0x0d && c !== 0x1b);
  if (c === 0x7f) return true;
  return c1 && c >= 0x80 && c <= 0x9f;
}

/** Index of the first refused character in text[from, to), or -1. Linear; stops at the first hit. */
export function findBinary(text: string, from: number, to: number, c1: boolean): number {
  const end = Math.min(to, text.length);
  for (let i = from; i < end; i++) {
    const c = text.charCodeAt(i);
    if ((c < 0x20 || c >= 0x7f) && isBinaryChar(c, c1)) return i;
  }
  return -1;
}

/**
 * Byte offset in the input of character `index` of text decoded without
 * replacements, for the encodings where that is exact; undefined otherwise.
 */
export function byteOffsetOf(d: Decoded, index: number): number | undefined {
  if (d.invalid) return undefined;
  switch (d.canonical) {
    case "utf-8": {
      let n = d.bomBytes;
      for (let i = 0; i < index; i++) {
        const c = d.text.charCodeAt(i);
        if (c < 0x80) n += 1;
        else if (c < 0x800) n += 2;
        else if (c >= 0xd800 && c <= 0xdbff) {
          n += 4; // a surrogate pair (valid UTF-8 never decodes to a lone one)
          i++;
        } else n += 3;
      }
      return n;
    }
    case "utf-16le":
    case "utf-16be":
      return d.bomBytes + 2 * index;
    case "windows-1252":
      return d.bomBytes + index;
    default:
      return undefined;
  }
}
