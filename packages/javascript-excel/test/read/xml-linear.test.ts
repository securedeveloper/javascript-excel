// JSE-43: an unfinished token (a long start tag, comment, CDATA section, PI,
// end tag, text run or reference) is scanned in linear time across chunks,
// and one token is limited by maxXmlTokenLength while it is read.
import { describe, expect, it } from "vitest";
import { XmlTokenizer, type XmlAttrs } from "../../src/internal/read/xml-reader";
import { DEFAULT_READ_LIMITS, read } from "../../src/read";
import { build } from "./build";

type Ev = ["open", string, Array<[string, string]>, boolean] | ["close", string] | ["text", string];
interface Outcome {
  events: Ev[];
  error?: { name: string; code: string | undefined; message: string; limit?: unknown; value?: unknown; max?: unknown };
  work: number;
}

/** Feeds `parts` one by one, then ends. Adjacent text pieces are merged (the handler contract allows any split). */
function run(parts: readonly string[], maxToken?: number, skipAt?: string): Outcome {
  const events: Ev[] = [];
  let text = "";
  const flush = () => {
    if (text) events.push(["text", text]);
    text = "";
  };
  const tok = new XmlTokenizer(
    {
      open: (n: string, a: XmlAttrs, e: boolean) => {
        flush();
        events.push(["open", n, [...a.entries()], e]);
        if (n === skipAt && !e) tok.skipToEndOf(tok.depth());
      },
      close: (n: string) => {
        flush();
        events.push(["close", n]);
      },
      text: (t: string) => {
        text += t;
      },
    },
    64,
    maxToken,
  );
  try {
    for (const p of parts) tok.feed(p);
    tok.end();
  } catch (e) {
    flush();
    const x = e as { name: string; code?: string; message: string; details?: Record<string, unknown> };
    const error: NonNullable<Outcome["error"]> = { name: x.name, code: x.code, message: x.message };
    if (x.details?.["limit"] !== undefined) {
      error.limit = x.details["limit"];
      error.value = x.details["value"];
      error.max = x.details["max"];
    }
    return { events, error, work: tok.work };
  }
  flush();
  return { events, work: tok.work };
}

/**
 * What must not depend on the chunking: the events and the error. Only text
 * of the run that fails may or may not have been passed on before the error,
 * as in 2.0.0 (text is streamed), so a trailing text event is left out when
 * there is an error.
 */
function view(o: Outcome): { events: Ev[]; error?: NonNullable<Outcome["error"]> } {
  if (!o.error) return { events: o.events };
  const events = o.events.at(-1)?.[0] === "text" ? o.events.slice(0, -1) : o.events;
  return { events, error: o.error };
}

function chunks(s: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}

/** Deterministic PRNG (mulberry32). */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const N = 4 * 1024 * 1024;
const fill = (unit: string) => unit.repeat(Math.floor(N / unit.length));

// Each document is well formed and holds one token of about 4 MiB.
const LONG: Array<[string, string]> = [
  ["start tag (one attribute value)", `<r><c v="${fill("ab")}"/></r>`],
  ["start tag ('>' and the other quote inside values)", `<r><c v="${fill("a>b'")}" w='${fill('>"')}'/></r>`],
  ["start tag (many attributes)", `<r><c ${Array.from({ length: N / 16 }, (_, i) => `a${i}="1"`).join(" ")}/></r>`],
  ["comment", `<r><!--${fill("a-b->c-")}--></r>`],
  ["CDATA section", `<r><![CDATA[${fill("a]]b]>")}]]></r>`],
  ["processing instruction", `<?pi ${fill("a?b>")}?><r/>`],
  ["XML declaration", `<?xml version="1.0"${fill(" ")}?><r/>`],
  ["end tag", `<r></r${fill(" ")}>`],
  ["text run", `<r>${fill("text ")}</r>`],
  ["text with references", `<r>${fill("a&amp;b&#x41;")}</r>`],
];

