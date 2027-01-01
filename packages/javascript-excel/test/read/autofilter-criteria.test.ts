// JSE-99: the criteria of a worksheet's own autoFilter are read into sheet.autoFilterState, in a fixed
// accepted form; anything outside it makes the column "other" (or drops the sort), never a partial list.
import { describe, expect, it } from "vitest";
import { LimitError } from "../../src/errors";
import { importDataset } from "../../src/import";
import { openZip } from "../../src/internal/zip/read";
import type { AutoFilterColumn, AutoFilterState, Cell, Sheet, Workbook } from "../../src/model";
import { inspect, read, type ReadOptions } from "../../src/read";
import { toUint8Array } from "../../src/write";
import { build } from "./build";

/** Rows 2..6 with a header in B2:E2; the autofilter covers B2:E6 unless given. */
const DATA =
  `<sheetData>` +
  `<row r="2"><c r="B2" t="inlineStr"><is><t>Name</t></is></c><c r="C2" t="inlineStr"><is><t>Region</t></is></c><c r="D2" t="inlineStr"><is><t>Date</t></is></c><c r="E2" t="inlineStr"><is><t>Sales</t></is></c></row>` +
  `<row r="3"><c r="B3" t="inlineStr"><is><t>a</t></is></c><c r="E3"><v>10</v></c></row>` +
  `<row r="4" hidden="1"><c r="B4" t="inlineStr"><is><t>b</t></is></c><c r="E4"><v>20</v></c></row>` +
  `<row r="5"><c r="B5" t="inlineStr"><is><t>c</t></is></c><c r="E5"><v>30</v></c></row>` +
  `<row r="6"><c r="B6" t="inlineStr"><is><t>d</t></is></c><c r="E6"><v>40</v></c></row>` +
  `</sheetData>`;

function file(children: string, ref = "B2:E6", after = ""): Promise<Uint8Array> {
  const af = children === "" ? `<autoFilter ref="${ref}"/>` : `<autoFilter ref="${ref}">${children}</autoFilter>`;
  return build({ sheets: [`${DATA}${af}${after}`] });
}

async function sheetOf(children: string, opts?: ReadOptions, ref?: string): Promise<Sheet<Cell>> {
  return (await read(await file(children, ref), opts)).workbook.sheets[0]!;
}

async function stateOf(children: string, ref?: string): Promise<AutoFilterState | undefined> {
  return (await sheetOf(children, undefined, ref)).autoFilterState;
}

