// JSE-68: the width of a sheet is bounded by maxColumns (the highest column a
// kept cell uses, counted while the sheet streams in), and importDataset
// bounds the empty fields it adds to pad short rows by maxCells, so a title in
// every column up to XFD over thousands of 3-cell rows is refused early
// instead of exhausting memory.
import { describe, expect, it } from "vitest";
import { encodeCol } from "../../src/address";
import { importDataset } from "../../src/import";
import { DEFAULT_READ_LIMITS, read, readSheetNames } from "../../src/read";
import { build, numFmtStyles } from "./build";

/** Row 1: a title in each of the first `cols` columns; then `rows` rows of 3 cells (the measured file's shape). */
function wideHeader(cols: number, rows: number, titleLength = 6): Promise<Uint8Array> {
  const titles: string[] = [];
  let header = "";
  for (let c = 0; c < cols; c++) {
    titles.push(`T${encodeCol(c)}`.padEnd(titleLength, "x").slice(0, Math.max(titleLength, 1)));
    header += `<c r="${encodeCol(c)}1" t="s"><v>${c}</v></c>`;
  }
  const parts = [`<sheetData><row r="1">${header}</row>`];
  for (let r = 2; r <= rows + 1; r++) parts.push(`<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>r${r}</t></is></c><c r="B${r}"><v>${r}</v></c><c r="C${r}"><v>${2 * r}</v></c></row>`);
  parts.push("</sheetData>");
  return build({ sheets: [parts.join("")], sharedStrings: titles });
}

const oneRow = (cells: string, extra = "") => `<sheetData><row r="1">${cells}</row></sheetData>${extra}`;

describe("maxColumns: the default", () => {
  it("is 16,384 (XFD, Excel's own width), in DEFAULT_READ_LIMITS", () => {
    expect(DEFAULT_READ_LIMITS.maxColumns).toBe(16_384);
  });

  it("a cell in XFD reads with the defaults; a reference beyond XFD is still skipped with CELL_OUT_OF_BOUNDS, not refused", async () => {
    const bytes = await build({ sheets: [oneRow('<c r="A1"><v>1</v></c><c r="XFD1"><v>2</v></c><c r="XFE1"><v>3</v></c>')] });
    const { workbook, warnings } = await read(bytes);
    expect(workbook.sheets[0]!.rows[0]![16_383]!.value).toBe(2);
    expect(workbook.sheets[0]!.dimension).toBe("A1:XFD1");
    expect(warnings.map((w) => w.code)).toEqual(["CELL_OUT_OF_BOUNDS"]);
  });
});

describe("maxColumns: the measured file (a title in every column to XFD, then 3-cell rows)", () => {
  // 2.3.0: importDataset ran out of a 4 GB heap on the 10,000-row file.
  const file = wideHeader(16_384, 10_000);

  it("is small on disk", async () => {
    expect((await file).length).toBeLessThan(700_000);
  });

  it("read with maxColumns 256 stops in row 1, at the first cell past the limit", async () => {
    await expect(read(await file, { limits: { maxColumns: 256 } })).rejects.toMatchObject({
      name: "LimitError",
      code: "LIMIT_EXCEEDED",
      details: { limit: "maxColumns", value: 257, max: 256, part: "xl/worksheets/sheet1.xml", ref: "IW1" },
    });
  });

  it("importDataset with maxColumns 256 is refused the same way", async () => {
    await expect(importDataset(await file, { limits: { maxColumns: 256 } })).rejects.toMatchObject({
      name: "LimitError",
      details: { limit: "maxColumns", value: 257, max: 256, ref: "IW1" },
    });
  });

  it("importDataset under the default limits is refused by maxCells before the rows are built", { timeout: 60_000 }, async () => {
    const t0 = Date.now();
    const err = await importDataset(await file).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ name: "LimitError", code: "LIMIT_EXCEEDED", details: { limit: "maxCells", max: 10_000_000 } });
    const d = (err as { details: { value: number; rows: number; columns: number } }).details;
    // Counted row by row and stopped at the first row that passes the limit:
    // at most one row's padding over it, after about max / 16,381 rows of the 10,000.
    expect(d.columns).toBe(16_384);
    expect(d.value).toBeGreaterThan(10_000_000);
    expect(d.value).toBeLessThanOrEqual(10_000_000 + 16_384);
    expect(d.rows).toBe(Math.floor(10_000_000 / 16_381) + 1);
    expect(Date.now() - t0).toBeLessThan(30_000);
  });

  it("with 1-character titles it is the same (width, not text)", { timeout: 60_000 }, async () => {
    const narrowTitles = await wideHeader(16_384, 2_000, 1);
    await expect(importDataset(narrowTitles, { limits: { maxCells: 1_000_000 } })).rejects.toMatchObject({ details: { limit: "maxCells", max: 1_000_000 } });
  });
});