describe("XML tokenizer: linear work on one long token (JSE-43)", () => {
  it.each(LONG)("%s: work stays within a small constant factor of the input, fed whole or in 4 KiB chunks", (_name, xml) => {
    const whole = run([xml], 64 * N);
    expect(whole.error).toBeUndefined();
    const split = run(chunks(xml, 4096), 64 * N);
    expect(split.error).toBeUndefined();
    expect(split.events).toEqual(whole.events);
    expect(whole.work).toBeLessThanOrEqual(4 * xml.length);
    expect(split.work).toBeLessThanOrEqual(4 * xml.length);
  });

  it("an unterminated reference in a long text run is refused without rescanning the run", () => {
    const xml = `<r>&${fill("a")}`;
    const r = run(chunks(xml, 4096), 64 * N);
    expect(r.error).toMatchObject({ code: "XML_MALFORMED" });
    expect(r.work).toBeLessThanOrEqual(4 * xml.length);
    expect(run([xml]).error).toEqual(r.error);
  });

  it("an unterminated long token fed in 1 KiB chunks costs linear work until the limit stops it", () => {
    for (const head of ['<r><c v="', "<r><!--", "<r><![CDATA[", "<?pi ", "<r></r"]) {
      const xml = head + fill("x");
      const r = run(chunks(xml, 1024), 2 * N);
      expect(r.error, head).toMatchObject({ code: "XML_MALFORMED" });
      expect(r.work, head).toBeLessThanOrEqual(4 * xml.length);
    }
  });
});

// One document with every token kind, with '>' and quotes inside attribute
// values, '--' and '->' in a comment, ']]' in CDATA, '?' and '>' in a PI,
// references and CR LF near each other.
const DOC =
  '<?xml version="1.0" encoding="UTF-8"?>\r\n<!-- c -- -> - --><?pi a?b>c ?>' +
  "<x:root xmlns:x=\"u\" a=\"1>2\" b='q\"&amp;>' c = \"&#x3E;&lt;\t\">" +
  '<x:row r="1"><x:c r="A1"><x:v>12</x:v></x:c><empty a=\'>\'/></x:row>' +
  "<t>a &amp; b &#x1F600; &#65;\r\nline\r</t><![CDATA[<raw> ]] ]> & stuff]]>tail&gt;<?pi ignored?></x:c2></x:root >\r\n";
const DOC_OK = DOC.replace("</x:c2>", "");

const BAD = [
  DOC_OK.replace("a &amp; b", "a &amp b"),
  DOC_OK.replace("<x:v>12", "<x:v>1<2"),
  DOC_OK.replace('a="1>2"', 'a="1<2"'),
  DOC_OK.replace(" ignored?>", " ignored"),
  DOC_OK.replace("--><?pi", "-- <?pi"),
  DOC_OK.replace("]]>tail", "]] tail"),
  DOC_OK.replace("</x:root >", "</x:root"),
  DOC_OK.replace("<?pi a?b>c ?>", "<!DOCTYPE x>"),
  DOC_OK.replace("<?pi a?b>c ?>", "<!ELEMENT x>"),
  DOC_OK.replace("<x:v>12", "<x:v>&#xD800;"),
  DOC_OK.replace("<x:v>12", "<x:v>&abcdefghijklmnop;"),
  DOC, // </x:c2> does not match
];