/** The single column entry of a filterColumn at colId 0 (sheet column B = 1). */
async function col0(inner: string): Promise<AutoFilterColumn | undefined> {
  const s = await stateOf(`<filterColumn colId="0">${inner}</filterColumn>`);
  expect(s?.columns.length ?? 0).toBeLessThanOrEqual(1);
  return s?.columns[0];
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

const OTHER = { col: 1, kind: "other" };

describe("autofilter criteria: accepted forms (JSE-99)", () => {
  it.each<[string, string, AutoFilterColumn]>([
    ["a value list", `<filters><filter val="a"/><filter val="c"/></filters>`, { col: 1, kind: "values", values: ["a", "c"], blanks: false }],
    ["blanks with values", `<filters blank="1"><filter val="a"/></filters>`, { col: 1, kind: "values", values: ["a"], blanks: true }],
    ["blanks only", `<filters blank="true"/>`, { col: 1, kind: "values", values: [], blanks: true }],
    ["an empty filters", `<filters/>`, { col: 1, kind: "values", values: [], blanks: false }],
    ["an empty filters with an end tag", `<filters></filters>`, { col: 1, kind: "values", values: [], blanks: false }],
    ["entity-escaped values", `<filters><filter val="a&amp;b &lt;c&gt; &quot;q&quot; &apos;s&apos; &#x263A;"/></filters>`, { col: 1, kind: "values", values: [`a&b <c> "q" 's' \u263A`], blanks: false }],
    ["_xHHHH_ kept as written, as other attribute text", `<filters><filter val="a_x0041_b"/></filters>`, { col: 1, kind: "values", values: ["a_x0041_b"], blanks: false }],
    ["an empty value", `<filters><filter val=""/></filters>`, { col: 1, kind: "values", values: [""], blanks: false }],
    ["calendarType gregorian", `<filters calendarType="gregorian"><filter val="a"/></filters>`, { col: 1, kind: "values", values: ["a"], blanks: false }],
    ["a year group", `<filters><dateGroupItem year="2024" dateTimeGrouping="year"/></filters>`, { col: 1, kind: "values", values: [], blanks: false, dates: [{ year: 2024 }] }],
    ["a month group", `<filters><dateGroupItem year="2024" month="2" dateTimeGrouping="month"/></filters>`, { col: 1, kind: "values", values: [], blanks: false, dates: [{ year: 2024, month: 2 }] }],
    ["a day group", `<filters><dateGroupItem year="2024" month="2" day="29" dateTimeGrouping="day"/></filters>`, { col: 1, kind: "values", values: [], blanks: false, dates: [{ year: 2024, month: 2, day: 29 }] }],
    [
      "values, blanks and date groups together",
      `<filters blank="1"><filter val="x"/><dateGroupItem year="2023" dateTimeGrouping="year"/><dateGroupItem year="2024" month="12" dateTimeGrouping="month"/><dateGroupItem year="2025" month="1" day="5" dateTimeGrouping="day"/></filters>`,
      { col: 1, kind: "values", values: ["x"], blanks: true, dates: [{ year: 2023 }, { year: 2024, month: 12 }, { year: 2025, month: 1, day: 5 }] },
    ],
    ["one custom condition", `<customFilters><customFilter operator="greaterThan" val="10"/></customFilters>`, { col: 1, kind: "custom", and: false, conditions: [{ operator: "greaterThan", value: "10" }] }],
    ["the default operator is equal", `<customFilters><customFilter val="a*"/></customFilters>`, { col: 1, kind: "custom", and: false, conditions: [{ operator: "equal", value: "a*" }] }],
    [
      "two custom conditions with and",
      `<customFilters and="1"><customFilter operator="greaterThanOrEqual" val="10"/><customFilter operator="lessThan" val="30"/></customFilters>`,
      { col: 1, kind: "custom", and: true, conditions: [{ operator: "greaterThanOrEqual", value: "10" }, { operator: "lessThan", value: "30" }] },
    ],
    [
      "two custom conditions with or",
      `<customFilters><customFilter operator="notEqual" val="a"/><customFilter operator="lessThanOrEqual" val="b&amp;c"/></customFilters>`,
      { col: 1, kind: "custom", and: false, conditions: [{ operator: "notEqual", value: "a" }, { operator: "lessThanOrEqual", value: "b&c" }] },
    ],
    ["top 10 items (defaults)", `<top10 val="10"/>`, { col: 1, kind: "top10", top: true, percent: false, value: 10 }],
    ["bottom 5 percent", `<top10 top="0" percent="1" val="5" filterVal="12"/>`, { col: 1, kind: "top10", top: false, percent: true, value: 5 }],
    ["top 2.5 percent", `<top10 percent="true" val="2.5"/>`, { col: 1, kind: "top10", top: true, percent: true, value: 2.5 }],
    ["dynamic today", `<dynamicFilter type="today"/>`, { col: 1, kind: "dynamic", type: "today" }],
    ["dynamic above average with values", `<dynamicFilter type="aboveAverage" val="25" maxVal="40"/>`, { col: 1, kind: "dynamic", type: "aboveAverage" }],
    ["dynamic M3", `<dynamicFilter type="M3"/>`, { col: 1, kind: "dynamic", type: "M3" }],
    ["dynamic Q4", `<dynamicFilter type="Q4"/>`, { col: 1, kind: "dynamic", type: "Q4" }],
    ["dynamic year to date", `<dynamicFilter type="yearToDate"/>`, { col: 1, kind: "dynamic", type: "yearToDate" }],
  ])("%s", async (_, inner, expected) => {
    expect(await col0(inner)).toEqual(expected);
  });

  it("col is the sheet column: range start column + colId, ascending whatever the file order", async () => {
    const s = await stateOf(`<filterColumn colId="3"><top10 val="1"/></filterColumn><filterColumn colId="1"><filters><filter val="East"/></filters></filterColumn>`);
    expect(s).toEqual({
      columns: [
        { col: 2, kind: "values", values: ["East"], blanks: false },
        { col: 4, kind: "top10", top: true, percent: false, value: 1 },
      ],
    });
  });

  it("a sort with one condition", async () => {
    expect(await stateOf(`<sortState ref="B3:E6"><sortCondition ref="E3:E6"/></sortState>`)).toEqual({ columns: [], sort: [{ col: 4, descending: false }] });
  });

  it("a sort with several conditions, in priority order, with descending", async () => {
    const s = await stateOf(
      `<filterColumn colId="0"><filters><filter val="a"/></filters></filterColumn>` +
        `<sortState ref="B3:E6"><sortCondition descending="1" ref="E3:E6"/><sortCondition ref="$B$3:$B$6"/><sortCondition descending="0" ref="C3"/></sortState>`,
    );
    expect(s).toEqual({
      columns: [{ col: 1, kind: "values", values: ["a"], blanks: false }],
      sort: [
        { col: 4, descending: true },
        { col: 1, descending: false },
        { col: 2, descending: false },
      ],
    });
  });

  it("64 sort conditions are kept", async () => {
    const conds = Array.from({ length: 64 }, (_, i) => `<sortCondition ref="${"BCDE"[i % 4]}3:${"BCDE"[i % 4]}6" descending="${i % 2}"/>`).join("");
    const s = await stateOf(`<sortState ref="B3:E6">${conds}</sortState>`);
    expect(s?.sort).toHaveLength(64);
  });

  it("10,000 values are kept", async () => {
    const vals = Array.from({ length: 10_000 }, (_, i) => `<filter val="v${i}"/>`).join("");
    const c = await col0(`<filters>${vals}</filters>`);
    expect(c?.kind).toBe("values");
    expect(c && c.kind === "values" ? c.values.length : 0).toBe(10_000);
  });

  it("a single-cell autofilter range", async () => {
    expect(await stateOf(`<filterColumn colId="0"><filters><filter val="a"/></filters></filterColumn>`, "C2")).toEqual({ columns: [{ col: 2, kind: "values", values: ["a"], blanks: false }] });
  });
});

describe("autofilter criteria: fail closed (JSE-99)", () => {
  it.each<[string, string]>([
    ["a colour filter", `<colorFilter dxfId="0"/>`],
    ["an icon filter", `<iconFilter iconSet="3Arrows" iconId="0"/>`],
    ["an unknown criterion", `<fancyFilter val="a"/>`],
    ["an extLst", `<extLst><ext uri="{x}"/></extLst>`],
    ["two criteria", `<filters><filter val="a"/></filters><top10 val="1"/>`],
    ["a criterion after an unknown element", `<foo/><filters><filter val="a"/></filters>`],
    ["an unknown element in filters", `<filters><filter val="a"/><foo/></filters>`],
    ["a customFilter in filters", `<filters><customFilter val="a"/></filters>`],
    ["a filter in customFilters", `<customFilters><filter val="a"/></customFilters>`],
    ["a child of filter", `<filters><filter val="a"><x/></filter></filters>`],
    ["a child of dateGroupItem", `<filters><dateGroupItem year="2024" dateTimeGrouping="year"><x/></dateGroupItem></filters>`],
    ["a child of top10", `<top10 val="1"><x/></top10>`],
    ["a child of dynamicFilter", `<dynamicFilter type="today"><x/></dynamicFilter>`],
    ["a filterColumn nested in filterColumn", `<filterColumn colId="1"><filters/></filterColumn>`],
    ["a filter without val", `<filters><filter val="a"/><filter/></filters>`],
    ["a non-Gregorian calendar", `<filters calendarType="japan"><filter val="a"/></filters>`],
    ["an hour group", `<filters><dateGroupItem year="2024" month="1" day="1" hour="5" dateTimeGrouping="hour"/></filters>`],
    ["a minute group", `<filters><dateGroupItem year="2024" month="1" day="1" hour="5" minute="3" dateTimeGrouping="minute"/></filters>`],
    ["a second group", `<filters><dateGroupItem year="2024" month="1" day="1" hour="5" minute="3" second="1" dateTimeGrouping="second"/></filters>`],
    ["a date group without grouping", `<filters><dateGroupItem year="2024"/></filters>`],
    ["a date group without year", `<filters><dateGroupItem month="1" dateTimeGrouping="month"/></filters>`],
    ["a month group without month", `<filters><dateGroupItem year="2024" dateTimeGrouping="month"/></filters>`],
    ["a day group without day", `<filters><dateGroupItem year="2024" month="1" dateTimeGrouping="day"/></filters>`],
    ["month 13", `<filters><dateGroupItem year="2024" month="13" dateTimeGrouping="month"/></filters>`],
    ["day 32", `<filters><dateGroupItem year="2024" month="1" day="32" dateTimeGrouping="day"/></filters>`],
    ["a fractional year", `<filters><dateGroupItem year="2024.5" dateTimeGrouping="year"/></filters>`],
    ["an unknown operator", `<customFilters><customFilter operator="contains" val="a"/></customFilters>`],
    ["a custom condition without val", `<customFilters><customFilter operator="equal"/></customFilters>`],
    ["three custom conditions", `<customFilters><customFilter val="a"/><customFilter val="b"/><customFilter val="c"/></customFilters>`],
    ["no custom condition", `<customFilters/>`],
    ["no custom condition, with an end tag", `<customFilters and="1"></customFilters>`],
    ["top10 without val", `<top10 top="1"/>`],
    ["top10 with a non-numeric val", `<top10 val="ten"/>`],
    ["an unknown dynamic type", `<dynamicFilter type="nextDecade"/>`],
    ["a dynamic filter without type", `<dynamicFilter/>`],
  ])("%s gives other", async (_, inner) => {
    expect(await col0(inner)).toEqual(OTHER);
  });

  it("more than 10,000 values give other", async () => {
    const vals = Array.from({ length: 10_001 }, (_, i) => `<filter val="v${i}"/>`).join("");
    expect(await col0(`<filters>${vals}</filters>`)).toEqual(OTHER);
  });

  it("values and date groups count together against the 10,000 cap", async () => {
    const vals = Array.from({ length: 9_999 }, (_, i) => `<filter val="v${i}"/>`).join("");
    expect(await col0(`<filters>${vals}<dateGroupItem year="2024" dateTimeGrouping="year"/></filters>`)).toMatchObject({ kind: "values" });
    expect(await col0(`<filters>${vals}<dateGroupItem year="2024" dateTimeGrouping="year"/><filter val="x"/></filters>`)).toEqual(OTHER);
  });

  it("a duplicate colId makes that column other; other columns are unaffected", async () => {
    const s = await stateOf(
      `<filterColumn colId="0"><filters><filter val="a"/></filters></filterColumn>` +
        `<filterColumn colId="2"><top10 val="3"/></filterColumn>` +
        `<filterColumn colId="0"><filters><filter val="b"/></filters></filterColumn>` +
        `<filterColumn colId="0"><top10 val="1"/></filterColumn>`,
    );
    expect(s).toEqual({ columns: [OTHER, { col: 3, kind: "top10", top: true, percent: false, value: 3 }] });
  });

  it("a duplicate of a column without criterion makes it other", async () => {
    expect(await stateOf(`<filterColumn colId="0" hiddenButton="1"/><filterColumn colId="0"><filters/></filterColumn>`)).toEqual({ columns: [OTHER] });
  });

  it.each([
    ["missing", `<filterColumn><filters><filter val="a"/></filters></filterColumn>`],
    ["negative", `<filterColumn colId="-1"><filters><filter val="a"/></filters></filterColumn>`],
    ["fractional", `<filterColumn colId="0.5"><filters><filter val="a"/></filters></filterColumn>`],
    ["not a number", `<filterColumn colId="x"><filters><filter val="a"/></filters></filterColumn>`],
    ["with an exponent", `<filterColumn colId="1e0"><filters><filter val="a"/></filters></filterColumn>`],
    ["empty", `<filterColumn colId=""><filters><filter val="a"/></filters></filterColumn>`],
    ["past the range (4 columns)", `<filterColumn colId="4"><filters><filter val="a"/></filters></filterColumn>`],
    ["far past the range", `<filterColumn colId="99999999999"><filters><filter val="a"/></filters></filterColumn>`],
  ])("a filterColumn whose colId is %s is ignored entirely", async (_, xml) => {
    const s = await sheetOf(`${xml}<filterColumn colId="3"><top10 val="1"/></filterColumn>`);
    expect(s.autoFilterState).toEqual({ columns: [{ col: 4, kind: "top10", top: true, percent: false, value: 1 }] });
    const alone = await sheetOf(xml);
    expect("autoFilterState" in alone).toBe(false);
  });

  it("a filterColumn without criterion (button settings only) gives no entry", async () => {
    const s = await sheetOf(`<filterColumn colId="0" hiddenButton="1"/><filterColumn colId="1" showButton="0"></filterColumn>`);
    expect("autoFilterState" in s).toBe(false);
  });

  it.each([
    ["more than 64 conditions", `<sortState ref="B3:E6">${`<sortCondition ref="E3:E6"/>`.repeat(65)}</sortState>`],
    ["a multi-column condition", `<sortState ref="B3:E6"><sortCondition ref="B3:C6"/></sortState>`],
    ["a condition right of the range", `<sortState ref="B3:F6"><sortCondition ref="F3:F6"/></sortState>`],
    ["a condition left of the range", `<sortState ref="A3:E6"><sortCondition ref="A3:A6"/></sortState>`],
    ["a condition below the range", `<sortState ref="B3:E9"><sortCondition ref="E3:E9"/></sortState>`],
    ["a condition without ref", `<sortState ref="B3:E6"><sortCondition descending="1"/></sortState>`],
    ["a whole-column condition", `<sortState ref="B3:E6"><sortCondition ref="E:E"/></sortState>`],
    ["a sort by colour", `<sortState ref="B3:E6"><sortCondition sortBy="cellColor" dxfId="0" ref="E3:E6"/></sortState>`],
    ["a custom list", `<sortState ref="B3:E6"><sortCondition customList="a,b" ref="E3:E6"/></sortState>`],
    ["a left-to-right sort", `<sortState columnSort="1" ref="B3:E6"><sortCondition ref="E3:E6"/></sortState>`],
    ["an unknown element", `<sortState ref="B3:E6"><sortCondition ref="E3:E6"/><foo/></sortState>`],
    ["a child of a condition", `<sortState ref="B3:E6"><sortCondition ref="E3:E6"><x/></sortCondition></sortState>`],
    ["two sortStates", `<sortState ref="B3:E6"><sortCondition ref="E3:E6"/></sortState><sortState ref="B3:E6"><sortCondition ref="B3:B6"/></sortState>`],
  ])("%s drops the sort only", async (_, sort) => {
    const s = await stateOf(`<filterColumn colId="0"><filters><filter val="a"/></filters></filterColumn>${sort}`);
    expect(s).toEqual({ columns: [{ col: 1, kind: "values", values: ["a"], blanks: false }] });
    expect(await sheetOf(sort).then((x) => "autoFilterState" in x)).toBe(false);
  });

  it("a sortState without conditions stores no sort", async () => {
    expect(await stateOf(`<sortState ref="B3:E6"/>`)).toBeUndefined();
  });

  it("only the worksheet's own autoFilter is read (not one nested elsewhere, nor a worksheet-level sortState)", async () => {
    const nested = `<extLst><ext uri="{x}"><autoFilter ref="B2:E6"><filterColumn colId="0"><filters><filter val="a"/></filters></filterColumn></autoFilter></ext></extLst>`;
    const s = (await read(await build({ sheets: [`${DATA}<autoFilter ref="B2:E6"/><sortState ref="B3:E6"><sortCondition ref="E3:E6"/></sortState>${nested}`] }))).workbook.sheets[0]!;
    expect(s.autoFilter).toBe("B2:E6");
    expect("autoFilterState" in s).toBe(false);
  });

  it("a second worksheet autoFilter replaces the criteria with its own, as it replaces the range", async () => {
    const two = `<autoFilter ref="B2:E6"><filterColumn colId="0"><filters><filter val="a"/></filters></filterColumn></autoFilter><autoFilter ref="C2:E6"><filterColumn colId="0"><top10 val="2"/></filterColumn></autoFilter>`;
    const s = (await read(await build({ sheets: [`${DATA}${two}`] }))).workbook.sheets[0]!;
    expect(s.autoFilter).toBe("C2:E6");
    expect(s.autoFilterState).toEqual({ columns: [{ col: 2, kind: "top10", top: true, percent: false, value: 2 }] });
    const bare = `<autoFilter ref="B2:E6"><filterColumn colId="0"><filters><filter val="a"/></filters></filterColumn></autoFilter><autoFilter ref="C2:E6"/>`;
    const t = (await read(await build({ sheets: [`${DATA}${bare}`] }))).workbook.sheets[0]!;
    expect("autoFilterState" in t).toBe(false);
  });

  it.each(["B:E", "B2:XFE6", "B2:E1048577"])("an autofilter range %s (not an A1 range inside the sheet) gives no criteria", async (ref) => {
    const s = await sheetOf(`<filterColumn colId="0"><filters><filter val="a"/></filters></filterColumn>`, undefined, ref);
    expect(s.autoFilter).toBe(ref);
    expect("autoFilterState" in s).toBe(false);
  });

  it("a range ending at XFD1048576 is accepted, written in either order", async () => {
    expect(await stateOf(`<filterColumn colId="1"><top10 val="1"/></filterColumn>`, "XFD1048576:XFC1")).toEqual({ columns: [{ col: 16_383, kind: "top10", top: true, percent: false, value: 1 }] });
  });
});

describe("autofilter criteria: everything else unchanged (JSE-99)", () => {
  const CRITERIA = `<filterColumn colId="0"><filters blank="1"><filter val="a"/><dateGroupItem year="2024" dateTimeGrouping="year"/></filters></filterColumn><filterColumn colId="3"><customFilters and="1"><customFilter operator="greaterThan" val="10"/><customFilter operator="lessThan" val="50"/></customFilters></filterColumn><sortState ref="B3:E6"><sortCondition ref="E3:E6" descending="1"/></sortState>`;

  it("a file without criteria has no autoFilterState key, and reads as with the children stripped", async () => {
    const bare = await read(await file(""));
    expect("autoFilterState" in bare.workbook.sheets[0]!).toBe(false);
    expect(bare.workbook.sheets[0]!.autoFilter).toBe("B2:E6");
    const buttons = await read(await file(`<filterColumn colId="0" hiddenButton="1"/>`));
    expect(buttons).toEqual(bare);
    const none = await read(await build({ sheets: [DATA] }));
    expect("autoFilterState" in none.workbook.sheets[0]!).toBe(false);
    expect("autoFilter" in none.workbook.sheets[0]!).toBe(false);
  });

  it("a file with criteria differs from the stripped file only by autoFilterState", async () => {
    const withCriteria = await read(await file(CRITERIA));
    const bare = await read(await file(""));
    const { autoFilterState, ...rest } = withCriteria.workbook.sheets[0]!;
    expect(autoFilterState).toBeDefined();
    expect({ ...withCriteria, workbook: { ...withCriteria.workbook, sheets: [rest] } }).toEqual(bare);
  });

  it("the writer ignores the property: a read-then-write keeps <autoFilter ref/> only", async () => {
    const wb = (await read(await file(CRITERIA))).workbook;
    expect(wb.sheets[0]!.autoFilterState).toBeDefined();
    const out = await toUint8Array(wb as Workbook);
    const zip = openZip(out);
    const entry = zip.entries.find((e) => e.name === "xl/worksheets/sheet1.xml")!;
    const xml = new TextDecoder().decode(await zip.read(entry));
    expect(xml).toContain(`<autoFilter ref="B2:E6"/>`);
    expect(xml).not.toContain("filterColumn");
    expect(xml).not.toContain("sortState");
    const again = (await read(out)).workbook.sheets[0]!;
    expect(again.autoFilter).toBe("B2:E6");
    expect("autoFilterState" in again).toBe(false);
  });

  it("importDataset gives the same result with and without criteria, and does not count them", async () => {
    const opts = { sheet: 0 as const };
    const a = await importDataset(await file(CRITERIA), opts);
    const b = await importDataset(await file(""), opts);
    expect(a).toEqual(b);
    // A list of values far past a small maxItems: importDataset does not read it.
    const many = Array.from({ length: 500 }, (_, i) => `<filter val="v${i}"/>`).join("");
    const big = await file(`<filterColumn colId="0"><filters>${many}</filters></filterColumn>`);
    await expect(read(big, { limits: { maxItems: 100 } })).rejects.toBeInstanceOf(LimitError);
    expect(await importDataset(big, { ...opts, limits: { maxItems: 100 } })).toEqual(await importDataset(await file(""), { ...opts, limits: { maxItems: 100 } }));
  });

  it("inspect: the same result with and without criteria", async () => {
    // inflatedBytes is the size of the parts, which the criteria add to.
    const { inflatedBytes: x, ...a } = await inspect(await file(CRITERIA));
    const { inflatedBytes: y, ...b } = await inspect(await file(""));
    expect(x).toBeGreaterThan(y);
    expect(a).toEqual(b);
  });
});

describe("autofilter criteria: limits (JSE-99)", () => {
  /** The least maxItems at which `bytes` reads. */
  async function leastItems(bytes: Uint8Array): Promise<number> {
    for (let n = 1; n < 50; n++) {
      try {
        await read(bytes, { limits: { maxItems: n } });
        return n;
      } catch (e) {
        if (!(e instanceof LimitError)) throw e;
      }
    }
    throw new Error("no small maxItems reads the file");
  }

  async function exactItems(children: string, items: number): Promise<void> {
    // What the file needs besides the criteria: a file with one column entry (one item) needs one more.
    const base = (await leastItems(await file(`<filterColumn colId="0"><dynamicFilter type="today"/></filterColumn>`))) - 1;
    const bytes = await file(children);
    const n = base + items;
    await expect(read(bytes, { limits: { maxItems: n } })).resolves.toBeDefined();
    await expect(inspect(bytes, { limits: { maxItems: n } })).resolves.toBeDefined();
    for (const f of [read, inspect] as const) {
      const err = await rejection(f(bytes, { limits: { maxItems: n - 1 } }));
      expect(err).toBeInstanceOf(LimitError);
      expect(err).toMatchObject({ code: "LIMIT_EXCEEDED", details: { limit: "maxItems", value: n, max: n - 1 } });
    }
  }

  it("each column entry and each value counts one item: 2 columns, 3 values, 2 date groups = 7", async () => {
    await exactItems(
      `<filterColumn colId="0"><filters blank="1"><filter val="a"/><filter val="b"/><dateGroupItem year="2024" dateTimeGrouping="year"/><dateGroupItem year="2024" month="1" dateTimeGrouping="month"/></filters></filterColumn>` +
        `<filterColumn colId="1"><filters><filter val="c"/></filters></filterColumn>`,
      7,
    );
  });

  it("custom conditions and sort conditions count one item each: 1 column, 2 conditions, 3 sort conditions = 6", async () => {
    await exactItems(
      `<filterColumn colId="3"><customFilters and="1"><customFilter operator="greaterThan" val="1"/><customFilter operator="lessThan" val="9"/></customFilters></filterColumn>` +
        `<sortState ref="B3:E6"><sortCondition ref="E3:E6"/><sortCondition ref="B3:B6"/><sortCondition ref="C3:C6"/></sortState>`,
      6,
    );
  });

  it('an "other" column counts one item; values taken before it fell back stay counted; values after are not taken', async () => {
    await exactItems(`<filterColumn colId="0"><filters><filter val="a"/><filter val="b"/><colorFilter dxfId="1"/><filter val="c"/></filters></filterColumn>`, 3);
    await exactItems(`<filterColumn colId="0"><colorFilter dxfId="1"/></filterColumn><filterColumn colId="1"><dynamicFilter type="today"/></filterColumn><filterColumn colId="2"><top10 val="1"/></filterColumn>`, 3);
  });

  it("an over-long value is refused against maxCellTextLength; at the length it passes", async () => {
    const v = "x".repeat(11);
    for (const inner of [`<filters><filter val="${v}"/></filters>`, `<customFilters><customFilter val="${v}"/></customFilters>`]) {
      const bytes = await file(`<filterColumn colId="0">${inner}</filterColumn>`);
      await expect(read(bytes, { limits: { maxCellTextLength: 11 } })).resolves.toBeDefined();
      for (const f of [read, inspect] as const) {
        const err = await rejection(f(bytes, { limits: { maxCellTextLength: 10 } }));
        expect(err).toBeInstanceOf(LimitError);
        expect(err).toMatchObject({ code: "LIMIT_EXCEEDED", details: { limit: "maxCellTextLength", value: 11, max: 10, part: "xl/worksheets/sheet1.xml" } });
      }
    }
  });

  it("the text counted is the value as kept: entities decoded, _xHHHH_ as written", async () => {
    const bytes = await file(`<filterColumn colId="0"><filters><filter val="&amp;&amp;&amp;"/><filter val="_x0041_"/></filters></filterColumn>`);
    await expect(read(bytes, { limits: { maxCellTextLength: 7 } })).resolves.toBeDefined();
    await expect(read(bytes, { limits: { maxCellTextLength: 6 } })).rejects.toMatchObject({ details: { limit: "maxCellTextLength" } });
  });
});

describe("autofilter criteria: conformance files built here (JSE-99)", () => {
  /** A sheet as Excel saves it: data, hidden rows, an autoFilter, and its _FilterDatabase name. */
  function excelLike(rows: string, autoFilter: string): Promise<Uint8Array> {
    return build({
      sheets: [`<dimension ref="A1:C8"/><sheetViews><sheetView workbookViewId="0"/></sheetViews><sheetFormatPr defaultRowHeight="15"/><sheetData>${rows}</sheetData>${autoFilter}<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>`],
      workbookExtra: `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Sheet1!$A$1:$C$8</definedName></definedNames>`,
    });
  }
  const row = (r: number, cells: string, hidden = false) => `<row r="${r}" spans="1:3"${hidden ? ' hidden="1"' : ""}>${cells}</row>`;
  const s = (ref: string, t: string) => `<c r="${ref}" t="inlineStr"><is><t>${t}</t></is></c>`;
  const n = (ref: string, v: number) => `<c r="${ref}"><v>${v}</v></c>`;
  const ROWS = [row(1, s("A1", "City") + s("B1", "Date") + s("C1", "Amount"))]
    .concat([2, 3, 4, 5, 6, 7, 8].map((r) => row(r, (r === 5 ? "" : s(`A${r}`, ["Berlin", "Paris", "Rome", "", "Oslo", "Paris", "Wien"][r - 2]!)) + n(`B${r}`, 45290 + r * 40) + n(`C${r}`, r * 7), r % 3 === 0)))
    .join("");

  it("a value list with blanks and date groups", async () => {
    const bytes = await excelLike(
      ROWS,
      `<autoFilter ref="A1:C8"><filterColumn colId="0"><filters blank="1"><filter val="Berlin"/><filter val="Paris"/></filters></filterColumn><filterColumn colId="1"><filters><dateGroupItem year="2024" month="3" dateTimeGrouping="month"/><dateGroupItem year="2025" dateTimeGrouping="year"/><dateGroupItem year="2024" month="1" day="15" dateTimeGrouping="day"/></filters></filterColumn></autoFilter>`,
    );
    const { workbook, warnings } = await read(bytes);
    const sheet = workbook.sheets[0]!;
    expect(warnings).toEqual([]);
    expect(sheet.autoFilter).toBe("A1:C8");
    expect(sheet.autoFilterState).toEqual({
      columns: [
        { col: 0, kind: "values", values: ["Berlin", "Paris"], blanks: true },
        { col: 1, kind: "values", values: [], blanks: false, dates: [{ year: 2024, month: 3 }, { year: 2025 }, { year: 2024, month: 1, day: 15 }] },
      ],
    });
    expect(sheet.rowProps?.[2]).toEqual({ hidden: true });
  });

  it("custom filters with one and with two conditions", async () => {
    const bytes = await excelLike(
      ROWS,
      `<autoFilter ref="A1:C8"><filterColumn colId="0"><customFilters><customFilter operator="notEqual" val="*a*"/></customFilters></filterColumn><filterColumn colId="2"><customFilters and="1"><customFilter operator="greaterThanOrEqual" val="14"/><customFilter operator="lessThanOrEqual" val="49"/></customFilters></filterColumn></autoFilter>`,
    );
    const sheet = (await read(bytes)).workbook.sheets[0]!;
    expect(sheet.autoFilterState).toEqual({
      columns: [
        { col: 0, kind: "custom", and: false, conditions: [{ operator: "notEqual", value: "*a*" }] },
        { col: 2, kind: "custom", and: true, conditions: [{ operator: "greaterThanOrEqual", value: "14" }, { operator: "lessThanOrEqual", value: "49" }] },
      ],
    });
  });

  it("top 10, a dynamic filter and a sort state", async () => {
    const bytes = await excelLike(
      ROWS,
      `<autoFilter ref="A1:C8"><filterColumn colId="1"><dynamicFilter type="thisYear" val="45292" valIso="2024-01-01T00:00:00" maxVal="45658" maxValIso="2025-01-01T00:00:00"/></filterColumn><filterColumn colId="2"><top10 percent="1" val="50" filterVal="35"/></filterColumn><sortState ref="A2:C8"><sortCondition descending="1" ref="C2:C8"/><sortCondition ref="A2:A8"/></sortState></autoFilter>`,
    );
    const sheet = (await read(bytes)).workbook.sheets[0]!;
    expect(sheet.autoFilterState).toEqual({
      columns: [
        { col: 1, kind: "dynamic", type: "thisYear" },
        { col: 2, kind: "top10", top: true, percent: true, value: 50 },
      ],
      sort: [
        { col: 2, descending: true },
        { col: 0, descending: false },
      ],
    });
  });
});
