/// <reference types="node" />
// JSE-63: the worker client posts its result with structured clone, which copies a string once
// per reference: 1,000 cells sharing one 1 Mi string serialized to 1.05 GB. The worker charges
// each repeated string value of the result against the call's maxTotalTextLength budget (the
// same budget the worker-side read used) before it posts, so the copy is never made.
import { afterEach, describe, expect, it } from "vitest";
import { LimitError } from "../../src/errors";
import { importDataset } from "../../src/import";
import { read } from "../../src/read";
import { readCsv } from "../../src/csv";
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

describe("worker client: maxTotalTextLength covers the copies it posts (JSE-63)", () => {
  it("1,000 cells sharing one 1 Mi string: read refuses at the defaults, and no result is posted", { timeout: 60_000 }, async () => {
    const { client, posted } = pair();
    const err = await rejection(client.read(await sharedColumn(1000, "S".repeat(MI))));
    expect(err).toBeInstanceOf(LimitError);
    expect(err).toMatchObject({ code: "LIMIT_EXCEEDED", details: { limit: "maxTotalTextLength", max: 256 * MI } });
    expect(posted.some((m) => "result" in m)).toBe(false);
  });

  it("the copies are charged on top of the read: a read the main thread allows can be refused in the worker", { timeout: 60_000 }, async () => {
    // 150 cells sharing 1 Mi: the read charges 149 Mi, the copies another 149 Mi.
    const bytes = await sharedColumn(150, "S".repeat(MI));
    await expect(read(bytes)).resolves.toBeDefined();
    const { client, posted } = pair();
    await expect(client.read(bytes)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", details: { limit: "maxTotalTextLength" } });
    expect(posted.some((m) => "result" in m)).toBe(false);
    // Turned off: the same result as on the main thread.
    const off = { limits: { maxTotalTextLength: Number.POSITIVE_INFINITY } };
    const { client: c2 } = pair();
    expect(await c2.read(bytes, off)).toEqual(await read(bytes, off));
  });

  it("parseCsv: each repeated field value of length L is charged once per copy after the first", async () => {
    const L = 500;
    const k = 7;
    const v = "v".repeat(L);
    const csv = `h\n${`${v}\n`.repeat(k)}`;
    await expect(readCsv(csv, { maxTotalTextLength: 1 })).resolves.toBeDefined();
    const { client } = pair();
    expect((await client.parseCsv(csv, { maxTotalTextLength: (k - 1) * L })).rows).toHaveLength(k + 1);
    const err = await rejection(client.parseCsv(csv, { maxTotalTextLength: (k - 1) * L - 1 }));
    expect(err).toMatchObject({ code: "LIMIT_EXCEEDED", details: { limit: "maxTotalTextLength", value: (k - 1) * L, max: (k - 1) * L - 1 } });
  });

  it("parseCsv: the option is validated", async () => {
    const { client } = pair();
    await expect(client.parseCsv("a", { maxTotalTextLength: 0 })).rejects.toBeInstanceOf(TypeError);
  });

  it("importDataset: the keys charged in the worker and the copies of the result share one budget", async () => {
    const L = 10_000;
    const n = 50;
    const key = "k".repeat(L);
    const csv = `${key}\n${Array.from({ length: n }, (_, i) => `${i}`).join("\n")}\n`;
    // The dataset charges (n - 1) * (L - 256) for the long key; the posted columns repeat it at least once more (title and key).
    const max = (n - 1) * (L - 256) + L / 2;
    const options = { limits: { maxTotalTextLength: max } };
    await expect(importDataset(csv, options)).resolves.toBeDefined();
    const { client } = pair();
    await expect(client.importDataset(csv, options)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", details: { limit: "maxTotalTextLength", max } });
    const { client: c2 } = pair();
    const off = { limits: { maxTotalTextLength: Number.POSITIVE_INFINITY } };
    expect(await c2.importDataset(csv, off)).toEqual(await importDataset(csv, off));
  });

  it("a rich-text value shared by many cells is one object, copied once: not charged per cell", async () => {
    const sst = `<si><r><t>${"a".repeat(1000)}</t></r><r><rPr><b/></rPr><t>b</t></r></si>`;
    const rows: string[] = [];
    for (let r = 1; r <= 20; r++) rows.push(`<row r="${r}"><c r="A${r}" t="s"><v>0</v></c></row>`);
    const bytes = await build({ sheets: [`<sheetData>${rows.join("")}</sheetData>`], sharedStrings: sst });
    // The read charges 19 * 1001; the copy charges the run text only once (one object).
    const max = 19 * 1001 + 999;
    await expect(read(bytes, { limits: { maxTotalTextLength: max } })).resolves.toBeDefined();
    const { client } = pair();
    const r = await client.read(bytes, { limits: { maxTotalTextLength: max } });
    expect(r).toEqual(await read(bytes, { limits: { maxTotalTextLength: max } }));
  });
});
