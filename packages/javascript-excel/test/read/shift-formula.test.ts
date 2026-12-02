// JSE-62: the compiled shifter gives exactly what the 2.3.0 shifter gave, for
// every formula and offset, while each copy costs its own length once.
import { describe, expect, it } from "vitest";
import { canShift, colLetters, colNumber, compileFormula, formulaShape, partsOf, shiftCompiled, shiftedLength, shiftFormula, shiftWork, type CompiledFormula } from "../../src/internal/read/formula";

const MAX_ROW = 1_048_576;
const MAX_COL = 16_384;
const CELL = /\$?([A-Za-z]{1,3})\$?(\d{1,7})/y;
const CELL_PARTS = /^(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})$/;
const COLS = /(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})/y;
const ROWS = /(\$?)(\d{1,7}):(\$?)(\d{1,7})/y;
function isWordChar(c: string | undefined): boolean {
  return c !== undefined && /[A-Za-z0-9_.\\]/.test(c);
}

// The 2.3.0 shifter, verbatim apart from two function names: the reference.
function referenceShift(formula: string, dRow: number, dCol: number): string | undefined {
  if (dRow === 0 && dCol === 0) return formula;
  let out = "";
  let i = 0;
  const n = formula.length;
  while (i < n) {
    const ch = formula[i]!;
    // String literal "..." with "" escapes.
    if (ch === '"') {
      let j = i + 1;
      for (; j < n; j++) {
        if (formula[j] === '"') {
          if (formula[j + 1] === '"') j++;
          else break;
        }
      }
      out += formula.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    // Quoted sheet name 'It''s'.
    if (ch === "'") {
      let j = i + 1;
      for (; j < n; j++) {
        if (formula[j] === "'") {
          if (formula[j + 1] === "'") j++;
          else break;
        }
      }
      out += formula.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    // Brackets: structured references and external workbook indexes; nesting allowed.
    if (ch === "[") {
      let depth = 0;
      let j = i;
      for (; j < n; j++) {
        if (formula[j] === "[") depth++;
        else if (formula[j] === "]" && --depth === 0) break;
      }
      out += formula.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    const prev = i > 0 ? formula[i - 1] : undefined;
    if ((ch === "$" || /[A-Za-z0-9]/.test(ch)) && !isWordChar(prev) && prev !== "$") {
      const shifted = refAt(formula, i, dRow, dCol);
      if (shifted === null) return undefined; // a reference would leave the sheet
      if (shifted !== undefined) {
        out += shifted.text;
        i = shifted.end;
        continue;
      }
      // Not a reference: copy the whole word.
      let j = i + 1;
      while (j < n && isWordChar(formula[j])) j++;
      out += formula.slice(i, j);
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** A reference at `i`: { text, end }, undefined if there is none, null if shifting fails. */
function refAt(f: string, i: number, dRow: number, dCol: number): { text: string; end: number } | undefined | null {
  const after = (end: number): string | undefined => f[end];
  const isEnd = (end: number): boolean => {
    const c = after(end);
    return c === undefined || !(isWordChar(c) || c === "(" || c === "!" || c === "$");
  };
  COLS.lastIndex = i;
  let m = COLS.exec(f);
  if (m && isEnd(COLS.lastIndex)) {
    const a = shiftPart(m[1]!, colNumber(m[2]!), dCol, MAX_COL);
    const b = shiftPart(m[3]!, colNumber(m[4]!), dCol, MAX_COL);
    if (colNumber(m[2]!) > MAX_COL || colNumber(m[4]!) > MAX_COL) return undefined;
    if (a === undefined || b === undefined) return null;
    return { text: `${m[1]}${colLetters(a)}:${m[3]}${colLetters(b)}`, end: COLS.lastIndex };
  }
  ROWS.lastIndex = i;
  m = ROWS.exec(f);
  if (m && isEnd(ROWS.lastIndex)) {
    const a = shiftPart(m[1]!, Number(m[2]), dRow, MAX_ROW);
    const b = shiftPart(m[3]!, Number(m[4]), dRow, MAX_ROW);
    if (a === undefined || b === undefined) return null;
    return { text: `${m[1]}${a}:${m[3]}${b}`, end: ROWS.lastIndex };
  }
  CELL.lastIndex = i;
  m = CELL.exec(f);
  if (m && isEnd(CELL.lastIndex)) {
    const parts = CELL_PARTS.exec(m[0])!;
    const col = colNumber(parts[2]!);
    if (col > MAX_COL) return undefined; // a name such as ABCD1, not a reference
    const c = shiftPart(parts[1]!, col, dCol, MAX_COL);
    const r = shiftPart(parts[3]!, Number(parts[4]), dRow, MAX_ROW);
    if (c === undefined || r === undefined) return null;
    return { text: `${parts[1]}${colLetters(c)}${parts[3]}${r}`, end: CELL.lastIndex };
  }
  return undefined;
}

function shiftPart(anchor: string, value: number, delta: number, max: number): number | undefined {
  if (anchor === "$") return value;
  const v = value + delta;
  return v >= 1 && v <= max ? v : undefined;
}

let seed = 62;
const rnd = (): number => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x80000000;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
const int = (a: number, b: number): number => a + Math.floor(rnd() * (b - a + 1));
const anchor = (): string => (rnd() < 0.3 ? "$" : "");
const col = (): string => pick([() => colLetters(int(1, 30)), () => colLetters(int(16_370, 16_384)), () => colLetters(int(1, 800)), () => pick(["a", "xfd", "Z", "ZZ", "ABCD"])])();
const row = (): string => String(pick([() => int(1, 40), () => int(1_048_560, 1_048_576), () => pick([0, 9, 99, 9_999_999]), () => int(1, 100_000)])());
function token(): string {
  return pick([
    () => `${anchor()}${col()}${anchor()}${row()}`,
    () => `${anchor()}${col()}${anchor()}${row()}:${anchor()}${col()}${anchor()}${row()}`,
    () => `${anchor()}${col()}:${anchor()}${col()}`,
    () => `${anchor()}${row()}:${anchor()}${row()}`,
    () => `Sheet2!${anchor()}${col()}${row()}`,
    () => `'It''s'!${col()}${row()}`,
    () => `[1]Sheet1!${col()}${row()}`,
    () => `"${pick(["A1", 'x""B2""', ""])}"`,
    () => pick(["TaxRate", "LOG10(", "_xlfn.XLOOKUP(", "Table1[@Col]", "Table1[[#This Row],[A1]]", "1.5E+3", "A1B2", "R1C1", "SUM(", ")", ",", "#REF!", "$", "'", '"', "["]),
  ])();
}

describe("the compiled shifter equals the 2.3.0 shifter", () => {
  it("for 20,000 seeded random formulas and offsets", () => {
    let resolved = 0;
    for (let n = 0; n < 20_000; n++) {
      let f = "";
      for (let i = int(1, 10); i > 0; i--) f += token() + pick(["+", "-", "*", "&", ",", " ", ":", "(", ")", ""]);
      const dRow = pick([0, 1, -1, int(-20, 20), int(-1_048_576, 1_048_576), 999]);
      const dCol = pick([0, 1, -1, int(-30, 30), int(-16_384, 16_384)]);
      const expected = referenceShift(f, dRow, dCol);
      expect(shiftFormula(f, dRow, dCol), `${f} by (${dRow}, ${dCol})`).toBe(expected);
      const c = compileFormula(f);
      expect(canShift(c, dRow, dCol)).toBe(expected !== undefined);
      if (expected !== undefined) {
        resolved++;
        expect(shiftCompiled(c, dRow, dCol)).toBe(expected);
        expect(shiftCompiled(c, dRow, dCol, expected.length)).toBe(expected);
        if (expected.length > 0) expect(shiftCompiled(c, dRow, dCol, expected.length - 1)).toBe(expected.length);
      }
    }
    expect(resolved).toBeGreaterThan(5_000);
  });

  it("for hand-picked edge tokens", () => {
    const tokens = ["$1:$2", "1:2", "A1:B", "A:B1", "ABCD:E", "A:BCDE", "AB:CD", "$A:$B", "A12345678", "A1234567", "$$A1", "A$$1", "$A", "A$", "1:", ":1", "A:", "XFE1", "XFD:XFE", "A1(", "A1!", "A1$", "A1.", "A1_", "a:b", "0:0", "9999999:1", "12345678:1", "1:12345678", "$", ":", "A1:B2:C3", "A:B:C", "1:2:3", "R1C1", "Q1:Q", "AAA1", "AAAA1"];
    for (const t of tokens) {
      for (const pre of ["", "+", "x", "$", "1"]) {
        for (const [dr, dc] of [[1, 1], [-1, 0], [0, -1], [5, 3]] as const) {
          const f = `${pre}${t}+${t}`;
          expect(shiftFormula(f, dr, dc), `${f} by (${dr}, ${dc})`).toBe(referenceShift(f, dr, dc));
        }
      }
    }
  });

  it.each([
    ["a1+$a$01+A$01", 1, 1, "B2+$A$1+B$1"],
    ["$A$1+A1+A1+$B$2:$C$3", 2, 0, "$A$1+A3+A3+$B$2:$C$3"],
    ["$A$01", 0, 0, "$A$01"],
  ])("%s by (%i, %i) = %s (normalised as before)", (f, dr, dc, expected) => {
    expect(referenceShift(f, dr, dc)).toBe(expected);
    expect(shiftFormula(f, dr, dc)).toBe(expected);
  });

  it("each copy costs its own length once; equal references are formatted once", () => {
    const f = `${"SUM(A1:B2)+$C$3*A1+".repeat(50)}1`;
    const c = compileFormula(f);
    expect(c.uniq).toHaveLength(2); // A1:B2 and A1; $C$3 is part of the text
    shiftWork.shifts = 0;
    shiftWork.shiftedChars = 0;
    const out = shiftCompiled(c, 9, 0) as string;
    expect(out).toBe(referenceShift(f, 9, 0));
    expect(shiftWork).toMatchObject({ shifts: 1, shiftedChars: out.length });
  });

  it("the length is known before anything is built", () => {
    const c = compileFormula("A1+B1");
    shiftWork.shiftedChars = 0;
    expect(shiftCompiled(c, 9_999, 0, 12)).toBe(13);
    expect(shiftWork.shiftedChars).toBe(0);
    expect(colNumber("XFD")).toBe(MAX_COL);
    expect(MAX_ROW).toBe(1_048_576);
  });
});

describe("lengthParts, formulaShape / shiftedLength (JSE-71): a copy's exact length without its text", () => {
  it("equals the length of the copy shiftCompiled builds, and lies in shiftedLengthRange, for 20,000 seeded formulas and offsets", () => {
    let seed = 71;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const col = () => colLetters(1 + rnd(rnd(2) ? 30 : 16_384));
    const row = () => String(1 + rnd(rnd(2) ? 12 : 1_048_576));
    const anchor = () => (rnd(3) === 0 ? "$" : "");
    const ref = () => {
      switch (rnd(4)) {
        case 0:
          return `${anchor()}${col()}:${anchor()}${col()}`;
        case 1:
          return `${anchor()}${row()}:${anchor()}${row()}`;
        default:
          return `${anchor()}${col()}${anchor()}${row()}`;
      }
    };
    let checked = 0;
    for (let k = 0; k < 20_000; k++) {
      const noise = ["SUM(", ")", "'It''s'!", "[1]Sheet1!", "Table1[[#This Row],[Col]]", "a1", "$b$2", "ABCD12", "1E5", "$", "_x", "A1B2", "R1C1", "XFE1", "A0", "A01", "Sheet1!", "\"q\"\"q\"", ".5", "IF(", ":", "!", "aa:zz", "1:$3", "$A$1:$B$2", "XFD1048576"];
      const formula = Array.from({ length: 1 + rnd(8) }, () => (rnd(3) ? ref() : rnd(2) ? `"t${rnd(9)}"` : noise[rnd(noise.length)]!)).join(["+", ",", "", " ", "*"][rnd(5)]!);
      const c = compileFormula(formula);
      const dRow = rnd(2) ? rnd(40) - 20 : rnd(2_000_000) - 1_000_000;
      const dCol = rnd(2) ? rnd(40) - 20 : rnd(30_000) - 15_000;
      const shapeAny = formulaShape(formula, true);
      expect([shapeAny.min, shapeAny.max], formula).toEqual(shiftedLengthRange(c));
      expect([shapeAny.rowMin, shapeAny.rowMax, shapeAny.colMin, shapeAny.colMax], formula).toEqual([c.rowMin, c.rowMax, c.colMin, c.colMax]);
      expect([shapeAny.fixed, [...partsOf(shapeAny.keys)].join()], formula).toEqual([lengthParts(c).fixed, sortedTriples(lengthParts(c).parts)]);
      if (!canShift(c, dRow, dCol)) continue;
      const text = shiftCompiled(c, dRow, dCol) as string;
      const { fixed, parts } = lengthParts(c);
      expect(shiftedLength(fixed, parts, dRow, dCol), `${formula} by ${dRow},${dCol}`).toBe(text.length);
      const shape = formulaShape(formula, true);
      expect([shape.min, shape.max], formula).toEqual(shiftedLengthRange(c));
      expect(shiftedLength(shape.fixed, partsOf(shape.keys), dRow, dCol), formula).toBe(text.length);
      expect([shape.rowMin, shape.rowMax, shape.colMin, shape.colMax]).toEqual([c.rowMin, c.rowMax, c.colMin, c.colMax]);
      const [min, max] = shiftedLengthRange(c);
      expect(text.length).toBeGreaterThanOrEqual(min);
      expect(text.length).toBeLessThanOrEqual(max);
      checked++;
    }
    expect(checked).toBeGreaterThan(1_000);
    function sortedTriples(parts: ArrayLike<number>): string {
      const t: number[][] = [];
      for (let k = 0; k < parts.length; k += 3) t.push([parts[k]!, parts[k + 1]!, parts[k + 2]!]);
      t.sort((x, y) => x[1]! * 2 + x[0]! - (y[1]! * 2 + y[0]!));
      return t.flat().join();
    }
  });
});

// Oracles for formulaShape, from the compiled formula (the references shiftCompiled re-prints).
// A relative column takes 1 to 3 letters, a relative row 1 to 7 digits; anchored parts and ':' never change.
type Part = (anchor: string, v: number, isRow: boolean) => void;
function walkRefs(c: CompiledFormula, part: Part, colon: () => void): void {
  for (const u of c.slots) {
    const r = c.uniq[u]!;
    if (r.kind === 0) {
      part(r.aAnchor, r.a, false);
      part(r.bAnchor, r.b, false);
      colon();
    } else if (r.kind === 1) {
      part(r.aAnchor, r.a, true);
      part(r.bAnchor, r.b, true);
      colon();
    } else {
      part(r.aAnchor, r.a, false);
      part(r.bAnchor, r.b, true);
    }
  }
}

function shiftedLengthRange(c: CompiledFormula): [number, number] {
  let min = c.literalLength;
  let max = c.literalLength;
  walkRefs(
    c,
    (anchor, v, isRow) => {
      if (anchor === "$") {
        const n = (isRow ? String(v) : colLetters(v)).length + 1;
        min += n;
        max += n;
      } else {
        min += 1;
        max += isRow ? 7 : 3;
      }
    },
    () => {
      min += 1;
      max += 1;
    },
  );
  return [min, max];
}

function lengthParts(c: CompiledFormula): { fixed: number; parts: Int32Array } {
  let fixed = c.literalLength;
  const counts = new Map<number, number>();
  walkRefs(
    c,
    (anchor, v, isRow) => {
      if (anchor === "$") fixed += 1 + (isRow ? String(v) : colLetters(v)).length;
      else counts.set(v * 2 + (isRow ? 1 : 0), (counts.get(v * 2 + (isRow ? 1 : 0)) ?? 0) + 1);
    },
    () => fixed++,
  );
  const parts = new Int32Array(counts.size * 3);
  let i = 0;
  for (const [key, n] of counts) {
    parts[i++] = key & 1;
    parts[i++] = Math.floor(key / 2);
    parts[i++] = n;
  }
  return { fixed, parts };
}
