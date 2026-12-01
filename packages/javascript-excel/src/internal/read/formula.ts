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

const CELL = /\$?([A-Za-z]{1,3})\$?(\d{1,7})/y;
const CELL_PARTS = /^(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})$/;
const COLS = /(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})/y;
const ROWS = /(\$?)(\d{1,7}):(\$?)(\d{1,7})/y;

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

function isWordChar(c: string | undefined): boolean {
  return c !== undefined && /[A-Za-z0-9_.\\]/.test(c);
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

/** Scans `formula` once, in time proportional to its length. */
export function compileFormula(formula: string): CompiledFormula {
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
    const ch = formula[i]!;
    // String literal "..." with "" escapes: copied.
    if (ch === '"') {
      let j = i + 1;
      for (; j < n; j++) {
        if (formula[j] === '"') {
          if (formula[j + 1] === '"') j++;
          else break;
        }
      }
      i = j + 1;
      continue;
    }
    // Quoted sheet name 'It''s': copied.
    if (ch === "'") {
      let j = i + 1;
      for (; j < n; j++) {
        if (formula[j] === "'") {
          if (formula[j + 1] === "'") j++;
          else break;
        }
      }
      i = j + 1;
      continue;
    }
    // Brackets: structured references and external workbook indexes; nesting allowed. Copied.
    if (ch === "[") {
      let depth = 0;
      let j = i;
      for (; j < n; j++) {
        if (formula[j] === "[") depth++;
        else if (formula[j] === "]" && --depth === 0) break;
      }
      i = j + 1;
      continue;
    }
    const prev = i > 0 ? formula[i - 1] : undefined;
    if ((ch === "$" || /[A-Za-z0-9]/.test(ch)) && !isWordChar(prev) && prev !== "$") {
      const ref = parseRef(formula, i);
      if (ref) {
        segs.push(formula.slice(segStart, i));
        refs.push(ref.ref);
        const r = ref.ref;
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
      while (j < n && isWordChar(formula[j])) j++;
      i = j;
      continue;
    }
    i++;
  }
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
export function canShift(c: CompiledFormula, dRow: number, dCol: number): boolean {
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

/** `formula` shifted by (dRow, dCol), or undefined when a reference would leave the sheet. */
export function shiftFormula(formula: string, dRow: number, dCol: number): string | undefined {
  if (dRow === 0 && dCol === 0) return formula;
  const c = compileFormula(formula);
  return canShift(c, dRow, dCol) ? (shiftCompiled(c, dRow, dCol) as string) : undefined;
}

/** A reference at `i`, or undefined if there is none. Does not depend on the offset. */
function parseRef(f: string, i: number): { ref: Ref; end: number } | undefined {
  const isEnd = (end: number): boolean => {
    const c = f[end];
    return c === undefined || !(isWordChar(c) || c === "(" || c === "!" || c === "$");
  };
  COLS.lastIndex = i;
  let m = COLS.exec(f);
  if (m && isEnd(COLS.lastIndex)) {
    const a = colNumber(m[2]!);
    const b = colNumber(m[4]!);
    if (a > MAX_COL || b > MAX_COL) return undefined;
    return { ref: { kind: COLS_REF, aAnchor: m[1]!, a, bAnchor: m[3]!, b }, end: COLS.lastIndex };
  }
  ROWS.lastIndex = i;
  m = ROWS.exec(f);
  if (m && isEnd(ROWS.lastIndex)) {
    return { ref: { kind: ROWS_REF, aAnchor: m[1]!, a: Number(m[2]), bAnchor: m[3]!, b: Number(m[4]) }, end: ROWS.lastIndex };
  }
  CELL.lastIndex = i;
  m = CELL.exec(f);
  if (m && isEnd(CELL.lastIndex)) {
    const parts = CELL_PARTS.exec(m[0])!;
    const col = colNumber(parts[2]!);
    if (col > MAX_COL) return undefined; // a name such as ABCD1, not a reference
    return { ref: { kind: CELL_REF, aAnchor: parts[1]!, a: col, bAnchor: parts[3]!, b: Number(parts[4]) }, end: CELL.lastIndex };
  }
  return undefined;
}

function shiftPart(anchor: string, value: number, delta: number, max: number): number | undefined {
  if (anchor === "$") return value;
  const v = value + delta;
  return v >= 1 && v <= max ? v : undefined;
}
