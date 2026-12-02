/// <reference types="node" />
// JSE-73: readCsv refuses binary input (rejectBinary), takes maxInputBytes, decodes
// UTF-8 then Windows-1252 (encoding: 'auto') and reports the encoding used, and can
// check a file without keeping its rows (keepRows: false). All fixtures are built here.
import { describe, expect, it } from "vitest";
import { parseCsv, readCsv, type CsvReadOptions } from "../../src/csv";
import { importDataset } from "../../src/import";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const bytes = (...parts: Array<string | number[] | Uint8Array>): Uint8Array => {
  const chunks = parts.map((p) => (typeof p === "string" ? enc(p) : Uint8Array.from(p)));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
};
const utf16 = (s: string, order: "le" | "be"): Uint8Array => {
  const le = Buffer.from(s, "utf16le");
  const body = new Uint8Array(le.length);
  for (let i = 0; i < le.length; i += 2) {
    body[i] = order === "le" ? le[i]! : le[i + 1]!;
    body[i + 1] = order === "le" ? le[i + 1]! : le[i]!;
  }
  return bytes(order === "le" ? [0xff, 0xfe] : [0xfe, 0xff], body);
};
/** Windows-1252 bytes for text made of ASCII, Latin-1 letters and €. */
const cp1252 = (s: string): Uint8Array => Uint8Array.from([...s].map((c) => (c === "€" ? 0x80 : c.charCodeAt(0))));

const binary = (details: Record<string, unknown>) => expect.objectContaining({ name: "FormatError", code: "CSV_BINARY_INPUT", details: expect.objectContaining(details) });
const strictBinary: CsvReadOptions = { rejectBinary: true };

/** The C0 controls and DEL that rejectBinary refuses, and the ones it lets through. */
const REFUSED = [0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1c, 0x1d, 0x1e, 0x1f, 0x7f];
const ALLOWED = [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1b];

