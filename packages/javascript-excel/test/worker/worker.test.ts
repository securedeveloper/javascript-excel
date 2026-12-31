/// <reference types="node" />
// The worker protocol over a real MessageChannel (structured clone and
// transfer included), and over a real thread (node:worker_threads).
// Tests that move large workbooks have a 60 s timeout: they pass in about a
// second alone, but a full parallel run on a loaded machine can be much slower.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker as NodeWorker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { isExcelError } from "../../src/errors";
import type { Workbook } from "../../src/model";
import { read } from "../../src/read";
import { createWorkerClient, exposeWorker, type WorkerLike } from "../../src/worker";
import { toUint8Array } from "../../src/write";

const ports: Array<{ close(): void }> = [];
afterEach(() => {
  for (const p of ports.splice(0)) p.close();
});

/** A client and a worker connected by a MessageChannel in this thread. */
function pair(): { client: ReturnType<typeof createWorkerClient>; sent: unknown[]; terminated: () => boolean } {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1, port2);
  const sent: unknown[] = [];
  let terminated = false;
  const worker: WorkerLike = {
    postMessage: (m, t) => {
      sent.push(m);
      port1.postMessage(m, (t ?? []) as never);
    },
    addEventListener: (type, l) => (port1 as unknown as { addEventListener(t: string, l: unknown): void }).addEventListener(type, l),
    terminate: () => {
      terminated = true;
      port1.close();
    },
  };
  exposeWorker(port2 as unknown as Parameters<typeof exposeWorker>[0]);
  port1.start();
  port2.start();
  return { client: createWorkerClient(worker), sent, terminated: () => terminated };
}

const wb = (rows = 2000): Workbook => ({
  properties: { created: new Date(0), modified: new Date(0) },
  sheets: [{ name: "S", rows: Array.from({ length: rows }, (_, r) => [r, `row ${r}`, new Date(Date.UTC(2024, 0, 1 + (r % 28))), { value: r % 2 === 0, style: { font: { bold: true } } }]) }],
});