describe("XML tokenizer: every chunk boundary gives the same result (JSE-43)", () => {
  const cases: Array<[string, string]> = [["well-formed", DOC_OK], ...BAD.map((d, i): [string, string] => [`malformed #${i}`, d])];

  it.each(cases)("%s: split at every offset", (_name, xml) => {
    const ref = run([xml]);
    if (_name === "well-formed") expect(ref.error).toBeUndefined();
    else expect(ref.error).toBeDefined();
    for (let k = 0; k <= xml.length; k++) {
      const r = run([xml.slice(0, k), xml.slice(k)]);
      expect({ k, ...view(r) }).toEqual({ k, ...view(ref) });
    }
  });

  it.each(cases)("%s: fed n characters at a time, every n", (_name, xml) => {
    const ref = run([xml]);
    for (let n = 1; n <= xml.length; n++) {
      const r = run(chunks(xml, n));
      expect({ n, ...view(r) }).toEqual({ n, ...view(ref) });
    }
  });

  it("random splits into 2 to 12 pieces (fixed seed)", () => {
    const rnd = prng(43);
    for (const xml of [DOC_OK, ...BAD]) {
      const ref = run([xml]);
      for (let round = 0; round < 300; round++) {
        const cuts = Array.from({ length: 1 + Math.floor(rnd() * 11) }, () => Math.floor(rnd() * (xml.length + 1))).sort((a, b) => a - b);
        const parts: string[] = [];
        let last = 0;
        for (const c of cuts) {
          parts.push(xml.slice(last, c));
          last = c;
        }
        parts.push(xml.slice(last));
        const r = run(parts);
        expect({ cuts, ...view(r) }).toEqual({ cuts, ...view(ref) });
      }
    }
  });

  it("the token limit trips at the same token, whatever the chunking", () => {
    for (const max of [5, 9, 12, 20, 38, 39, 45, 60, 80]) {
      const ref = run([DOC_OK], max);
      for (let k = 0; k <= DOC_OK.length; k++) {
        const r = run([DOC_OK.slice(0, k), DOC_OK.slice(k)], max);
        expect({ max, k, ...view(r) }).toEqual({ max, k, ...view(ref) });
      }
      for (let n = 1; n <= 16; n++) {
        const r = run(chunks(DOC_OK, n), max);
        expect({ max, n, ...view(r) }).toEqual({ max, n, ...view(ref) });
      }
    }
  });
});

describe("XML tokenizer: text before an over-long reference tail is passed on first, as in 2.0.0", () => {
  it("the minimal case from review", () => {
    const r = run([" <t >", " \n\t\n&#x10FFFx41]]>", "</t>"]);
    expect(r.events).toEqual([["open", "t", [], false], ["text", " \n\t\n"]]);
    expect(r.error).toMatchObject({ code: "XML_MALFORMED", message: "Unterminated character or entity reference." });
  });

  it("split at every offset: the text before the '&' is passed on whenever the split falls after it", () => {
    const xml = "<t>hello world &#x10FFFx41aaaa</t>";
    const start = 3;
    const amp = xml.indexOf("&");
    const lt = xml.indexOf("</t>");
    for (let k = 0; k <= xml.length; k++) {
      const r = run([xml.slice(0, k), xml.slice(k)]);
      expect(r.error, String(k)).toMatchObject({ code: "XML_MALFORMED" });
      const text = r.events.find((e) => e[0] === "text")?.[1] ?? "";
      // The first chunk passes on its text up to the '&' (or all of it); the second fails as a whole run.
      // A first chunk that reaches the '<' after the run holds the whole run, which fails before any text.
      expect(text, String(k)).toBe(k > lt ? "" : xml.slice(start, Math.max(start, Math.min(k, amp))));
    }
  });
});

