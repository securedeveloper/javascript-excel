// Workbooks with shared formulas for the bounded-work tests (JSE-62).
import { colLetters } from "../../src/internal/read/formula";
import { build } from "./build";

/**
 * A shared formula of `len` characters at A1 (`A1+A1+…`, every term a relative
 * reference) and `children` cells A2, A3, … that share it, each with a cached
 * value. A 1,048,576-character master with 1,000 children is a few KB on disk.
 */
export function bigSharedMaster(len: number, children: number): Promise<Uint8Array> {
  const f = masterText(len);
  let rows = `<row r="1"><c r="A1"><f t="shared" ref="A1:A${children + 1}" si="0">${f}</f><v>1</v></c></row>`;
  for (let r = 2; r <= children + 1; r++) rows += `<row r="${r}"><c r="A${r}"><f t="shared" si="0"/><v>${r}</v></c></row>`;
  return build({ sheets: [`<sheetData>${rows}</sheetData>`] });
}

/** `A1+A1+…+A1` cut to `len` characters, never ending in an operator. */
export function masterText(len: number): string {
  let f = "A1+".repeat(Math.ceil(len / 3)).slice(0, len);
  if (f.endsWith("+")) f = `${f.slice(0, -1)}1`;
  return f;
}

/**
 * The formula of `gridFile`: `len` characters of `IF(AA1000>0,AB1000*2,$C$1)+…`.
 * Its relative references keep their length when shifted by up to `rows - 1`
 * rows and 99 columns (AA1000 → DU1999), so every shifted copy has `len` characters.
 */
export function gridFormula(rows: number, len = 999): string {
  const base = `1${"0".repeat(String(rows).length)}`;
  const seg = `IF(AA${base}>0,AB${base}*2,$C$1)+`;
  let f = seg.repeat(Math.ceil(len / seg.length)).slice(0, len - 1);
  f = f.replace(/[^)]*$/, "");
  return f + "1".repeat(len - f.length);
}

/**
 * The measured slow file: a header row H1…Hn, then `rows` × `cols` cells that all
 * share one formula (the master at A2; by default `gridFormula(rows)`, 999 characters), each with a cached number.
 */
export function gridFile(rows: number, cols: number, f: string = gridFormula(rows)): Promise<Uint8Array> {
  const parts: string[] = [`<sheetData><row r="1">`];
  for (let c = 1; c <= cols; c++) parts.push(`<c r="${colLetters(c)}1" t="inlineStr"><is><t>H${c}</t></is></c>`);
  parts.push("</row>");
  for (let r = 2; r <= rows + 1; r++) {
    parts.push(`<row r="${r}">`);
    for (let c = 1; c <= cols; c++) {
      const ref = `${colLetters(c)}${r}`;
      parts.push(r === 2 && c === 1 ? `<c r="${ref}"><f t="shared" ref="A2:${colLetters(cols)}${rows + 1}" si="0">${f}</f><v>${r + c}</v></c>` : `<c r="${ref}"><f t="shared" si="0"/><v>${r + c}</v></c>`);
    }
    parts.push("</row>");
  }
  parts.push("</sheetData>");
  return build({ sheets: [parts.join("")] });
}