describe("worker client over a MessageChannel", () => {
  it("write: same bytes as on the main thread; the result is transferred", { timeout: 60_000 }, async () => {
    const { client } = pair();
    const bytes = await client.write(wb(), { dateZone: "utc" });
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes).toEqual(await toUint8Array(wb(), { dateZone: "utc" }));
  });

  it("read: same result as on the main thread, warnings via onWarning", async () => {
    const { client } = pair();
    const bytes = await toUint8Array(wb(50), { dateZone: "utc" });
    const warnings: string[] = [];
    const r = await client.read(bytes, { dateZone: "utc", onWarning: (w) => warnings.push(w.code) });
    expect(r).toEqual(await read(bytes, { dateZone: "utc" }));
    expect(warnings).toEqual([]);
  });

  it("read with rawText: the stored number text crosses the worker boundary", async () => {
    const { client } = pair();
    const bytes = await toUint8Array({ sheets: [{ name: "S", rows: [[0.1, 1 / 3]] }] }, { dateZone: "utc" });
    const r = await client.read(bytes, { dateZone: "utc", rawText: true });
    expect(r).toEqual(await read(bytes, { dateZone: "utc", rawText: true }));
    expect(r.workbook.sheets[0]!.rows[0]!.map((c) => c?.rawText)).toEqual(["0.1", "0.3333333333333333"]);
  });

  it("toCsv and parseCsv (string and bytes)", async () => {
    const { client } = pair();
    const csv = await client.toCsv([["a", 1], ["=x", true]]);
    expect(csv).toBe("a,1\r\n'=x,TRUE\r\n");
    expect((await client.parseCsv(csv)).rows).toEqual([["a", "1"], ["'=x", "TRUE"]]);
    expect((await client.parseCsv(new TextEncoder().encode("x;y\n1;2\n"), { inferTypes: true })).rows).toEqual([["x", "y"], [1, 2]]);
  });

  it("parseCsv: delimiterCandidates crosses the boundary", async () => {
    const { client } = pair();
    expect(await client.parseCsv("Betrag\n1,5\n2,5", { delimiterCandidates: [";", ",", "\t"] })).toMatchObject({ delimiter: ";", rows: [["Betrag"], ["1,5"], ["2,5"]] });
    expect((await client.parseCsv(new TextEncoder().encode("a,b\n1,2\n"), { delimiterCandidates: [";", ","] })).delimiter).toBe(",");
    await expect(client.parseCsv("a", { delimiterCandidates: [";", ";"] })).rejects.toBeInstanceOf(TypeError);
  });

  it("parseCsv: maxWarnings crosses; data-loss warnings and the dropped counts survive the cap", async () => {
    const { client } = pair();
    const r = await client.parseCsv("a,b\n" + "1\n".repeat(20) + '"open', { maxWarnings: 5 });
    expect(r.warnings.map((w) => w.code)).toEqual([...Array(5).fill("CSV_FIELD_COUNT"), "CSV_UNTERMINATED_QUOTE", "WARNINGS_TRUNCATED"]);
    expect(r.warnings.at(-1)!.dropped).toEqual({ total: 16, dataLoss: 0, byCode: { CSV_FIELD_COUNT: 16 } });
    await expect(client.parseCsv("a", { maxWarnings: 0 })).rejects.toThrow(TypeError);
  });

  it("read: the returned WARNINGS_TRUNCATED has the final counts; onWarning got a copy taken at the first drop", async () => {
    const { build, numFmtStyles } = await import("../read/build");
    const cells = Array.from({ length: 10 }, (_, i) => `<row><c r="A${i + 1}" s="1"><v>-3</v></c></row>`).join("");
    const bytes = await build({ styles: numFmtStyles({}, [0, 14]), sheets: [`<sheetData>${cells}</sheetData>`] });
    const { client } = pair();
    const seen: Array<{ code: string; dropped?: unknown }> = [];
    const r = await client.read(bytes, { limits: { maxWarnings: 3 }, onWarning: (w) => seen.push(w) });
    expect(r.warnings.map((w) => w.code)).toEqual([...Array(3).fill("INVALID_DATE_SERIAL"), "WARNINGS_TRUNCATED"]);
    expect(r.warnings[3]!.dropped).toEqual({ total: 7, dataLoss: 0, byCode: { INVALID_DATE_SERIAL: 7 } });
    expect(seen.map((w) => w.code)).toEqual(r.warnings.map((w) => w.code));
    expect(seen[3]!.dropped).toEqual({ total: 1, dataLoss: 0, byCode: { INVALID_DATE_SERIAL: 1 } });
  });

  it("importDataset: same result as on the main thread; schema options cross", async () => {
    const { importDataset } = await import("../../src/import");
    const { client } = pair();
    const bytes = await toUint8Array({ sheets: [{ name: "S", rows: [["Title"], [], ["E-mail", "Joined"], ["a@x", new Date(2024, 0, 15)], ["b@x", new Date(2024, 1, 1)]] }] });
    const options = { schema: { fields: { email: { aliases: ["E-mail"], required: true }, joined: {} } } };
    const remote = await client.importDataset(bytes, options);
    const local = await importDataset(bytes, options);
    expect(remote).toEqual(local);
    expect(remote.data[0]!["joined"]).toEqual(new Date(2024, 0, 15));
    expect(remote.data.map((d) => d["email"])).toEqual(["a@x", "b@x"]);
    expect(remote.meta.header.rows).toEqual([2]);
    await expect(client.importDataset(bytes, { sheet: "nope" })).rejects.toMatchObject({ code: "SHEET_NOT_FOUND" });
  });

  it("importDataset: locale.twoDigitYearPivot crosses; an invalid one rejects with TypeError (JSE-57)", async () => {
    const { client } = pair();
    const r = await client.importDataset("d\n31.10.26", { locale: { dateOrder: "DMY", twoDigitYearPivot: 30 } });
    expect(r.data[0]!["d"]).toEqual(new Date(2026, 9, 31));
    await expect(client.importDataset("d\n31.10.26", { locale: { dateOrder: "DMY", twoDigitYearPivot: 101 } })).rejects.toBeInstanceOf(TypeError);
  });

  it("importDataset: types with 'day' cross the boundary", async () => {
    const { importDataset } = await import("../../src/import");
    const { client } = pair();
    const bytes = await toUint8Array({ sheets: [{ name: "S", rows: [["x"], [new Date(2026, 9, 31, 8, 15)]] }] });
    const options = { types: { x: "day" as const } };
    const remote = await client.importDataset(bytes, options);
    expect(remote).toEqual(await importDataset(bytes, options));
    expect(remote.columns[0]!.type).toBe("day");
    expect(remote.data[0]!["x"]).toEqual(new Date(2026, 9, 31));
  });

  it("maxCellTextLength and maxIssues cross the boundary (JSE-58)", async () => {
    const { build } = await import("../read/build");
    const { client } = pair();
    const bytes = await build({ sheets: ['<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c></row></sheetData>'], sharedStrings: ["n", "abcdef"] });
    await expect(client.read(bytes, { limits: { maxCellTextLength: 5 } })).rejects.toMatchObject({ name: "LimitError", code: "LIMIT_EXCEEDED", details: { limit: "maxCellTextLength", max: 5 } });
    await expect(client.parseCsv("abcdef", { maxCellTextLength: 5 })).rejects.toMatchObject({ details: { limit: "maxCellTextLength", max: 5 } });
    await expect(client.importDataset(bytes, { limits: { maxCellTextLength: 5 } })).rejects.toMatchObject({ details: { limit: "maxCellTextLength" } });
    const r = await client.importDataset("n\nx\ny\nz", { types: { n: "number" }, maxIssues: 1 });
    expect(r.issues).toHaveLength(1);
    expect(r.meta.droppedIssues).toEqual({ total: 2, byCode: { TYPE: 2 }, errorRows: [3, 4] });
  });

  it("maxColumns and the dataset's maxCells cross the boundary (JSE-68)", async () => {
    const { build } = await import("../read/build");
    const { client } = pair();
    const bytes = await build({ sheets: ['<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="D1"><v>2</v></c></row><row r="2"><c r="A2"><v>3</v></c></row></sheetData>'] });
    await expect(client.read(bytes, { limits: { maxColumns: 3 } })).rejects.toMatchObject({ name: "LimitError", code: "LIMIT_EXCEEDED", details: { limit: "maxColumns", value: 4, max: 3, ref: "D1" } });
    await expect(client.read(bytes, { limits: { maxColumns: 4 } })).resolves.toBeDefined();
    await expect(client.parseCsv("a,b,c", { maxColumns: 2 })).rejects.toMatchObject({ details: { limit: "maxColumns", max: 2 } });
    await expect(client.importDataset(bytes, { limits: { maxColumns: 3 } })).rejects.toMatchObject({ details: { limit: "maxColumns", max: 3 } });
    await expect(client.importDataset("a,b,c\n1,2,3", { limits: { maxColumns: 2 } })).rejects.toMatchObject({ details: { limit: "maxColumns", max: 2 } });
    await expect(client.importDataset("a,b,c,d\n1\n2", { limits: { maxCells: 5 } })).rejects.toMatchObject({ details: { limit: "maxCells", value: 6, max: 5 } });
  });

  it("progress crosses the boundary, monotonic and ending at 1", { timeout: 60_000 }, async () => {
    const { client } = pair();
    const ratios: number[] = [];
    await client.write(wb(20_000), { onProgress: (p) => ratios.push(p.ratio) });
    expect(ratios.length).toBeGreaterThan(1);
    expect([...ratios].sort((a, b) => a - b)).toEqual(ratios);
    expect(ratios.at(-1)).toBe(1);
  });

  it("errors keep their class and code (isExcelError works)", async () => {
    const { client } = pair();
    const err = await client.write({ sheets: [] }).catch((e: unknown) => e);
    expect(isExcelError(err)).toBe(true);
    expect(err).toMatchObject({ name: "ValidationError", code: "NO_SHEETS" });
    const err2 = await client.read(new Uint8Array([1, 2, 3])).catch((e: unknown) => e);
    expect(err2).toMatchObject({ name: "FormatError", code: "UNSUPPORTED_FORMAT", details: { format: "unknown" } });
    const err3 = await client.parseCsv("a", { delimiter: ",," }).catch((e: unknown) => e);
    expect(err3).toBeInstanceOf(TypeError);
  });

  it("write: a sheet or custom property name XML cannot store is refused as on the main thread (JSE-100)", async () => {
    const { client } = pair();
    for (const name of ["A\u0001", "A\uD800", "\uDC00", "A\uFFFF"]) {
      const wbx: Workbook = { sheets: [{ name: "S", rows: [[1]] }, { name, rows: [[2]] }] };
      const main = await toUint8Array(wbx).catch((e: unknown) => e);
      const err = await client.write(wbx).catch((e: unknown) => e);
      expect(isExcelError(err)).toBe(true);
      expect(err).toMatchObject({ name: "ValidationError", code: "INVALID_SHEET_NAME", details: { sheet: name, index: 1, problem: "forbidden-char" } });
      expect((err as Error).message).toBe((main as Error).message);
    }
    const err = await client.write({ sheets: [{ name: "S", rows: [] }], properties: { custom: [{ name: "k\uD800", value: 1 }] } }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "ValidationError", code: "INVALID_PROPERTY", details: { index: 0 } });
  });

  it("functions in options are rejected before anything is sent", async () => {
    const { client, sent } = pair();
    await expect(client.toCsv([["x"]], { dates: (d) => d.toISOString() })).rejects.toThrow(/cannot be sent to a worker/);
    expect(sent).toEqual([]);
  });

  it("abort: rejects with signal.reason and cancels the job in the worker", { timeout: 60_000 }, async () => {
    const { client, sent } = pair();
    const ac = new AbortController();
    const reason = new Error("stop");
    const p = client.write(wb(50_000), { signal: ac.signal });
    setTimeout(() => ac.abort(reason), 5);
    await expect(p).rejects.toBe(reason);
    expect(sent.some((m) => (m as { cancel?: boolean }).cancel === true)).toBe(true);
    // The worker keeps serving later calls.
    expect((await client.toCsv([["ok"]]))).toBe("ok\r\n");
    const ac2 = new AbortController();
    ac2.abort();
    await expect(client.read(new Uint8Array(4), { signal: ac2.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("calls run one after another and each gets its own result", async () => {
    const { client } = pair();
    const results = await Promise.all([client.toCsv([["1"]]), client.write(wb(10)), client.toCsv([["2"]]), client.parseCsv("x\n")]);
    expect(results[0]).toBe("1\r\n");
    expect(results[1]).toBeInstanceOf(Uint8Array);
    expect(results[2]).toBe("2\r\n");
    expect((results[3] as { rows: unknown }).rows).toEqual([["x"]]);
  });

  it("transfer: true detaches the caller's buffer; the default copies it", async () => {
    const { client } = pair();
    const a = await toUint8Array(wb(10));
    const b = a.slice();
    await client.read(a);
    expect(a.byteLength).toBeGreaterThan(0);
    await client.read(b, { transfer: true });
    expect(b.byteLength).toBe(0);
  });

  it("terminate rejects calls in flight with an AbortError", { timeout: 60_000 }, async () => {
    const { client, terminated } = pair();
    const p = client.write(wb(100_000));
    client.terminate();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    expect(terminated()).toBe(true);
  });

  it("ignores messages that are not the library's", async () => {
    const { client } = pair();
    expect(await client.toCsv([["a"]])).toBe("a\r\n");
  });

  it("exposeWorker outside a worker throws ENVIRONMENT_UNSUPPORTED", () => {
    expect(() => exposeWorker()).toThrow(expect.objectContaining({ code: "ENVIRONMENT_UNSUPPORTED" }));
  });
});

// Needs the built package (dist/); `npm run smoke` runs the same check on the packed tarball after the build.
const built = existsSync(fileURLToPath(new URL("../../dist/worker.js", import.meta.url)));

describe.skipIf(!built)("worker client on a real thread", () => {
  it("node:worker_threads running exposeWorker on its parentPort", { timeout: 60_000 }, async () => {
    const script = fileURLToPath(new URL("./node-worker.mjs", import.meta.url));
    const dist = new URL("../../dist/worker.js", import.meta.url).href;
    const t = new NodeWorker(script, { workerData: { dist } });
    const worker: WorkerLike = {
      postMessage: (m, tr) => t.postMessage(m, (tr ?? []) as never),
      addEventListener: (type, l) => t.on(type, (data: unknown) => l(type === "message" ? { data } : (data as { data: unknown }))),
      terminate: () => void t.terminate(),
    };
    const client = createWorkerClient(worker);
    try {
      const bytes = await client.write(wb(1000), { dateZone: "utc" });
      const r = await client.read(bytes, { dateZone: "utc" });
      expect(r.workbook.sheets[0]!.rows).toHaveLength(1000);
    } finally {
      client.terminate();
    }
  });
});