describe("readCsv rejectBinary", () => {
  it("is off by default: NUL and other controls are read as text, as in 2.4", async () => {
    const r = await readCsv(bytes("a,b\n", [0x00, 0x01], ",c\n"));
    expect(r.rows).toEqual([["a", "b"], ["\u0000\u0001", "c"]]);
  });

  it("refuses NUL at the start, in the middle and at the end, with its offset and not the content", async () => {
    await expect(readCsv(bytes([0x00], "a,b\n1,2\n"), strictBinary)).rejects.toEqual(binary({ offset: 0, byteOffset: 0, codePoint: 0, encoding: "utf-8" }));
    await expect(readCsv(bytes("secret,b\n1,", [0x00], "2\n"), strictBinary)).rejects.toEqual(binary({ offset: 11, byteOffset: 11, codePoint: 0, encoding: "utf-8" }));
    const end = bytes("a,b\n1,2\n", [0x00]);
    await expect(readCsv(end, strictBinary)).rejects.toEqual(binary({ offset: 8, byteOffset: 8, codePoint: 0, encoding: "utf-8" }));
    const err: unknown = await readCsv(bytes("secret,b\n1,", [0x00], "2\n"), strictBinary).catch((e: unknown) => e);
    expect((err as Error).message).not.toContain("secret");
    expect(JSON.stringify((err as { details: unknown }).details)).not.toContain("secret");
  });

  it("byteOffset counts UTF-8 bytes and the BOM; offset counts characters of the decoded text", async () => {
    const r = readCsv(bytes([0xef, 0xbb, 0xbf], "é漢,", [0x01]), strictBinary);
    await expect(r).rejects.toEqual(binary({ offset: 3, byteOffset: 3 + 2 + 3 + 1, codePoint: 1, encoding: "utf-8" }));
    await expect(readCsv(utf16("ab\u0002", "le"), strictBinary)).rejects.toEqual(binary({ offset: 2, byteOffset: 6, codePoint: 2, encoding: "utf-16le" }));
    await expect(readCsv(utf16("ab\u0002", "be"), strictBinary)).rejects.toEqual(binary({ offset: 2, byteOffset: 6, codePoint: 2, encoding: "utf-16be" }));
  });

  it.each(REFUSED)("refuses control 0x%s", async (c) => {
    await expect(readCsv(bytes("a,b\nx", [c], ",y\n"), strictBinary)).rejects.toEqual(binary({ offset: 5, codePoint: c }));
    await expect(readCsv(`a,b\nx${String.fromCharCode(c)},y\n`, strictBinary)).rejects.toEqual(binary({ offset: 5, codePoint: c }));
  });

  it.each(ALLOWED)("allows control 0x%s", async (c) => {
    const r = await readCsv(bytes("a,b\nx", [c], ",y\n"), strictBinary);
    expect(r.rows.flat().join("")).toContain(String.fromCharCode(c) === "\n" || String.fromCharCode(c) === "\r" ? "x" : `x${String.fromCharCode(c)}`);
  });

  it("allows C1 controls in UTF-8 and UTF-16 (NEL, and text mis-decoded once), and DEL is refused", async () => {
    expect((await readCsv(enc("a\u0085b,\u0080\u009f\n"), strictBinary)).rows).toEqual([["a\u0085b", "\u0080\u009f"]]);
    expect((await readCsv(utf16("a\u0090,b\n", "le"), strictBinary)).rows).toEqual([["a\u0090", "b"]]);
  });

  it("refuses the five bytes Windows-1252 leaves undefined when the text is decoded as Windows-1252", async () => {
    for (const b of [0x81, 0x8d, 0x8f, 0x90, 0x9d]) {
      await expect(readCsv(bytes("ab,", [b]), { encoding: "windows-1252", rejectBinary: true })).rejects.toEqual(
        binary({ offset: 3, byteOffset: 3, codePoint: b, encoding: "windows-1252" }),
      );
      // Without rejectBinary the label is decoded as before (TextDecoder maps them to U+0081 …).
      expect((await readCsv(bytes("ab,", [b]), { encoding: "windows-1252" })).rows).toEqual([["ab", String.fromCharCode(b)]]);
    }
    // The defined bytes in 0x80..0x9F are text: € ‚ ƒ „ … † ‡ ˆ ‰ Š ‹ Œ Ž ‘ ’ “ ” • – — ˜ ™ š › œ ž Ÿ
    const defined = Array.from({ length: 32 }, (_, i) => 0x80 + i).filter((b) => ![0x81, 0x8d, 0x8f, 0x90, 0x9d].includes(b));
    expect((await readCsv(Uint8Array.from(defined), { encoding: "windows-1252", rejectBinary: true })).rows[0]![0]).toBe(
      "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ",
    );
  });

  it("refuses PNG, PDF and zip files declared as CSV", async () => {
    const png = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
    const pdf = bytes("%PDF-1.7\n%", [0xe2, 0xe3, 0xcf, 0xd3], "\n1 0 obj\n<</Length 6/Filter/FlateDecode>>stream\n", [0x78, 0x9c, 0x03, 0x00, 0x00, 0x00], "\nendstream\n");
    const zip = bytes([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00], "data.csv");
    for (const encoding of [undefined, "auto"]) {
      await expect(readCsv(png, { encoding, rejectBinary: true })).rejects.toEqual(binary({ offset: 6, codePoint: 0x1a }));
      await expect(readCsv(pdf, { encoding, rejectBinary: true })).rejects.toMatchObject({ code: "CSV_BINARY_INPUT", details: { codePoint: 0x03 } });
      await expect(readCsv(zip, { encoding, rejectBinary: true })).rejects.toEqual(binary({ offset: 2, byteOffset: 2, codePoint: 0x03 }));
    }
    // importDataset takes it for CSV input, so a file named .csv is refused before any row is read.
    await expect(importDataset(png, { fileName: "upload.csv", rejectBinary: true })).rejects.toMatchObject({ code: "CSV_BINARY_INPUT" });
    await expect(importDataset(pdf, { format: "csv", encoding: "auto", rejectBinary: true })).rejects.toMatchObject({ code: "CSV_BINARY_INPUT" });
  });

  it("UTF-16 without a BOM is not guessed: its NUL bytes make it binary", async () => {
    const le = utf16("a,b\n", "le").subarray(2);
    await expect(readCsv(le, { encoding: "auto", rejectBinary: true })).rejects.toEqual(binary({ offset: 1, byteOffset: 1, codePoint: 0, encoding: "utf-8" }));
  });

  it("stops at the first hit", async () => {
    const r = readCsv(bytes("a", [0x02], "b", [0x00]), strictBinary);
    await expect(r).rejects.toEqual(binary({ offset: 1, codePoint: 2 }));
  });

  it("checks the text after a replacement: lenient decoding keeps CSV_INVALID_ENCODING behaviour, without byteOffset", async () => {
    await expect(readCsv(bytes([0xff], "a", [0x00]), strictBinary)).rejects.toEqual(
      expect.objectContaining({ code: "CSV_BINARY_INPUT", details: { offset: 2, codePoint: 0, encoding: "utf-8" } }),
    );
  });

  it("is validated; null is the default, as undefined", async () => {
    await expect(readCsv("a", { rejectBinary: "yes" as unknown as boolean })).rejects.toThrow(TypeError);
    expect((await readCsv("a\u0000", { rejectBinary: null as unknown as boolean })).rows).toEqual([["a\u0000"]]);
  });
});