describe("maxColumns: at and over the limit", () => {
  it("a sheet exactly maxColumns wide reads; one column more is refused", async () => {
    const at = await wideHeader(256, 3);
    const { workbook } = await read(at, { limits: { maxColumns: 256 } });
    expect(workbook.sheets[0]!.dimension).toBe("A1:IV4");
    const r = await importDataset(at, { limits: { maxColumns: 256 } });
    expect(r.columns).toHaveLength(256);
    expect(r.data).toHaveLength(3);
    await expect(read(await wideHeader(257, 3), { limits: { maxColumns: 256 } })).rejects.toMatchObject({ details: { limit: "maxColumns", value: 257, max: 256 } });
  });

  it("a sparse row far to the right counts: one cell in XFD", async () => {
    const bytes = await build({ sheets: [`<sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="5"><c r="XFD5"><v>2</v></c></row></sheetData>`] });
    await expect(read(bytes, { limits: { maxColumns: 16_383 } })).rejects.toMatchObject({
      details: { limit: "maxColumns", value: 16_384, max: 16_383, ref: "XFD5", part: "xl/worksheets/sheet1.xml" },
    });
    await expect(read(bytes, { limits: { maxColumns: 16_384 } })).resolves.toBeDefined();
  });

  it("a cell without r, placed by position, counts", async () => {
    const bytes = await build({ sheets: [oneRow("<c><v>1</v></c><c><v>2</v></c><c><v>3</v></c>")] });
    await expect(read(bytes, { limits: { maxColumns: 2 } })).rejects.toMatchObject({ details: { limit: "maxColumns", value: 3, ref: "C1" } });
  });

  it("an empty unstyled cell is not kept and does not count; a styled one does", async () => {
    const styles = numFmtStyles({}, [0, 10]);
    const bytes = await build({ sheets: [oneRow('<c r="A1"><v>1</v></c><c r="Z1"/>')], styles });
    await expect(read(bytes, { limits: { maxColumns: 1 } })).resolves.toBeDefined();
    const styled = await build({ sheets: [oneRow('<c r="A1"><v>1</v></c><c r="Z1" s="1"/>')], styles });
    await expect(read(styled, { limits: { maxColumns: 1 } })).rejects.toMatchObject({ details: { limit: "maxColumns", value: 26, ref: "Z1" } });
    await expect(read(styled, { styles: false, limits: { maxColumns: 1 } })).resolves.toBeDefined();
  });

  it("a hyperlink's cell counts", async () => {
    const bytes = await build({ sheets: [oneRow('<c r="A1"><v>1</v></c>', '<hyperlinks><hyperlink ref="AB3" location="Sheet1!A1"/></hyperlinks>')] });
    await expect(read(bytes, { limits: { maxColumns: 27 } })).rejects.toMatchObject({ details: { limit: "maxColumns", value: 28, max: 27, ref: "AB3" } });
    await expect(read(bytes, { limits: { maxColumns: 28 } })).resolves.toBeDefined();
  });

  it("counts per sheet, only the sheets read, and stops early (before later rows are read)", async () => {
    const wide = oneRow('<c r="A1"><v>1</v></c><c r="K1"><v>2</v></c>');
    const bytes = await build({ sheets: [oneRow('<c r="A1"><v>1</v></c><c r="E1"><v>2</v></c>'), wide] });
    await expect(read(bytes, { sheets: [0], limits: { maxColumns: 5 } })).resolves.toBeDefined();
    await expect(read(bytes, { limits: { maxColumns: 5 } })).rejects.toMatchObject({ details: { limit: "maxColumns", value: 11, part: "xl/worksheets/sheet2.xml", ref: "K1" } });
    // Rows past maxRows are not read, so they cannot trip it.
    const tall = await build({ sheets: [`<sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="2"><c r="Z2"><v>1</v></c></row></sheetData>`] });
    await expect(read(tall, { maxRows: 1, limits: { maxColumns: 1 } })).resolves.toBeDefined();
  });

  it("does not trust <dimension>", async () => {
    const lying = await build({ sheets: ['<dimension ref="A1:B2"/><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="ZZ1"><v>2</v></c></row></sheetData>'] });
    await expect(read(lying, { limits: { maxColumns: 2 } })).rejects.toMatchObject({ details: { limit: "maxColumns", ref: "ZZ1" } });
    const wideClaim = await build({ sheets: ['<dimension ref="A1:XFD1048576"/><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>'] });
    await expect(read(wideClaim, { limits: { maxColumns: 1 } })).resolves.toBeDefined();
  });

  it("is validated like the other limits, and readSheetNames accepts it", async () => {
    const bytes = await build({ sheets: [oneRow('<c r="A1"><v>1</v></c>')] });
    await expect(read(bytes, { limits: { maxColumns: 0 } })).rejects.toThrow(TypeError);
    await expect(read(bytes, { limits: { maxColumns: Number.NaN } })).rejects.toThrow(TypeError);
    await expect(readSheetNames(bytes, { limits: { maxColumns: -1 } })).rejects.toThrow(TypeError);
    await expect(readSheetNames(bytes, { limits: { maxColumns: 1 } })).resolves.toHaveLength(1);
    await expect(importDataset(bytes, { limits: { maxColumns: 0 } })).rejects.toThrow(TypeError);
  });
});

