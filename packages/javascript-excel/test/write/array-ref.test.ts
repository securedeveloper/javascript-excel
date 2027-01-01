/// <reference types="node" />
// Array formulas (JSE-101): `arrayRef` is written in normal form (upper case,
// no `$`, top-left corner first) and must start at the formula's own cell.
import { describe, expect, it } from "vitest";
import { decodeCell, isExcelError, toUint8Array, ValidationError, type CellInput, type Workbook } from "../../src/index";
import { read } from "../../src/read";
import { openZip } from "../../src/internal/zip/read";

const FIXED = { created: new Date(0), modified: new Date(0) };
const FORMULA = "ROW(A1:A2)";

function book(at: string, arrayRef: string): Workbook {
  const { row, col } = decodeCell(at);
  const rows: CellInput[][] = Array.from({ length: row + 1 }, () => []);
  rows[row]![col] = { formula: FORMULA, value: 1, arrayRef };
  return { properties: FIXED, sheets: [{ name: "S", rows }] };
}

async function sheetXml(bytes: Uint8Array): Promise<string> {
  const zip = openZip(bytes);
  const e = zip.entries.find((x) => x.name === "xl/worksheets/sheet1.xml")!;
  return new TextDecoder().decode(await zip.read(e));
}

/** sheet1.xml exactly as 2.7.4 writes it for one array formula `ROW(A1:A2)` with value 1. */
function expectedSheet(at: string, ref: string): string {
  const row = String(decodeCell(at).row + 1);
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<dimension ref="${at}"/><sheetViews><sheetView tabSelected="1" workbookViewId="0"/></sheetViews><sheetFormatPr defaultRowHeight="15"/>` +
    `<sheetData><row r="${row}"><c r="${at}"><f t="array" ref="${ref}">${FORMULA}</f><v>1</v></c></row></sheetData>` +
    '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>'
  );
}

describe("arrayRef in normal form, starting at its cell (JSE-101)", () => {
  // [label, cell, arrayRef, written ref]
  const written: [string, string, string, string][] = [
    ["normal", "E1", "E1:E2", "E1:E2"],
    ["one cell as a range stays two-part", "A1", "A1:A1", "A1:A1"],
    ["one cell as a cell stays one-part", "A1", "A1", "A1"],
    ["lower case", "A1", "a1:b2", "A1:B2"],
    ["$ anchors", "A1", "$A$1:$B$2", "A1:B2"],
    ["$ and lower case, one part", "C3", "$c$3", "C3"],
    ["reversed corners, top-left is the cell", "A1", "B2:A1", "A1:B2"],
    ["swapped corners (B1:A2), top-left is the cell", "A1", "B1:A2", "A1:B2"],
    ["reversed, lower case and $", "C3", "$d$4:c3", "C3:D4"],
    ["equal corners in lower case", "A1", "a1:$A$1", "A1:A1"],
  ];

  it.each(written)("%s: %s with %s is written as %s and read back as written", async (_label, at, arrayRef, ref) => {
    const bytes = await toUint8Array(book(at, arrayRef));
    expect(await sheetXml(bytes)).toBe(expectedSheet(at, ref));
    const { row, col } = decodeCell(at);
    const back = (await read(bytes)).workbook.sheets[0]!.rows[row]![col];
    expect(back).toEqual({ type: "number", value: 1, formula: FORMULA, arrayRef: ref });
  });

  it("a non-normal arrayRef gives the same bytes as its normal form", async () => {
    for (const [, at, arrayRef, ref] of written) {
      const a = await toUint8Array(book(at, arrayRef));
      const b = await toUint8Array(book(at, ref));
      expect(Buffer.from(a).equals(Buffer.from(b)), `${at} ${arrayRef}`).toBe(true);
    }
  });

  // [label, cell, arrayRef, the range's top-left cell]
  const refused: [string, string, string, string][] = [
    ["$ and lower case, reversed, not containing the cell", "A1", "$z$9:$y$8", "Y8"],
    ["contains the cell, reversed, top-left elsewhere", "B2", "B2:A1", "A1"],
    ["not containing the cell", "E1", "D1:D2", "D1"],
    ["contains the cell, not at the top-left", "B2", "A1:C3", "A1"],
    ["contains the cell at the bottom-right", "B2", "A1:B2", "A1"],
    ["one cell elsewhere", "A1", "B1", "B1"],
  ];

  it.each(refused)("%s: %s with %s is refused with INVALID_REF", async (_label, at, arrayRef, start) => {
    const err = await toUint8Array(book(at, arrayRef)).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect(isExcelError(err) && err.code).toBe("INVALID_REF");
    expect(isExcelError(err) && err.details).toEqual({ sheet: "S", ref: at });
    expect((err as Error).message).toBe(`arrayRef ${JSON.stringify(arrayRef)} must start at its own cell; its top-left cell is ${start} (S!${at}).`);
  });

  it("syntax errors keep their 2.7.4 error", async () => {
    for (const arrayRef of ["A:A", "1:1", "Sheet1!A1:A2", "A1:A2:A3", "A1:A1048577", 'A1" x="1', " A1:A2"]) {
      const err = await toUint8Array(book("A1", arrayRef)).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ValidationError);
      expect(isExcelError(err) && err.code).toBe("INVALID_REF");
      expect(isExcelError(err) && err.details).toEqual({ sheet: "S", ref: "A1" });
      expect((err as Error).message).toBe(`arrayRef ${JSON.stringify(arrayRef)} is not an A1 range (S!A1).`);
    }
  });

  it("the refusal names the first such cell in writing order", async () => {
    const wb: Workbook = {
      sheets: [
        { name: "S", rows: [[{ formula: "1", value: 1, arrayRef: "A1:A2" }, { formula: "1", value: 1, arrayRef: "A1:B2" }], [null, null, { formula: "1", value: 1, arrayRef: "A1" }]] },
      ],
    };
    const err = await toUint8Array(wb).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(isExcelError(err) && err.details).toEqual({ sheet: "S", ref: "B1" });
  });
});
