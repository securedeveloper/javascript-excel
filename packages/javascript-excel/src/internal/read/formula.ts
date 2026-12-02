/**
 * A1 reference shifter for shared formulas (docs/api.md §12 Q6). Internal.
 *
 * Shifts relative cell references, `$` anchors stay; handles ranges, whole
 * column (`A:C`) and whole row (`1:3`) ranges and sheet-qualified references.
 * String literals, quoted sheet names and bracketed parts (structured
 * references, external workbook indexes) are copied unchanged. Returns
 * undefined when a shifted reference would leave the sheet, so the caller
 * keeps the cached value only.
 *
 * A master formula is scanned once (`compileFormula`) into the text between its
 * references and the references themselves; each cell that shares it then costs
 * its number of references plus the length of its own text (`shiftCompiled`),
 * and whether its references stay on the sheet is known in constant time
 * (`canShift`). Before JSE-62 every cell rescanned the master character by
 * character and built its text with `+=`, so N cells sharing a long formula
 * cost N times the master's length in time and much more in memory.
 */

const MAX_ROW = 1_048_576;
const MAX_COL = 16_384;


export function colNumber(letters: string): number {
  let n = 0;
  for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.toUpperCase().charCodeAt(i) - 64);
  return n;
}

export function colLetters(n: number): string {
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** A letter or digit, by character code (JSE-62: a regex test per character made long masters slow). */
function isAlnumCode(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

/** Part of a word: a letter, digit, `_`, `.` or `\\`. */
function isWordCode(c: number): boolean {
  return isAlnumCode(c) || c === 95 || c === 46 || c === 92;
}

/**
 * Excel's own limit on the length of a formula. A shared formula's master that
 * is longer is not expanded into the cells that share it (JSE-62): no
 * spreadsheet application writes one, and expanding it multiplied a few KB of
 * file into gigabytes.
 */
export const MAX_SHARED_FORMULA_LENGTH = 8192;

/** Work done by the shifter, for the bounded-work tests (JSE-62). */
export const shiftWork = { compiles: 0, compiledChars: 0, shifts: 0, shiftedChars: 0 };

const COLS_REF = 0;
const ROWS_REF = 1;
const CELL_REF = 2;

/**
 * One reference: a column range (`$A:C`), a row range (`1:$3`) or a cell
 * (`$A1`). For a cell, `a` is the column and `b` the row; the anchors are
 * `"$"` or `""`.
 */
interface Ref {
  kind: typeof COLS_REF | typeof ROWS_REF | typeof CELL_REF;
  aAnchor: string;
  a: number;
  bAnchor: string;
  b: number;
}

/**
 * A formula scanned once. Its text is `segs[0]`, the reference `uniq[slots[0]]`
 * shifted, `segs[1]`, … and `segs[slots.length]`. A reference with only `$`
 * parts is the same in every cell, so it is part of the segments; equal
 * references share one entry of `uniq`, so each is formatted once per cell.
 */
export interface CompiledFormula {
  readonly source: string;
  readonly segs: string[];
  readonly slots: number[];
  readonly uniq: Ref[];
  /** Total length of `segs`. */
  readonly literalLength: number;
  /** Smallest and largest relative row and column numbers (Infinity / -Infinity when there are none). */
  readonly rowMin: number;
  readonly rowMax: number;
  readonly colMin: number;
  readonly colMax: number;
}

/**
 * Scans `formula` once, in time proportional to its length. With `boundsOnly`
 * only the relative bounds are kept (for `canShift`; no text can be built from
 * the result): what importDataset needs.
 */
export function compileFormula(formula: string, boundsOnly: boolean = false): CompiledFormula {
  shiftWork.compiles++;
  shiftWork.compiledChars += formula.length;
  const segs: string[] = [];
  const refs: Ref[] = [];
  let rowMin = Infinity;
  let rowMax = -Infinity;
  let colMin = Infinity;
  let colMax = -Infinity;
  const relRow = (anchor: string, v: number): void => {
    if (anchor === "$") return;
    if (v < rowMin) rowMin = v;
    if (v > rowMax) rowMax = v;
  };
  const relCol = (anchor: string, v: number): void => {
    if (anchor === "$") return;
    if (v < colMin) colMin = v;
    if (v > colMax) colMax = v;
  };
  let segStart = 0;
  let i = 0;
  const n = formula.length;
  while (i < n) {
    const code = formula.charCodeAt(i);
    // String literal "..." with "" escapes, or quoted sheet name 'It''s': copied.
    if (code === 34 || code === 39) {
      let j = i + 1;
      for (; j < n; j++) {
        if (formula.charCodeAt(j) === code) {
          if (formula.charCodeAt(j + 1) === code) j++;
          else break;
        }
      }
      i = j + 1;
      continue;
    }
    // Brackets: structured references and external workbook indexes; nesting allowed. Copied.
    if (code === 91) {
      let depth = 0;
      let j = i;
      for (; j < n; j++) {
        const c = formula.charCodeAt(j);
        if (c === 91) depth++;
        else if (c === 93 && --depth === 0) break;
      }
      i = j + 1;
      continue;
    }
    const prev = i > 0 ? formula.charCodeAt(i - 1) : -1;
    if ((code === 36 || isAlnumCode(code)) && !isWordCode(prev) && prev !== 36) {
      const ref = parseRef(formula, i);
      if (ref) {
        const r = ref.ref;
        if (!boundsOnly) {
          segs.push(formula.slice(segStart, i));
          refs.push(r);
        }
        if (r.kind === COLS_REF) {
          relCol(r.aAnchor, r.a);
          relCol(r.bAnchor, r.b);
        } else if (r.kind === ROWS_REF) {
          relRow(r.aAnchor, r.a);
          relRow(r.bAnchor, r.b);
        } else {
          relCol(r.aAnchor, r.a);
          relRow(r.bAnchor, r.b);
        }
        i = segStart = ref.end;
        continue;
      }
      // Not a reference: the whole word is copied.
      let j = i + 1;
      while (j < n && isWordCode(formula.charCodeAt(j))) j++;
      i = j;
      continue;
    }
    i++;
  }
  if (boundsOnly) return { source: formula, segs: [], slots: [], uniq: [], literalLength: 0, rowMin, rowMax, colMin, colMax };
  segs.push(formula.slice(segStart));
  // Fold the references without a relative part into the text around them, and share equal ones.
  const outSegs: string[] = [segs[0]!];
  const slots: number[] = [];
  const uniq: Ref[] = [];
  const index = new Map<string, number>();
  for (let k = 0; k < refs.length; k++) {
    const r = refs[k]!;
    const next = segs[k + 1]!;
    if (r.aAnchor === "$" && r.bAnchor === "$") {
      outSegs[outSegs.length - 1] += refText(r, 0, 0) + next;
      continue;
    }
    const key = `${r.kind}${r.aAnchor}${r.a},${r.bAnchor}${r.b}`;
    let u = index.get(key);
    if (u === undefined) {
      u = uniq.length;
      uniq.push(r);
      index.set(key, u);
    }
    slots.push(u);
    outSegs.push(next);
  }
  let literalLength = 0;
  for (const t of outSegs) literalLength += t.length;
  return { source: formula, segs: outSegs, slots, uniq, literalLength, rowMin, rowMax, colMin, colMax };
}

/** Column letters, cached: shifted references format the same columns over and over. */
const LETTERS: string[] = [];
function letters(n: number): string {
  return (LETTERS[n] ??= colLetters(n));
}

/** The text of `r` shifted by (dRow, dCol); every relative part must stay on the sheet (canShift). */
function refText(r: Ref, dRow: number, dCol: number): string {
  if (r.kind === COLS_REF) return `${r.aAnchor}${letters(shiftPart(r.aAnchor, r.a, dCol, MAX_COL)!)}:${r.bAnchor}${letters(shiftPart(r.bAnchor, r.b, dCol, MAX_COL)!)}`;
  if (r.kind === ROWS_REF) return `${r.aAnchor}${shiftPart(r.aAnchor, r.a, dRow, MAX_ROW)!}:${r.bAnchor}${shiftPart(r.bAnchor, r.b, dRow, MAX_ROW)!}`;
  return `${r.aAnchor}${letters(shiftPart(r.aAnchor, r.a, dCol, MAX_COL)!)}${r.bAnchor}${shiftPart(r.bAnchor, r.b, dRow, MAX_ROW)!}`;
}

/** Whether every relative reference of `c` stays on the sheet when shifted by (dRow, dCol). Constant time. */
export function canShift(c: Pick<CompiledFormula, "rowMin" | "rowMax" | "colMin" | "colMax">, dRow: number, dCol: number): boolean {
  if (dRow === 0 && dCol === 0) return true;
  if (c.rowMin !== Infinity && (c.rowMin + dRow < 1 || c.rowMax + dRow > MAX_ROW)) return false;
  if (c.colMin !== Infinity && (c.colMin + dCol < 1 || c.colMax + dCol > MAX_COL)) return false;
  return true;
}

/**
 * The text of `c` shifted by (dRow, dCol), built once as a flat string; or,
 * when that text would be longer than `maxLength`, its length (nothing is
 * built). The caller checks `canShift` first.
 */
export function shiftCompiled(c: CompiledFormula, dRow: number, dCol: number, maxLength: number = Infinity): string | number {
  if (dRow === 0 && dCol === 0) return c.source.length > maxLength ? c.source.length : c.source;
  const { segs, slots, uniq } = c;
  const texts: string[] = [];
  for (let u = 0; u < uniq.length; u++) texts.push(refText(uniq[u]!, dRow, dCol));
  let length = c.literalLength;
  for (let k = 0; k < slots.length; k++) length += texts[slots[k]!]!.length;
  if (length > maxLength) return length;
  // One flat string, built once (2.3.0 appended character by character, a rope of millions of pieces).
  const parts: string[] = [segs[0]!];
  for (let k = 0; k < slots.length; k++) parts.push(texts[slots[k]!]!, segs[k + 1]!);
  const out = parts.join("");
  shiftWork.shifts++;
  shiftWork.shiftedChars += out.length;
  return out;
}

/**
 * The shortest and longest text `c` can have when shifted by any offset that
 * `canShift` allows: a relative column takes 1 to 3 letters, a relative row 1
 * to 7 digits. So a copy's length is known to fit maxCellTextLength (or not)
 * without the formula's text whenever the limit is outside this range (JSE-71).
 */
export function shiftedLengthRange(c: CompiledFormula): [number, number] {
  let min = c.literalLength;
  let max = c.literalLength;
  const col = (anchor: string, v: number): void => {
    if (anchor === "$") {
      const n = letters(v).length + 1;
      min += n;
      max += n;
    } else {
      min += 1;
      max += 3;
    }
  };
  const row = (anchor: string, v: number): void => {
    if (anchor === "$") {
      const n = String(v).length + 1;
      min += n;
      max += n;
    } else {
      min += 1;
      max += 7;
    }
  };
  for (const u of c.slots) {
    const r = c.uniq[u]!;
    if (r.kind === COLS_REF) {
      col(r.aAnchor, r.a);
      col(r.bAnchor, r.b);
      min += 1;
      max += 1;
    } else if (r.kind === ROWS_REF) {
      row(r.aAnchor, r.a);
      row(r.bAnchor, r.b);
      min += 1;
      max += 1;
    } else {
      col(r.aAnchor, r.a);
      row(r.bAnchor, r.b);
    }
  }
  return [min, max];
}

/**
 * What the exact length of every shifted copy of `c` depends on, without its
 * text (JSE-71): the characters that never change (`fixed`: the literal text,
 * `$` anchors, `:` and anchored parts) and, for each distinct relative part,
 * whether it is a row, its value and how many times the copy holds it, as
 * triples in `parts`. `shiftedLength` gives the same length as
 * `shiftCompiled`, for any offset `canShift` allows.
 */
export function lengthParts(c: CompiledFormula): { fixed: number; parts: Int32Array } {
  let fixed = c.literalLength;
  const counts = new Map<number, number>(); // (value << 1 | isRow) -> count
  const part = (anchor: string, v: number, isRow: boolean): void => {
    if (anchor === "$") fixed += 1 + (isRow ? String(v).length : letters(v).length);
    else {
      const key = v * 2 + (isRow ? 1 : 0);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  };
  for (const u of c.slots) {
    const r = c.uniq[u]!;
    if (r.kind === COLS_REF) {
      part(r.aAnchor, r.a, false);
      part(r.bAnchor, r.b, false);
      fixed += 1;
    } else if (r.kind === ROWS_REF) {
      part(r.aAnchor, r.a, true);
      part(r.bAnchor, r.b, true);
      fixed += 1;
    } else {
      part(r.aAnchor, r.a, false);
      part(r.bAnchor, r.b, true);
    }
  }
  const parts = new Int32Array(counts.size * 3);
  let i = 0;
  for (const [key, n] of counts) {
    parts[i++] = key & 1;
    parts[i++] = Math.floor(key / 2);
    parts[i++] = n;
  }
  return { fixed, parts };
}

/** The length of a copy shifted by (dRow, dCol), from `lengthParts`; the offset must pass `canShift`. */
export function shiftedLength(fixed: number, parts: Int32Array, dRow: number, dCol: number): number {
  let n = fixed;
  for (let i = 0; i < parts.length; i += 3) {
    const v = parts[i + 1]! + (parts[i] ? dRow : dCol);
    n += parts[i + 2]! * (parts[i] ? digitCount(v) : v <= 26 ? 1 : v <= 702 ? 2 : 3);
  }
  return n;
}

function digitCount(v: number): number {
  let d = 1;
  while (v >= 10) {
    v = Math.floor(v / 10);
    d++;
  }
  return d;
}

/** What a lean shared-formula master keeps (JSE-71): see formulaShape. */
export interface FormulaShape {
  rowMin: number;
  rowMax: number;
  colMin: number;
  colMax: number;
  /** The shortest and longest text a shifted copy can have (shiftedLengthRange). */
  min: number;
  max: number;
  /** The copy's characters that never change; with `parts` (lengthParts), its exact length per offset. */
  fixed: number;
  /** Relative parts as keys (value * 2 + isRow), with collectParts; else empty. */
  keys: number[];
}

/**
 * One pass over a master's text (JSE-71), allocating nothing per reference:
 * the relative bounds, the range of a copy's length and the characters that
 * never change, as compileFormula, shiftedLengthRange and lengthParts give
 * them; with `collectParts`, the relative parts too. It walks the text as
 * compileFormula does and recognises references as parseRef does (the tests
 * compare the two on seeded formulas), so a copy's text is the original's
 * with each reference re-printed as refText prints it.
 */
export function formulaShape(formula: string, collectParts: boolean): FormulaShape {
  let rowMin = Infinity;
  let rowMax = -Infinity;
  let colMin = Infinity;
  let colMax = -Infinity;
  let fixed = formula.length;
  let relCols = 0;
  let relRows = 0;
  const keys: number[] = [];
  const col = (anchored: boolean, v: number): void => {
    if (anchored) fixed += 1 + (v <= 26 ? 1 : v <= 702 ? 2 : 3);
    else {
      relCols++;
      if (v < colMin) colMin = v;
      if (v > colMax) colMax = v;
      if (collectParts) keys.push(v * 2);
    }
  };
  const row = (anchored: boolean, v: number): void => {
    if (anchored) fixed += 1 + digitCount(v);
    else {
      relRows++;
      if (v < rowMin) rowMin = v;
      if (v > rowMax) rowMax = v;
      if (collectParts) keys.push(v * 2 + 1);
    }
  };
  const n = formula.length;
  let i = 0;
  while (i < n) {
    const code = formula.charCodeAt(i);
    if (code === 34 || code === 39) {
      let j = i + 1;
      for (; j < n; j++) {
        if (formula.charCodeAt(j) === code) {
          if (formula.charCodeAt(j + 1) === code) j++;
          else break;
        }
      }
      i = j + 1;
      continue;
    }
    if (code === 91) {
      let depth = 0;
      let j = i;
      for (; j < n; j++) {
        const c = formula.charCodeAt(j);
        if (c === 91) depth++;
        else if (c === 93 && --depth === 0) break;
      }
      i = j + 1;
      continue;
    }
    const prev = i > 0 ? formula.charCodeAt(i - 1) : -1;
    if ((code === 36 || isAlnumCode(code)) && !isWordCode(prev) && prev !== 36) {
      const end = refAt(formula, i);
      if (end >= 0) {
        fixed -= end - i;
        const r = REF;
        if (r.kind === COLS_REF) {
          col(r.aAnchored, r.a);
          col(r.bAnchored, r.b);
          fixed += 1;
        } else if (r.kind === ROWS_REF) {
          row(r.aAnchored, r.a);
          row(r.bAnchored, r.b);
          fixed += 1;
        } else {
          col(r.aAnchored, r.a);
          row(r.bAnchored, r.b);
        }
        i = end;
        continue;
      }
      let j = i + 1;
      while (j < n && isWordCode(formula.charCodeAt(j))) j++;
      i = j;
      continue;
    }
    i++;
  }
  return { rowMin, rowMax, colMin, colMax, min: fixed + relCols + relRows, max: fixed + 3 * relCols + 7 * relRows, fixed, keys };
}

/** refAt's result, reused (formulaShape reads it before the next call). */
const REF = { kind: CELL_REF as number, aAnchored: false, a: 0, bAnchored: false, b: 0 };

/** parseRef without allocating: the reference at `i` into REF and the index after it, or -1. */
function refAt(f: string, i: number): number {
  const n = f.length;
  const aAnchored = f.charCodeAt(i) === 36;
  const p = i + (aAnchored ? 1 : 0);
  let la = 0;
  while (la < 3 && p + la < n && isLetterCode(f.charCodeAt(p + la))) la++;
  let da = 0;
  if (la === 0) while (da < 7 && p + da < n && isDigitCode(f.charCodeAt(p + da))) da++;
  const first = la || da;
  if (first > 0 && f.charCodeAt(p + first) === 58) {
    const q = p + first + 1;
    const bAnchored = q < n && f.charCodeAt(q) === 36;
    const r = q + (bAnchored ? 1 : 0);
    let second = 0;
    if (la) while (second < 3 && r + second < n && isLetterCode(f.charCodeAt(r + second))) second++;
    else while (second < 7 && r + second < n && isDigitCode(f.charCodeAt(r + second))) second++;
    if (second > 0 && isEnd(f, r + second)) {
      if (la) {
        const a = colAt(f, p, la);
        const b = colAt(f, r, second);
        if (a > MAX_COL || b > MAX_COL) return -1;
        return setRef(COLS_REF, aAnchored, a, bAnchored, b, r + second);
      }
      return setRef(ROWS_REF, aAnchored, digitsAt(f, p, da), bAnchored, digitsAt(f, r, second), r + second);
    }
  }
  if (la > 0) {
    const q = p + la;
    const bAnchored = f.charCodeAt(q) === 36;
    const r = q + (bAnchored ? 1 : 0);
    let digits = 0;
    while (digits < 7 && r + digits < n && isDigitCode(f.charCodeAt(r + digits))) digits++;
    if (digits > 0 && isEnd(f, r + digits)) {
      const c = colAt(f, p, la);
      if (c > MAX_COL) return -1;
      return setRef(CELL_REF, aAnchored, c, bAnchored, digitsAt(f, r, digits), r + digits);
    }
  }
  return -1;
}

function setRef(kind: number, aAnchored: boolean, a: number, bAnchored: boolean, b: number, end: number): number {
  REF.kind = kind;
  REF.aAnchored = aAnchored;
  REF.a = a;
  REF.bAnchored = bAnchored;
  REF.b = b;
  return end;
}

/** formulaShape's keys as lengthParts' triples (isRow, value, count). */
export function partsOf(list: number[]): Int32Array {
  const keys = Int32Array.from(list).sort();
  let distinct = 0;
  for (let i = 0; i < keys.length; i++) if (i === 0 || keys[i] !== keys[i - 1]) distinct++;
  const out = new Int32Array(distinct * 3);
  let o = -3;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (i === 0 || k !== keys[i - 1]) {
      o += 3;
      out[o] = k & 1;
      out[o + 1] = Math.floor(k / 2);
    }
    out[o + 2]!++;
  }
  return out;
}

/** `formula` shifted by (dRow, dCol), or undefined when a reference would leave the sheet. */
export function shiftFormula(formula: string, dRow: number, dCol: number): string | undefined {
  if (dRow === 0 && dCol === 0) return formula;
  const c = compileFormula(formula);
  return canShift(c, dRow, dCol) ? (shiftCompiled(c, dRow, dCol) as string) : undefined;
}

/** Whether a reference may end before `end`: no word character, `(`, `!` or `$` follows. */
/** colNumber(f.slice(at, at + n)) without the slice; `n` ASCII letters. */
function colAt(f: string, at: number, n: number): number {
  let v = 0;
  for (let k = 0; k < n; k++) v = v * 26 + ((f.charCodeAt(at + k) & ~32) - 64);
  return v;
}

/** Number(f.slice(at, at + n)) without the slice; `n` (at most 7) ASCII digits. */
function digitsAt(f: string, at: number, n: number): number {
  let v = 0;
  for (let k = 0; k < n; k++) v = v * 10 + (f.charCodeAt(at + k) - 48);
  return v;
}

function isEnd(f: string, end: number): boolean {
  if (end >= f.length) return true;
  const c = f.charCodeAt(end);
  return !(isWordCode(c) || c === 40 || c === 33 || c === 36);
}

/** A reference at `i`, or undefined if there is none. Does not depend on the offset. */
function parseRef(f: string, i: number): { ref: Ref; end: number } | undefined {
  // Hand-written scanners for the three sticky patterns below, tried in this order (JSE-62; a regex
  // per word made long masters slow). Each matches exactly what its regex matches:
  //   column range /(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})/y
  //   row range    /(\$?)(\d{1,7}):(\$?)(\d{1,7})/y
  //   cell         /\$?([A-Za-z]{1,3})\$?(\d{1,7})/y
  // Backtracking never helps them: a shorter run of letters or digits is followed by another
  // letter or digit, which no pattern accepts there, so the longest run (capped) decides.
  const n = f.length;
  const aAnchor = f.charCodeAt(i) === 36 ? "$" : "";
  const p = i + aAnchor.length;
  const la = run(f, p, isLetterCode, 3);
  const da = la === 0 ? run(f, p, isDigitCode, 7) : 0;
  const first = la || da;
  if (first > 0 && f.charCodeAt(p + first) === 58) {
    const q = p + first + 1;
    const bAnchor = q < n && f.charCodeAt(q) === 36 ? "$" : "";
    const r = q + bAnchor.length;
    const second = run(f, r, la ? isLetterCode : isDigitCode, la ? 3 : 7);
    if (second > 0 && isEnd(f, r + second)) {
      if (la) {
        const a = colNumber(f.slice(p, p + la));
        const b = colNumber(f.slice(r, r + second));
        if (a > MAX_COL || b > MAX_COL) return undefined;
        return { ref: { kind: COLS_REF, aAnchor, a, bAnchor, b }, end: r + second };
      }
      return { ref: { kind: ROWS_REF, aAnchor, a: Number(f.slice(p, p + da)), bAnchor, b: Number(f.slice(r, r + second)) }, end: r + second };
    }
  }
  if (la > 0) {
    const q = p + la;
    const bAnchor = f.charCodeAt(q) === 36 ? "$" : "";
    const r = q + bAnchor.length;
    const digits = run(f, r, isDigitCode, 7);
    if (digits > 0 && isEnd(f, r + digits)) {
      const col = colNumber(f.slice(p, p + la));
      if (col > MAX_COL) return undefined; // a name such as ABCD1, not a reference
      return { ref: { kind: CELL_REF, aAnchor, a: col, bAnchor, b: Number(f.slice(r, r + digits)) }, end: r + digits };
    }
  }
  return undefined;
}

function isLetterCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isDigitCode(c: number): boolean {
  return c >= 48 && c <= 57;
}

/** Length of the run of `test` characters at `i`, at most `max` (a longer run then fails on the character after: no pattern accepts it there). */
function run(f: string, i: number, test: (c: number) => boolean, max: number): number {
  let k = 0;
  while (k < max && i + k < f.length && test(f.charCodeAt(i + k))) k++;
  return k;
}

function shiftPart(anchor: string, value: number, delta: number, max: number): number | undefined {
  if (anchor === "$") return value;
  const v = value + delta;
  return v >= 1 && v <= max ? v : undefined;
}