describe("XML tokenizer: skipping to an end tag is linear (JSE-43)", () => {
  // maxRows skipping: the end tag being searched for carries the element's prefix, which a file can make huge.
  const prefix = "p".repeat(512 * 1024);
  const body = `<${prefix}:row/></${prefix}:rowX><${prefix}:c>${"x</".repeat(1024 * 1024)}`;
  const xml = `<${prefix}:root><${prefix}:data>${body}</${prefix}:data ><${prefix}:after/></${prefix}:root>`;

  it("work stays within a small constant factor of the input, fed whole or in 16 KiB chunks", () => {
    const whole = run([xml], undefined, "data");
    expect(whole.error).toBeUndefined();
    const split = run(chunks(xml, 16 * 1024), undefined, "data");
    expect(split.events).toEqual(whole.events);
    expect(whole.events.map((e) => e[0] + ":" + (e[0] === "text" ? "" : e[1]))).toEqual(["open:root", "open:data", "close:data", "open:after", "close:root"]);
    expect(whole.work).toBeLessThanOrEqual(4 * xml.length);
    expect(split.work).toBeLessThanOrEqual(4 * xml.length);
  });

  it("split at every offset gives the same events", () => {
    const small = '<x:root><x:data a="1"><x:row/>t</x:dataX></x:dat <x:da</x:d></x:data\t><x:after>z</x:after></x:root>';
    const ref = run([small], undefined, "data");
    expect(ref.error).toBeUndefined();
    for (let k = 0; k <= small.length; k++) {
      expect({ k, ...view(run([small.slice(0, k), small.slice(k)], undefined, "data")) }).toEqual({ k, ...view(ref) });
    }
    for (let n = 1; n <= small.length; n++) {
      expect({ n, ...view(run(chunks(small, n), undefined, "data")) }).toEqual({ n, ...view(ref) });
    }
    const unclosed = small.slice(0, small.indexOf("</x:data\t>"));
    const bad = run([unclosed], undefined, "data");
    expect(bad.error).toMatchObject({ code: "XML_MALFORMED", message: "Element <x:data> is not closed." });
    for (let n = 1; n <= unclosed.length; n++) expect(view(run(chunks(unclosed, n), undefined, "data"))).toEqual(view(bad));
  });

  it("an unclosed skipped ancestor is the element the error names, in every chunking", () => {
    // The skip is asked for from inside a child: the element skipped is not the innermost open one.
    const doc = "<x:outer><a:inner>text<b/>";
    const errorOf = (parts: readonly string[]): unknown => {
      const tok = new XmlTokenizer(
        {
          open: (n: string) => {
            if (n === "inner") tok.skipToEndOf(1);
          },
          close: () => {},
          text: () => {},
        },
        64,
      );
      try {
        for (const part of parts) tok.feed(part);
        tok.end();
      } catch (e) {
        return { code: (e as { code?: string }).code, message: (e as Error).message };
      }
      return undefined;
    };
    const expected = { code: "XML_MALFORMED", message: "Element <x:outer> is not closed." };
    expect(errorOf([doc])).toEqual(expected);
    for (let n = 1; n <= doc.length; n++) expect({ n, error: errorOf(chunks(doc, n)) }).toEqual({ n, error: expected });
  });
});

describe("maxXmlTokenLength (JSE-43)", () => {
  const LIMIT = { name: "LimitError", code: "LIMIT_EXCEEDED", limit: "maxXmlTokenLength" };
  // Builds a document whose one token is exactly `size` characters long.
  const kinds: Array<[string, (size: number) => string]> = [
    ["start tag", (size) => `<r><c v="${"a".repeat(size - 9)}"/></r>`],
    ["end tag", (size) => `<r></r${" ".repeat(size - 4)}>`],
    ["comment", (size) => `<r><!--${"a".repeat(size - 7)}--></r>`],
    ["CDATA section", (size) => `<r><![CDATA[${"a".repeat(size - 12)}]]></r>`],
    ["processing instruction", (size) => `<?pi ${"a".repeat(size - 7)}?><r/>`],
  ];

  it.each(kinds)("%s: exactly the limit passes, one more character throws, fed whole or in small chunks", (_name, doc) => {
    const max = 1000;
    for (const size of [max, max + 1]) {
      const xml = doc(size);
      for (const parts of [[xml], chunks(xml, 7), chunks(xml, 100)]) {
        const r = run(parts, max);
        if (size === max) expect(r.error).toBeUndefined();
        else expect(r.error).toMatchObject({ ...LIMIT, max, value: max + 1 });
      }
    }
  });

  it("trips while the token is still being read, before it is buffered whole", () => {
    let fed = 0;
    const tok = new XmlTokenizer({ open: () => {}, close: () => {}, text: () => {} }, 64, 10_000);
    const piece = "a".repeat(1000);
    expect(() => {
      tok.feed('<r><c v="');
      for (;;) {
        tok.feed(piece);
        fed += piece.length;
      }
    }).toThrow(expect.objectContaining({ code: "LIMIT_EXCEEDED", details: expect.objectContaining({ limit: "maxXmlTokenLength", max: 10_000 }) }));
    expect(fed).toBeLessThan(11_000);
  });

  it("text outside CDATA is streamed and not limited", () => {
    expect(run([`<r>${"a".repeat(5000)}</r>`], 100).error).toBeUndefined();
  });

  it("defaults to 16 Mi characters", () => {
    expect(DEFAULT_READ_LIMITS.maxXmlTokenLength).toBe(16 * 1024 * 1024);
  });
});

