/// <reference types="node" />
// JSE-63: the worker client posts its result with structured clone, which copies a string once
// per reference: 1,000 cells sharing one 1 Mi string serialized to 1.05 GB. Those repeats are
// charged when the worker-side read takes them, so the call is refused before anything is
// posted. What the copy adds on its own is charged too: the keys of every row object of an
// importDataset result, (rows - 1) x the keys' length past 256 characters, before posting.
import { afterEach, describe, expect, it } from "vitest";
import { LimitError } from "../../src/errors";
import { importDataset } from "../../src/import";
import { read } from "../../src/read";
import { createWorkerClient, exposeWorker, type WorkerLike } from "../../src/worker";
import { build } from "../read/build";

const MI = 1_048_576;

const ports: Array<{ close(): void }> = [];
afterEach(() => {
  for (const p of ports.splice(0)) p.close();
});

/** A client and a worker over a MessageChannel; `posted` records what the worker side posts. */
function pair(): { client: ReturnType<typeof createWorkerClient>; posted: Array<Record<string, unknown>> } {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1, port2);
  const posted: Array<Record<string, unknown>> = [];
  const worker: WorkerLike = {
    postMessage: (m, t) => port1.postMessage(m, (t ?? []) as never),
    addEventListener: (type, l) => (port1 as unknown as { addEventListener(t: string, l: unknown): void }).addEventListener(type, l),
    terminate: () => port1.close(),
  };
  const side = {
    postMessage: (m: unknown, t?: unknown[]) => {
      posted.push(m as Record<string, unknown>);
      port2.postMessage(m, (t ?? []) as never);
    },
    addEventListener: (type: "message", l: (event: { data: unknown }) => void) => (port2 as unknown as { addEventListener(t: string, l: unknown): void }).addEventListener(type, l),
  };
  exposeWorker(side);
  port1.start();
  port2.start();
  return { client: createWorkerClient(worker), posted };
}