describe("readCsv encoding: 'auto'", () => {
  const auto: CsvReadOptions = { encoding: "auto" };

  it("UTF-8 with and without a BOM", async () => {
    expect(await readCsv(enc("Größe,€\n"), auto)).toMatchObject({ rows: [["Größe", "€"]], bom: false, encoding: "utf-8", warnings: [] });
    expect(await readCsv(bytes([0xef, 0xbb, 0xbf], "Größe,€\n"), auto)).toMatchObject({ rows: [["Größe", "€"]], bom: true, encoding: "utf-8", warnings: [] });
    expect(await readCsv(enc("plain,ascii\n"), auto)).toMatchObject({ encoding: "utf-8" });
    expect(await readCsv(new Uint8Array(0), auto)).toMatchObject({ rows: [], encoding: "utf-8" });
  });

  it("UTF-16LE and UTF-16BE with a BOM", async () => {
    expect(await readCsv(utf16("Größe;€\n", "le"), auto)).toMatchObject({ rows: [["Größe", "€"]], bom: true, encoding: "utf-16le", delimiter: ";" });
    expect(await readCsv(utf16("Größe;€\n", "be"), auto)).toMatchObject({ rows: [["Größe", "€"]], bom: true, encoding: "utf-16be" });
  });

  it("Windows-1252 with umlauts and €", async () => {
    const r = await readCsv(cp1252("Straße;Größe;Preis\nÄpfel;Übergröße;3,50 €\n"), auto);
    expect(r).toMatchObject({ encoding: "windows-1252", bom: false, delimiter: ";", warnings: [] });
    expect(r.rows).toEqual([
      ["Straße", "Größe", "Preis"],
      ["Äpfel", "Übergröße", "3,50 €"],
    ]);
  });

  it("invalid UTF-8 that is valid Windows-1252 falls back", async () => {
    expect(await readCsv(bytes("caf", [0xe9], ",x\n"), auto)).toMatchObject({ rows: [["café", "x"]], encoding: "windows-1252", warnings: [] });
    // A UTF-8 lead byte at the very end is not UTF-8 either.
    expect(await readCsv(bytes("a,b", [0xc3]), auto)).toMatchObject({ rows: [["a", "bÃ"]], encoding: "windows-1252" });
  });

  it("bytes invalid in both are refused with CSV_INVALID_ENCODING, in both modes", async () => {
    const both = bytes("ok,", [0xe9, 0x81], "\n");
    for (const mode of ["lenient", "strict"] as const) {
      await expect(readCsv(both, { ...auto, mode })).rejects.toEqual(
        expect.objectContaining({ name: "FormatError", code: "CSV_INVALID_ENCODING", details: { encodings: ["utf-8", "windows-1252"], byteOffset: 4 } }),
      );
    }
    for (const b of [0x81, 0x8d, 0x8f, 0x90, 0x9d]) {
      await expect(readCsv(bytes([0xff, b]), auto)).rejects.toMatchObject({ code: "CSV_INVALID_ENCODING", details: { byteOffset: 1 } });
    }
  });

  it("a BOM wins and is not second-guessed: bytes invalid after it are refused", async () => {
    await expect(readCsv(bytes([0xef, 0xbb, 0xbf], "a", [0xe9]), auto)).rejects.toEqual(
      expect.objectContaining({ code: "CSV_INVALID_ENCODING", details: { encodings: ["utf-8"] } }),
    );
    // A lone surrogate in UTF-16LE.
    await expect(readCsv(bytes([0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00]), auto)).rejects.toMatchObject({ code: "CSV_INVALID_ENCODING", details: { encodings: ["utf-16le"] } });
  });

  it("only the exact 'auto' selects it: 'AUTO' is an unknown TextDecoder label, as in 2.4", async () => {
    await expect(readCsv(enc("a"), { encoding: "AUTO" })).rejects.toThrow(TypeError);
  });

  it("a string input is not decoded and has no encoding", async () => {
    const r = await readCsv("a,b", auto);
    expect(r.rows).toEqual([["a", "b"]]);
    expect(r.encoding).toBeUndefined();
  });

  it("without 'auto', readCsv reports the encoding it used, by its WHATWG name", async () => {
    expect((await readCsv(enc("a"))).encoding).toBe("utf-8");
    expect((await readCsv(cp1252("é"), { encoding: "latin1" })).encoding).toBe("windows-1252");
    expect((await readCsv(utf16("a", "le"), { encoding: "windows-1252" })).encoding).toBe("utf-16le");
    expect(parseCsv("a").encoding).toBeUndefined();
  });

  it("importDataset reports the encoding it chose in meta.encoding", async () => {
    const r = await importDataset(cp1252("Name;Größe\nÄpfel;3\n"), { format: "csv", encoding: "auto" });
    expect(r.meta).toMatchObject({ encoding: "windows-1252", delimiter: ";" });
    expect(r.columns.map((c) => c.title)).toEqual(["Name", "Größe"]);
    expect((await importDataset(enc("a,b\n1,2\n"), { format: "csv", encoding: "auto" })).meta.encoding).toBe("utf-8");
    // Without 'auto', meta.encoding is the label given, lowercased, as in 2.4.
    expect((await importDataset(cp1252("a\n1\n"), { format: "csv", encoding: "Latin1" })).meta.encoding).toBe("latin1");
  });
});