describe("maxXmlTokenLength through read() (JSE-43)", () => {
  // Random a/b letters compress about 6:1, well under maxRatio (the shape of the original report).
  const letters = (n: number) => {
    const rnd = prng(n);
    const out: string[] = [];
    for (let i = 0; i < n; i += 65_536) {
      let s = "";
      for (let j = i; j < Math.min(n, i + 65_536); j++) s += rnd() < 0.5 ? "a" : "b";
      out.push(s);
    }
    return out.join("");
  };
  const sheet = (valueLength: number) => `<sheetData><row r="1"><c r="A1" t="inlineStr" x="${letters(valueLength)}"><is><t>v</t></is></c></row></sheetData>`;
  /** Length of the `<c ...>` start tag for a value of this length. */
  const tag = (valueLength: number) => '<c r="A1" t="inlineStr" x="">'.length + valueLength;

  it("a token just under the limit is read; one over it throws LimitError with the part name; the option raises or lowers it", async () => {
    const under = await build({ sheets: [sheet(4000)] });
    const r = await read(under, { limits: { maxXmlTokenLength: tag(4000) } });
    expect(r.workbook.sheets[0]!.rows[0]![0]!.value).toBe("v");
    await expect(read(under, { limits: { maxXmlTokenLength: tag(4000) - 1 } })).rejects.toMatchObject({
      name: "LimitError",
      code: "LIMIT_EXCEEDED",
      details: { limit: "maxXmlTokenLength", value: tag(4000), max: tag(4000) - 1, part: "xl/worksheets/sheet1.xml" },
    });
    // details.value is max + 1 whatever was buffered (here the first part read, [Content_Types].xml).
    await expect(read(under, { limits: { maxXmlTokenLength: 100 } })).rejects.toMatchObject({
      details: { limit: "maxXmlTokenLength", value: 101, max: 100, part: "[Content_Types].xml" },
    });
    // The default reads it.
    expect((await read(under)).workbook.sheets[0]!.rows[0]![0]!.value).toBe("v");
  });

  it("an attribute longer than the default is refused while it is inflated", { timeout: 60_000 }, async () => {
    const big = await build({ sheets: [sheet(DEFAULT_READ_LIMITS.maxXmlTokenLength)] });
    await expect(read(big)).rejects.toMatchObject({ name: "LimitError", details: { limit: "maxXmlTokenLength", part: "xl/worksheets/sheet1.xml" } });
    // Raising the limit reads it.
    const r = await read(big, { limits: { maxXmlTokenLength: 2 * DEFAULT_READ_LIMITS.maxXmlTokenLength } });
    expect(r.workbook.sheets[0]!.rows[0]![0]!.value).toBe("v");
  });

  // A backstop only: the work-count tests above are the proof. The bound is
  // about 50 times what an Apple-silicon laptop needs, so a slow CI machine
  // does not flake; 2.0.0 needed about 6 s for this file.
  it("an 8 MiB attribute in a workbook is read in well under the old quadratic time", { timeout: 60_000 }, async () => {
    const bytes = await build({ sheets: [sheet(8 * 1024 * 1024)] });
    const t0 = performance.now();
    const r = await read(bytes);
    expect(r.workbook.sheets[0]!.rows[0]![0]!.value).toBe("v");
    expect(performance.now() - t0).toBeLessThan(5000);
  });
});