function sharedColumn(k: number, text: string): Promise<Uint8Array> {
  const rows: string[] = [];
  for (let r = 1; r <= k; r++) rows.push(`<row r="${r}"><c r="A${r}" t="s"><v>0</v></c></row>`);
  return build({ sheets: [`<sheetData>${rows.join("")}</sheetData>`], sharedStrings: [text] });
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

describe("worker client: maxTotalTextLength (JSE-63)", () => {
  it("1,000 cells sharing one 1 Mi string: read refuses at the defaults (the read's charge), and no result is posted", { timeout: 60_000 }, async () => {
    const { client, posted } = pair();
    const err = await rejection(client.read(await sharedColumn(1000, "S".repeat(MI))));
    expect(err).toBeInstanceOf(LimitError);
    expect(err).toMatchObject({ code: "LIMIT_EXCEEDED", details: { limit: "maxTotalTextLength", max: 256 * MI } });
    expect(posted.some((m) => "result" in m)).toBe(false);
  });

  it("shared formula text is charged by the worker-side read, shifted or by reference, and no result is posted (JSE-91)", { timeout: 120_000 }, async () => {
    // 2.7.0: 50,000 cells sharing one 8,000-character formula without relative references were one
    // string in the worker and a 402 MB message; with relative references every cell had its own copy.
    for (const term of ["$C$1", "C1"]) {
      const f = `B1${`+${term}`.repeat(Math.floor(8187 / (term.length + 1)))}`;
      const rows: string[] = [`<row r="1"><c r="A1"><f t="shared" ref="A1:A40001" si="0">${f}</f><v>1</v></c></row>`];
      for (let r = 2; r <= 40_001; r++) rows.push(`<row r="${r}"><c r="A${r}"><f t="shared" si="0"/><v>1</v></c></row>`);
      const bytes = await build({ sheets: [`<sheetData>${rows.join("")}</sheetData>`] });
      const { client, posted } = pair();
      const err = await rejection(client.read(bytes));
      expect(err).toBeInstanceOf(LimitError);
      expect(err).toMatchObject({ code: "LIMIT_EXCEEDED", details: { limit: "maxTotalTextLength", max: 256 * MI } });
      expect(posted.some((m) => "result" in m)).toBe(false);
      // With formulas off no formula text is built, and the same file is read.
      const { client: second } = pair();
      expect((await second.read(bytes, { formulas: false })).workbook.sheets[0]!.rows).toHaveLength(40_001);
    }
  });

  it("read: nothing is charged beyond the read, so the worker returns what the main thread returns", { timeout: 60_000 }, async () => {
    // 150 cells sharing 1 Mi: the read charges 149 Mi.
    const bytes = await sharedColumn(150, "S".repeat(MI));
    const { client } = pair();
    expect(await client.read(bytes)).toEqual(await read(bytes));
  });

  it("parseCsv: nothing is charged and nothing is walked (4,000 distinct fields of 17,000 characters)", { timeout: 60_000 }, async () => {
    const fields = Array.from({ length: 4000 }, (_, i) => `${i}`.padStart(17_000, "x"));
    const csv = `h\n${fields.join("\n")}\n`;
    const { client } = pair();
    const t0 = performance.now();
    const r = await client.parseCsv(csv, { maxTotalTextLength: 1, maxCellTextLength: 20_000 });
    expect(r.rows).toHaveLength(4001);
    // Review: the value walk took 22 s on this input. A generous bound for a loaded machine.
    expect(performance.now() - t0).toBeLessThan(10_000);
    // Equal fields are not repeats either: each is its own string in the result and in the copy.
    expect((await client.parseCsv(`h\n${"same\n".repeat(1000)}`, { maxTotalTextLength: 1 })).rows).toHaveLength(1001);
  });

  it("parseCsv: the option is validated", async () => {
    const { client } = pair();
    await expect(client.parseCsv("a", { maxTotalTextLength: 0 })).rejects.toBeInstanceOf(TypeError);
  });

  it("importDataset: per row object after the first, each key's length past 256 characters is charged before posting", async () => {
    const n = 40;
    const csv = `${"k".repeat(300)},de\n${Array.from({ length: n }, (_, i) => `${i},${i}`).join("\n")}\n`;
    const charge = (n - 1) * (300 - 256);
    // The main thread charges nothing for these keys.
    await expect(importDataset(csv, { limits: { maxTotalTextLength: 1 } })).resolves.toBeDefined();
    const { client } = pair();
    const at = await client.importDataset(csv, { limits: { maxTotalTextLength: charge } });
    expect(at).toEqual(await importDataset(csv));
    const { client: c2, posted } = pair();
    const err = await rejection(c2.importDataset(csv, { limits: { maxTotalTextLength: charge - 1 } }));
    expect(err).toMatchObject({ code: "LIMIT_EXCEEDED", details: { limit: "maxTotalTextLength", value: charge, max: charge - 1 } });
    expect(posted.some((m) => "result" in m)).toBe(false);
  });

  it("importDataset: ordinary keys are not charged (20 titles of 28 characters over 5,000 rows, budget 1)", { timeout: 60_000 }, async () => {
    // A smaller stand-in for 20 x 500,000: the charge is 0 at any row count, so the budget of 1 proves it.
    const titles = Array.from({ length: 20 }, (_, i) => `Measurement column number ${String(i).padStart(2, "0")}`);
    expect(titles.every((t) => t.length === 28)).toBe(true);
    const row = Array.from({ length: 20 }, (_, i) => String(i)).join(",");
    const csv = `${titles.join(",")}\n${`${row}\n`.repeat(5000)}`;
    const { client } = pair();
    const r = await client.importDataset(csv, { types: "none", limits: { maxTotalTextLength: 1 } });
    expect(r.data).toHaveLength(5000);
  });

  it("importDataset: a survey export (50 questions of 500 characters, 50,000 rows) is refused in the worker, not on the main thread", { timeout: 300_000 }, async () => {
    const titles = Array.from({ length: 50 }, (_, i) => `Q${i} ${"How satisfied were you with this part of the service? ".repeat(10).slice(0, 495)}`);
    const row = Array.from({ length: 50 }, (_, i) => String(i % 5)).join(",");
    const csv = `${titles.join(",")}\n${`${row}\n`.repeat(50_000)}`;
    const keyLength = titles.reduce((n, t) => n + Math.max(0, t.length - 256), 0);
    const { client, posted } = pair();
    const err = await rejection(client.importDataset(csv, { types: "none" }));
    // One charge for all rows: 49,999 x the keys' length past 256.
    expect(err).toMatchObject({ code: "LIMIT_EXCEEDED", details: { limit: "maxTotalTextLength", value: 49_999 * keyLength, max: 256 * MI } });
    expect(posted.some((m) => "result" in m)).toBe(false);
  });
});