describe("readCsv maxInputBytes", () => {
  const limit = (value: number, max: number) =>
    expect.objectContaining({ name: "LimitError", code: "LIMIT_EXCEEDED", details: { limit: "maxInputBytes", value, max } });

  it("refuses input over the limit with the xlsx reader's error; at the limit it reads", async () => {
    const ten = enc("a,b\n1,2\n3\n");
    expect(ten.length).toBe(10);
    await expect(readCsv(ten, { maxInputBytes: 9 })).rejects.toEqual(limit(10, 9));
    expect((await readCsv(ten, { maxInputBytes: 10 })).rows).toHaveLength(3);
    // The BOM counts: it is part of the input.
    await expect(readCsv(bytes([0xef, 0xbb, 0xbf], "a"), { maxInputBytes: 3 })).rejects.toEqual(limit(4, 3));
  });

  it("checks a Blob's size before reading it", async () => {
    let read = false;
    const blob = {
      size: 50 * 1024 * 1024,
      type: "text/csv",
      arrayBuffer: () => {
        read = true;
        return Promise.resolve(new ArrayBuffer(0));
      },
    };
    await expect(readCsv(blob as unknown as Blob, { maxInputBytes: 20 * 1024 * 1024 })).rejects.toEqual(limit(50 * 1024 * 1024, 20 * 1024 * 1024));
    expect(read).toBe(false);
    // A real Blob too.
    await expect(readCsv(new Blob([enc("abc")]), { maxInputBytes: 2 })).rejects.toEqual(limit(3, 2));
  });

  it("a string is already text: it is not checked", async () => {
    expect((await readCsv("abcdef", { maxInputBytes: 1 })).rows).toEqual([["abcdef"]]);
  });

  it("default unlimited; validated as the xlsx reader validates limits.maxInputBytes (null, 0 and negatives are TypeErrors)", async () => {
    expect((await readCsv(new Uint8Array(1000).fill(0x61))).rows[0]![0]).toHaveLength(1000);
    expect((await readCsv(new Uint8Array(1000).fill(0x61), { maxInputBytes: undefined })).rows[0]![0]).toHaveLength(1000);
    for (const bad of [null, 0, -1, Number.NaN, "10"]) {
      await expect(readCsv(enc("a"), { maxInputBytes: bad as number })).rejects.toThrow(TypeError);
    }
    expect((await readCsv(enc("a"), { maxInputBytes: Number.POSITIVE_INFINITY })).rows).toEqual([["a"]]);
  });

  it("importDataset checks a Blob's size against limits.maxInputBytes before reading it", async () => {
    let read = false;
    const blob = {
      size: 100,
      type: "text/csv",
      name: "upload.csv",
      arrayBuffer: () => {
        read = true;
        return Promise.resolve(new ArrayBuffer(100));
      },
    };
    for (const format of ["csv", "xlsx", "auto"] as const) {
      await expect(importDataset(blob as unknown as Blob, { format, limits: { maxInputBytes: 50 } })).rejects.toEqual(limit(100, 50));
    }
    expect(read).toBe(false);
    await expect(importDataset("a\n1\n", { limits: { maxInputBytes: null as unknown as number } })).rejects.toThrow(TypeError);
  });

  it("importDataset applies limits.maxInputBytes to CSV bytes when given", async () => {
    await expect(importDataset(enc("a,b\n1,2\n"), { format: "csv", limits: { maxInputBytes: 4 } })).rejects.toEqual(limit(8, 4));
    expect((await importDataset(enc("a,b\n1,2\n"), { format: "csv", limits: { maxInputBytes: 8 } })).data).toHaveLength(1);
  });
});

