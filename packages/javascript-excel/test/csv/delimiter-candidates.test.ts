import { describe, expect, it } from "vitest";
import { parseCsv, readCsv } from "../../src/csv";

const DE = [";", ",", "\t"];

describe("delimiterCandidates", () => {
  it("a one-column file with decimal commas is not split on the comma", () => {
    const r = parseCsv("Betrag\n1,5\n2,5", { delimiterCandidates: DE });
    expect(r.delimiter).toBe(";");
    expect(r.rows).toEqual([["Betrag"], ["1,5"], ["2,5"]]);
    expect(r.warnings).toEqual([]);
  });

  it("evidence beats order: a real comma file still gives ','", () => {
    expect(parseCsv("a,b,c", { delimiterCandidates: DE }).delimiter).toBe(",");
    const r = parseCsv("a,b,c\n1,2,3\n4,5,6\n", { delimiterCandidates: DE });
    expect(r.delimiter).toBe(",");
    expect(r.rows).toEqual([["a", "b", "c"], ["1", "2", "3"], ["4", "5", "6"]]);
  });

  it("a semicolon file with decimal commas gives ';'", () => {
    const r = parseCsv("Datum;Betrag\n01.01.;1,5\n02.01.;2,5\n", { delimiterCandidates: DE });
    expect(r.delimiter).toBe(";");
    expect(r.rows[1]).toEqual(["01.01.", "1,5"]);
  });

  it("mixed lines: an equal score goes to the first listed candidate", () => {
    // Both ';' and ',' split every record into two fields.
    expect(parseCsv("a;b,c\n1;2,3\n", { delimiterCandidates: DE }).delimiter).toBe(";");
    expect(parseCsv("a;b,c\n1;2,3\n", { delimiterCandidates: [",", ";"] }).delimiter).toBe(",");
    // ';' keeps the first record's width on every record; ',' does not split the first record.
    expect(parseCsv("a;b;c\n1,5;2;3,5\n", { delimiterCandidates: [",", ";"] }).delimiter).toBe(";");
  });

  it("quoted fields containing other candidates do not count", () => {
    expect(parseCsv('"x,y";z\n"1,5";2\n', { delimiterCandidates: [",", ";"] }).delimiter).toBe(";");
    expect(parseCsv('"a;b",c\n"1;2",3\n', { delimiterCandidates: DE }).delimiter).toBe(",");
  });

  it("a header-only file", () => {
    expect(parseCsv("Name;Betrag\n", { delimiterCandidates: [",", ";"] }).delimiter).toBe(";");
    expect(parseCsv("Betrag\n", { delimiterCandidates: DE })).toMatchObject({ delimiter: ";", rows: [["Betrag"]] });
  });

  it("an empty file gives the first candidate", () => {
    expect(parseCsv("", { delimiterCandidates: DE })).toMatchObject({ delimiter: ";", rows: [] });
    expect(parseCsv("﻿", { delimiterCandidates: ["\t"] })).toMatchObject({ delimiter: "\t", rows: [] });
  });

  it("only the listed candidates are considered", () => {
    expect(parseCsv("a|b|c\n1|2|3\n", { delimiterCandidates: DE })).toMatchObject({ delimiter: ";", rows: [["a|b|c"], ["1|2|3"]] });
    // Any single character may be a candidate.
    expect(parseCsv("a^b\n1^2\n", { delimiterCandidates: [",", "^"] }).delimiter).toBe("^");
  });

  it("is ignored with an explicit delimiter (but still validated)", () => {
    expect(parseCsv("a;b,c", { delimiter: ",", delimiterCandidates: DE })).toMatchObject({ delimiter: ",", rows: [["a;b", "c"]] });
    expect(() => parseCsv("a", { delimiter: ",", delimiterCandidates: [] })).toThrow(TypeError);
  });

  it("without the option, detection is unchanged", () => {
    expect(parseCsv("Betrag\n1,5\n2,5").delimiter).toBe(",");
    expect(parseCsv("a|b\n1|2\n").delimiter).toBe("|");
    expect(parseCsv("a;b,c\n1;2,3\n").delimiter).toBe(",");
    expect(parseCsv("").delimiter).toBe(",");
    expect(parseCsv("a", { delimiterCandidates: undefined }).delimiter).toBe(",");
  });

  it("the first record decides: a title line above the header is taken as the header", () => {
    // No candidate splits "Report", so there is no evidence and the first candidate wins.
    expect(parseCsv("Report\na;b\n1;2\n", { delimiterCandidates: [",", ";"] }).delimiter).toBe(",");
    expect(parseCsv("Report\na;b\n1;2\n", { delimiterCandidates: [";", ","] }).delimiter).toBe(";");
  });

  it("rejects a sparse list with a clear TypeError", () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [, ";"] as unknown as string[];
    expect(() => parseCsv("a", { delimiterCandidates: sparse })).toThrow(/delimiterCandidates\[0\]/);
  });

  it("rejects invalid candidate lists with TypeError", () => {
    const bad: unknown[] = [[], [",,"], [""], ["\n"], ["\r"], ['"'], [";", ";"], [",", 1], ";", null];
    for (const c of bad) {
      expect(() => parseCsv("a", { delimiterCandidates: c as string[] }), JSON.stringify(c)).toThrow(TypeError);
    }
    // The quote is whatever `quote` is set to.
    expect(() => parseCsv("a", { quote: "'", delimiterCandidates: [",", "'"] })).toThrow(TypeError);
    expect(parseCsv("a", { quote: "'", delimiterCandidates: ['"', ","] }).delimiter).toBe('"');
    expect(() => parseCsv("a", { delimiterCandidates: [";", ";"] })).toThrow(/duplicate/);
  });

  it("readCsv: strings and bytes behave the same", async () => {
    expect(await readCsv("Betrag\n1,5\n2,5", { delimiterCandidates: DE })).toMatchObject({ delimiter: ";", rows: [["Betrag"], ["1,5"], ["2,5"]] });
    expect(await readCsv(new TextEncoder().encode("a,b\n1,2\n"), { delimiterCandidates: DE })).toMatchObject({ delimiter: "," });
    await expect(readCsv("a", { delimiterCandidates: [] })).rejects.toThrow(TypeError);
  });
});