describe("review fixes (JSE-68 review)", () => {
  /** Row 1: `cols` titles; then `rows` rows with a value in A and a hyperlink in every other column. */
  function linkRows(cols: number, rows: number, valuesInLinks = false): Promise<Uint8Array> {
    const titles: string[] = [];
    let header = "";
    for (let c = 0; c < cols; c++) {
      titles.push(`t${c}`);
      header += `<c r="${encodeCol(c)}1" t="s"><v>${c}</v></c>`;
    }
    const parts = [`<sheetData><row r="1">${header}</row>`];
    const links: string[] = [];
    for (let r = 2; r <= rows + 1; r++) {
      let cells = `<c r="A${r}"><v>${r}</v></c>`;
      if (valuesInLinks) for (let c = 1; c < cols; c++) cells += `<c r="${encodeCol(c)}${r}"><v>${c}</v></c>`;
      parts.push(`<row r="${r}">${cells}</row>`);
      for (let c = 1; c < cols; c++) links.push(`<hyperlink ref="${encodeCol(c)}${r}" location="a"/>`);
    }
    parts.push(`</sheetData><hyperlinks>${links.join("")}</hyperlinks>`);
    return build({ sheets: [parts.join("")], sharedStrings: titles });
  }

  it("M1: cells that only carry a hyperlink count as empty fields (16,384 titles, 100 rows of links, maxCells 100,000)", { timeout: 60_000 }, async () => {
    const bytes = await linkRows(16_384, 100);
    const expected = { name: "LimitError", details: { limit: "maxCells", value: 7 * 16_383, max: 100_000, rows: 7, columns: 16_384 } };
    await expect(importDataset(bytes, { limits: { maxCells: 100_000 } })).rejects.toMatchObject(expected);
    await expect(importDataset(bytes, { limits: { maxCells: 100_000 }, schema: { fields: { a: { aliases: ["t0"] } } } })).rejects.toMatchObject(expected);
  });

  it("M1: a consumer's settings (maxColumns 256, maxCells 1,000,000): 256 titles over rows of 1 cell and 255 hyperlinks", { timeout: 60_000 }, async () => {
    const bytes = await linkRows(256, 20_000);
    await expect(importDataset(bytes, { limits: { maxColumns: 256, maxCells: 1_000_000, maxCellTextLength: 1000 } })).rejects.toMatchObject({
      details: { limit: "maxCells", value: 3922 * 255, max: 1_000_000, rows: 3922, columns: 256 },
    });
  });

  it("M1: hyperlink cells that also hold values are unchanged", async () => {
    const bytes = await linkRows(50, 20, true);
    // The reader holds 1,050 cells; the dataset adds no empty field.
    const r = await importDataset(bytes, { limits: { maxCells: 1100 } });
    expect(r.data).toHaveLength(20);
    expect(r.data[0]!["t49"]).toBe(49);
  });

  it("Low 1: a shared-string cell with an invalid index counts toward maxColumns with and without maxRows", async () => {
    const bytes = await build({ sheets: [oneRow('<c r="A1"><v>1</v></c><c r="IX1" t="s"><v>0</v></c>')] });
    const refused = { details: { limit: "maxColumns", value: 258, max: 256, ref: "IX1" } };
    await expect(read(bytes, { maxRows: 5, limits: { maxColumns: 256 } })).rejects.toMatchObject(refused);
    await expect(read(bytes, { limits: { maxColumns: 256 } })).rejects.toMatchObject(refused);
    await expect(read(bytes, { limits: { maxColumns: 258 } })).resolves.toMatchObject({ warnings: [{ code: "INVALID_SHARED_STRING" }] });
  });
});