describe("readCsv keepRows: false (a check that keeps no rows)", () => {
  it("returns no rows, and the same delimiter, newline, bom, encoding and warnings as a full read", async () => {
    const input = bytes([0xef, 0xbb, 0xbf], 'a;b;c\r\n1;2\r\n"x;y\r\n');
    const full = await readCsv(input);
    const check = await readCsv(input, { keepRows: false });
    expect(check.rows).toEqual([]);
    expect({ ...check, rows: full.rows }).toEqual(full);
    expect(check.warnings.map((w) => w.code)).toEqual(["CSV_FIELD_COUNT", "CSV_UNTERMINATED_QUOTE", "CSV_FIELD_COUNT"]);
  });

  it("limits and strict mode apply exactly as in a full read", async () => {
    await expect(readCsv("a,b\n1,2,3\n", { keepRows: false, maxColumns: 2 })).rejects.toMatchObject({ details: { limit: "maxColumns", ref: "C2" } });
    await expect(readCsv("a\nxxxx\n", { keepRows: false, maxCellTextLength: 3 })).rejects.toMatchObject({ details: { limit: "maxCellTextLength", ref: "A2" } });
    await expect(readCsv('a\n"b', { keepRows: false, mode: "strict" })).rejects.toMatchObject({ code: "CSV_MALFORMED", details: { ref: "A2" } });
    const t = await readCsv("a\nb\nc\n", { keepRows: false, maxRows: 2 });
    expect(t.warnings.map((w) => w.code)).toEqual(["CSV_ROWS_TRUNCATED"]);
    expect(parseCsv("a\nb", { keepRows: false }).rows).toEqual([]);
  });

  it("aborts between chunks, in the binary check and in the parse", { timeout: 60_000 }, async () => {
    const big = enc(`${"abcdefghi,".repeat(400_000)}\n`.repeat(2));
    let polls = 0;
    const reason = new Error("stop");
    const signal = {
      get aborted() {
        return ++polls > 3;
      },
      reason,
    };
    // Polls: at the start, after the bytes are read, then between chunks. The 4th is in the
    // binary scan (8 M characters, 1 Mi per chunk); without rejectBinary, the 3rd is in the parse.
    await expect(readCsv(big, { signal, rejectBinary: true, keepRows: false })).rejects.toBe(reason);
    expect(polls).toBe(4);
    polls = 0;
    const parsing = {
      get aborted() {
        return ++polls > 2;
      },
      reason,
    };
    await expect(readCsv(big, { signal: parsing, keepRows: false })).rejects.toBe(reason);
    expect(polls).toBe(3);
    const ac = new AbortController();
    const p = readCsv(big, { signal: ac.signal, rejectBinary: true, keepRows: false });
    setTimeout(() => ac.abort(), 0);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });

  it("is validated", () => {
    expect(() => parseCsv("a", { keepRows: 0 as unknown as boolean })).toThrow(TypeError);
    expect(parseCsv("a", { keepRows: null as unknown as boolean }).rows).toEqual([["a"]]);
  });
});
