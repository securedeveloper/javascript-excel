/**
 * Shared strings (xl/sharedStrings.xml) and inline strings (<is>). Internal.
 *
 * `<si>`/`<is>` hold either one `<t>` (plain text) or `<r>` runs with optional
 * `<rPr>` fonts. Phonetic runs (`<rPh>`) are not part of the cell text and are
 * skipped. Text is ST_Xstring: `_xHHHH_` escapes are decoded.
 */

import { LimitError } from "../../errors";
import type { RichText, RichTextRun } from "../../model";
import { FontBuilder } from "./styles";
import type { XmlAttrs, XmlControl, XmlHandler } from "./xml-reader";

/** Decodes ST_Xstring `_xHHHH_` escapes (`_x005F_` is a literal underscore). */
export function decodeXstring(s: string): string {
  if (s.indexOf("_x") === -1) return s;
  return s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * The length a text will have once `decodeXstring` has run on it, counted
 * chunk by chunk as the text streams in (JSE-58), so a cell's text can be
 * refused before it is held whole. `committed` never exceeds the final
 * length: up to six trailing characters that may start an escape are held
 * back until the next chunk or `end()`. With `decode` false the text is
 * counted as it is (`<v>` of number, date, error and boolean cells).
 */
export class XstringLength {
  /** Characters known so far. */
  committed = 0;
  private tail = "";

  constructor(private readonly decode: boolean = true) {}

  add(chunk: string): void {
    if (!this.decode) {
      this.committed += chunk.length;
      return;
    }
    const s = this.tail.length ? this.tail + chunk : chunk;
    const n = s.length;
    // Scan as decodeXstring's /_x([0-9A-Fa-f]{4})_/g does: leftmost match, then on after it.
    let i = 0;
    let escapes = 0;
    for (let j = s.indexOf("_x"); j !== -1 && j + 7 <= n; j = s.indexOf("_x", i)) {
      if (isHex(s.charCodeAt(j + 2)) && isHex(s.charCodeAt(j + 3)) && isHex(s.charCodeAt(j + 4)) && isHex(s.charCodeAt(j + 5)) && s.charCodeAt(j + 6) === 95) {
        escapes++;
        i = j + 7;
      } else i = j + 1;
    }
    // Everything before `cut` is settled: an escape starting at or after it may still be completed by the next chunk.
    const cut = Math.max(i, n - 6);
    this.committed += cut - 6 * escapes;
    this.tail = cut < n ? s.slice(cut) : "";
  }

  /** Settles the held-back characters and returns the final length. */
  end(): number {
    this.committed += this.tail.length;
    this.tail = "";
    return this.committed;
  }
}

function isHex(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

/** The LimitError for a cell's text over maxCellTextLength; `value` is max + 1, "more than max" (JSE-58). */
export function cellTextTooLong(max: number, details: Record<string, unknown> = {}): LimitError {
  const where = typeof details["ref"] === "string" && details["ref"] !== "" ? `Cell ${details["ref"] as string}: its` : "A cell's";
  return new LimitError("LIMIT_EXCEEDED", `${where} text is longer than maxCellTextLength (${max}) characters.`, {
    details: { limit: "maxCellTextLength", value: max + 1, max, ...details },
  });
}

/**
 * Counts text the reader keeps outside cells (header and footer text, a
 * defined name's formula, a document property's value) against
 * maxCellTextLength as it streams in, so it is refused before it is held
 * whole (JSE-58 review). This text is kept as written, so it is counted as
 * written. `what` names it in the error message.
 */
export class TextBudget {
  private n = 0;

  constructor(
    private readonly max: number,
    private readonly what: string,
  ) {}

  add(s: string): void {
    this.n += s.length;
    if (this.n > this.max) {
      throw new LimitError("LIMIT_EXCEEDED", `${this.what} is longer than maxCellTextLength (${this.max}) characters.`, {
        details: { limit: "maxCellTextLength", value: this.max + 1, max: this.max },
      });
    }
  }
}

/**
 * Collects one string item (<si> or <is>). Feed it the events between the
 * item's open and close; `value()` gives the string or rich text.
 */
export class StringItem {
  /**
   * @param charge Counts each run after the first against the read's maxItems budget (JSE-52).
   * @param max maxCellTextLength: the item's text (all runs together, after decoding) may not be
   *   longer; checked as the text arrives, so a longer item is refused before it is held whole (JSE-58).
   * @param details Extra `details` for the LimitError (a sheet cell's `ref`).
   */
  constructor(
    private readonly charge: (n: number) => void = () => {},
    private readonly max: number = Infinity,
    private readonly details: Record<string, unknown> = {},
  ) {}

  /** Decoded length of the plain text and of the current run; finished runs are in `runsLength`. */
  private plainLength = new XstringLength();
  private runLength = new XstringLength();
  private runsLength = 0;

  private runs: RichTextRun[] = [];
  private plain = "";
  private hasRuns = false;
  private inT = false;
  private inRun = false;
  private inRPh = 0;
  private runText = "";
  private font: FontBuilder | undefined;
  private inRPr = false;

  open(name: string, a: XmlAttrs): void {
    if (this.inRPh > 0) {
      this.inRPh++;
      return;
    }
    switch (name) {
      case "rPh":
        this.inRPh = 1;
        return;
      case "r":
        this.inRun = true;
        this.hasRuns = true;
        this.runText = "";
        this.runLength = new XstringLength();
        this.font = undefined;
        return;
      case "rPr":
        this.inRPr = true;
        this.font = new FontBuilder();
        return;
      case "t":
        this.inT = true;
        return;
      default:
        if (this.inRPr) this.font?.child(name, a);
    }
  }

  close(name: string): void {
    if (this.inRPh > 0) {
      this.inRPh--;
      return;
    }
    switch (name) {
      case "t":
        this.inT = false;
        return;
      case "rPr":
        this.inRPr = false;
        return;
      case "r": {
        this.runsLength += this.runLength.end();
        this.check(0);
        if (this.runs.length > 0) this.charge(1);
        const run: RichTextRun = { text: decodeXstring(this.runText) };
        if (this.font && Object.keys(this.font.font).length) run.font = this.font.font;
        this.runs.push(run);
        this.inRun = false;
        return;
      }
      default:
        return;
    }
  }

  text(s: string): void {
    if (!this.inT || this.inRPh > 0) return;
    if (this.inRun) {
      this.runLength.add(s);
      this.check(this.runLength.committed);
      this.runText += s;
    } else {
      this.plainLength.add(s);
      this.check(0);
      this.plain += s;
    }
  }

  /** Throws once the text known so far (`current`: the open run's) is longer than max. */
  private check(current: number): void {
    if (this.plainLength.committed + this.runsLength + current > this.max) throw cellTextTooLong(this.max, this.details);
  }

  value(mode: "runs" | "plain"): string | RichText {
    this.plainLength.end();
    this.check(0);
    if (!this.hasRuns) return decodeXstring(this.plain);
    if (mode === "plain") return this.runs.map((r) => r.text).join("");
    return { richText: this.runs };
  }
}

/** Handler for sharedStrings.xml. */
export class SharedStringsParser implements XmlHandler {
  readonly strings: Array<string | RichText> = [];
  /** Items decoded so far; with `keep` false, the only record of them (inspect, JSE-71). */
  count = 0;
  private item: StringItem | undefined;
  private depth = 0;
  private control: XmlControl | undefined;

  /**
   * `stopAfter`: decode only the first `stopAfter` items, then jump to the
   * end of the part without tokenizing the rest (previews, ReadOptions.maxRows).
   */
  constructor(
    private readonly mode: "runs" | "plain",
    private readonly max: number,
    private readonly stopAfter: number = Infinity,
    private readonly charge: (n: number) => void = () => {},
    /** maxCellTextLength (JSE-58). */
    private readonly maxText: number = Infinity,
    /** false: decode and check every item, but keep none of them, only `count` (inspect, JSE-71). */
    private readonly keep: boolean = true,
  ) {}

  attach(control: XmlControl): void {
    this.control = control;
    if (this.stopAfter <= 0) this.stopped = true;
  }

  /** True once stopAfter items were decoded and the rest of the part is skipped. */
  stopped = false;

  private push(item: string | RichText): void {
    if (this.keep) this.strings.push(item);
    this.count++;
    if (this.count >= this.stopAfter && !this.stopped && this.control) {
      this.stopped = true;
      this.control.skipToEndOf(1);
    }
  }

  open(name: string, a: XmlAttrs, empty: boolean): void {
    if (this.stopped && !this.item && name === "si") {
      // stopAfter 0: nothing is needed; skip the whole table.
      if (!empty) this.control?.skipToEndOf(1);
      return;
    }
    if (this.item) {
      if (!empty) this.depth++;
      this.item.open(name, a);
      if (empty) this.item.close(name);
      return;
    }
    if (name === "si") {
      if (this.count >= this.max) {
        throw new LimitError("LIMIT_EXCEEDED", `More than maxSharedStrings (${this.max}) shared strings.`, {
          details: { limit: "maxSharedStrings", value: this.count + 1, max: this.max },
        });
      }
      if (empty) this.push("");
      else {
        this.item = new StringItem(this.charge, this.maxText);
        this.depth = 0;
      }
    }
  }

  close(name: string): void {
    if (!this.item) return;
    if (this.depth === 0 && name === "si") {
      const value = this.item.value(this.mode);
      this.item = undefined;
      this.push(value);
      return;
    }
    this.depth--;
    this.item.close(name);
  }

  text(s: string): void {
    this.item?.text(s);
  }
}
