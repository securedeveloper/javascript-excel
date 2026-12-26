/// <reference types="node" />
// JSE-95: several clients on one worker. Every client used to number its requests from 1, so two
// clients created on the same worker issued the same ids: a client could resolve with the other
// client's result, reject with the other client's AbortError, and aborting a call in one client
// cancelled the other client's call in the worker. Ids now come from one counter per realm.
// Everything here runs over a real MessageChannel with exposeWorker; schedules are driven by
// promises and counters, never by timers.
import { afterEach, describe, expect, it, vi } from "vitest";
import { idSequence, MAX_REQUEST_ID, randomStart } from "../../src/internal/request-ids";
import { createWorkerClient, exposeWorker, type WorkerClient, type WorkerLike } from "../../src/worker";
import { toUint8Array } from "../../src/write";

const ports: Array<{ close(): void }> = [];
afterEach(() => {
  for (const p of ports.splice(0)) p.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface Sent {
  client: number;
  message: { id: number; cancel?: boolean };
}

/** One worker (exposeWorker on a MessageChannel port) that any number of clients can share. */
function sharedWorker(create: (worker: WorkerLike) => WorkerClient = createWorkerClient): {
  newClient(): { client: WorkerClient; index: number };
  sent: Sent[];
  replies: Array<{ id: number; done?: boolean }>;
  close(): void;
} {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1, port2);
  const sent: Sent[] = [];
  const replies: Array<{ id: number; done?: boolean }> = [];
  exposeWorker({
    postMessage: (m: unknown, t?: unknown[]) => {
      replies.push(m as { id: number; done?: boolean });
      port2.postMessage(m, (t ?? []) as never);
    },
    addEventListener: (type, l) => (port2 as unknown as { addEventListener(t: string, l: unknown): void }).addEventListener(type, l),
  });
  port1.start();
  port2.start();
  let count = 0;
  return {
    newClient() {
      const index = count++;
      // Each client gets its own wrapper only to record who sent what; all of them post to and
      // listen on the same port, as clients of one Worker instance do.
      const worker: WorkerLike = {
        postMessage: (m, t) => {
          sent.push({ client: index, message: m as Sent["message"] });
          port1.postMessage(m, (t ?? []) as never);
        },
        addEventListener: (type, l) => (port1 as unknown as { addEventListener(t: string, l: unknown): void }).addEventListener(type, l),
        terminate: () => undefined,
      };
      return { client: create(worker), index };
    },
    sent,
    replies,
    close() {
      port1.close();
      port2.close();
    },
  };
}

type Op = "read" | "parseCsv" | "importDataset";

interface Call {
  client: number;
  op: Op;
  tag: string;
  aborted: boolean;
  outcome?: { ok: true; tag: string | undefined } | { ok: false; name: string; message: string };
  settled: Promise<void>;
  controller: AbortController;
}

/** Workbooks with one sheet each, named W0, W1, ...: what a read result names identifies its input. */
async function workbooks(n: number): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for (let i = 0; i < n; i++) out.push(await toUint8Array({ properties: { created: new Date(0), modified: new Date(0) }, sheets: [{ name: `W${i}`, rows: [[i]] }] }));
  return out;
}

/** Starts one call whose result names its own input, and records how it settles. */
function start(client: WorkerClient, index: number, op: Op, n: number, books: Uint8Array[], options: { onProgress?: (c: Call) => void } = {}): Call {
  const controller = new AbortController();
  const call = { client: index, op, aborted: false, controller } as Call;
  const signal = controller.signal;
  let p: Promise<string | undefined>;
  if (op === "read") {
    call.tag = `W${n}`;
    const onProgress = options.onProgress ? (): void => options.onProgress!(call) : undefined;
    p = client.read(books[n]!, { signal, ...(onProgress ? { onProgress } : {}) }).then((r) => r.workbook.sheets[0]?.name);
  } else if (op === "parseCsv") {
    call.tag = `c${n}`;
    p = client.parseCsv(`tag\nc${n}\n`, { signal }).then((r) => r.rows[1]?.[0] as string | undefined);
  } else {
    call.tag = `d${n}`;
    p = client.importDataset(`tag\nd${n}\n`, { signal }).then((r) => r.data[0]?.["tag"] as string | undefined);
  }
  call.settled = p.then(
    (tag) => {
      call.outcome = { ok: true, tag };
    },
    (e: unknown) => {
      const err = e as { name?: unknown; message?: unknown };
      call.outcome = { ok: false, name: String(err.name), message: String(err.message) };
    },
  );
  return call;
}

function abort(call: Call): void {
  call.aborted = true;
  call.controller.abort();
}

/**
 * The two harms: a call settled with another call's result (or with an error that is not its own
 * AbortError), and a call that was never aborted rejected with an AbortError (a foreign cancel,
 * whether the worker cancelled its job or the client took another client's AbortError).
 */
function harms(calls: Call[]): { crossDeliveries: number; foreignCancels: number; details: string[] } {
  let crossDeliveries = 0;
  let foreignCancels = 0;
  const details: string[] = [];
  for (const c of calls) {
    const o = c.outcome!;
    if (o.ok) {
      if (o.tag !== c.tag) {
        crossDeliveries++;
        details.push(`client ${c.client} ${c.op} ${c.tag} resolved with ${String(o.tag)}`);
      }
    } else if (o.name === "AbortError") {
      if (!c.aborted) {
        foreignCancels++;
        details.push(`client ${c.client} ${c.op} ${c.tag} rejected with a foreign AbortError`);
      }
    } else {
      crossDeliveries++;
      details.push(`client ${c.client} ${c.op} ${c.tag} rejected with ${o.name}: ${o.message}`);
    }
  }
  return { crossDeliveries, foreignCancels, details };
}

/** Ids of requests (not cancels) are never issued twice on one worker, whichever client sends them. */
function duplicateRequestIds(sent: Sent[]): number {
  const seen = new Set<number>();
  let dup = 0;
  for (const s of sent) {
    if (s.message.cancel) continue;
    if (seen.has(s.message.id)) dup++;
    seen.add(s.message.id);
  }
  return dup;
}

/** A cancel only ever names an id its own client issued. */
function foreignCancelMessages(sent: Sent[]): number {
  const owner = new Map<number, number>();
  let bad = 0;
  for (const s of sent) {
    if (!s.message.cancel) owner.set(s.message.id, s.client);
    else if (owner.get(s.message.id) !== s.client) bad++;
  }
  return bad;
}

/** mulberry32: a small seeded generator, so every schedule can be replayed from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("worker clients sharing one worker (JSE-95)", () => {
  it("two clients: the review's case, a read aborted in one client while the other reads", { timeout: 60_000 }, async () => {
    const books = await workbooks(2);
    const w = sharedWorker();
    const a = w.newClient();
    const ca = start(a.client, a.index, "read", 0, books);
    abort(ca);
    const b = w.newClient();
    const cb = start(b.client, b.index, "read", 1, books);
    await Promise.all([ca.settled, cb.settled]);
    expect(ca.outcome).toMatchObject({ ok: false, name: "AbortError" });
    expect(cb.outcome).toEqual({ ok: true, tag: "W1" });
    expect(harms([ca, cb])).toEqual({ crossDeliveries: 0, foreignCancels: 0, details: [] });
  });

  it("two clients: overlapping read, parseCsv and importDataset with distinct inputs, some aborted", { timeout: 60_000 }, async () => {
    const books = await workbooks(4);
    const w = sharedWorker();
    const a = w.newClient();
    const b = w.newClient();
    const calls: Call[] = [];
    let n = 0;
    for (const op of ["read", "parseCsv", "importDataset"] as const) {
      calls.push(start(a.client, a.index, op, n++, books));
      calls.push(start(b.client, b.index, op, n++, books));
    }
    abort(calls[0]!); // a's read, before the worker has seen it
    abort(calls[3]!); // b's parseCsv
    await Promise.all(calls.map((c) => c.settled));
    expect(harms(calls)).toEqual({ crossDeliveries: 0, foreignCancels: 0, details: [] });
    expect(calls.filter((c) => c.outcome!.ok).map((c) => c.tag)).toEqual(["W1", "c2", "d4", "d5"]);
    expect(duplicateRequestIds(w.sent)).toBe(0);
    expect(foreignCancelMessages(w.sent)).toBe(0);
  });

  it("five clients: overlapping calls, one aborted mid-flight from its own progress, others before they run", { timeout: 60_000 }, async () => {
    const books = await workbooks(15);
    const w = sharedWorker();
    const clients = Array.from({ length: 5 }, () => w.newClient());
    const calls: Call[] = [];
    let n = 0;
    let progressAborts = 0;
    for (const op of ["read", "parseCsv", "importDataset"] as const) {
      for (const c of clients) {
        const mid = op === "read" && c.index === 2;
        calls.push(
          start(c.client, c.index, op, n++, books, mid ? { onProgress: (call) => {
            if (!call.aborted) {
              progressAborts++;
              abort(call);
            }
          } } : {}),
        );
      }
    }
    // Aborted before the worker runs them: client 0's read, client 3's parseCsv, client 4's importDataset.
    abort(calls[0]!);
    abort(calls[8]!);
    abort(calls[14]!);
    await Promise.all(calls.map((c) => c.settled));
    expect(progressAborts).toBe(1);
    expect(harms(calls)).toEqual({ crossDeliveries: 0, foreignCancels: 0, details: [] });
    for (const c of calls) {
      if (c.aborted) expect(c.outcome).toMatchObject({ ok: false, name: "AbortError" });
      else expect(c.outcome).toEqual({ ok: true, tag: c.tag });
    }
    expect(duplicateRequestIds(w.sent)).toBe(0);
    expect(foreignCancelMessages(w.sent)).toBe(0);
  });

  it("1,000 seeded random schedules across up to 8 clients: 0 cross-deliveries, 0 foreign cancels", { timeout: 300_000 }, async () => {
    const books = await workbooks(64);
    const SCHEDULES = 1000;
    const total = { calls: 0, aborted: 0, completed: 0, clients: 0, crossDeliveries: 0, foreignCancels: 0, duplicateIds: 0, foreignCancelMessages: 0 };
    const failures: string[] = [];
    for (let seed = 1; seed <= SCHEDULES; seed++) {
      const r = rng(seed);
      const pick = <T>(list: T[]): T => list[Math.floor(r() * list.length)]!;
      const w = sharedWorker();
      const maxClients = 1 + Math.floor(r() * 8);
      const clients = [w.newClient()];
      const calls: Call[] = [];
      const steps = 8 + Math.floor(r() * 25);
      for (let s = 0; s < steps; s++) {
        const x = r();
        const open = calls.filter((c) => c.outcome === undefined);
        if (x < 0.15 && clients.length < maxClients) {
          clients.push(w.newClient());
        } else if (x < 0.6 || open.length === 0) {
          const c = pick(clients);
          const op: Op = pick(["read", "parseCsv", "parseCsv", "importDataset", "importDataset"]);
          calls.push(start(c.client, c.index, op, calls.length, books));
        } else if (x < 0.8) {
          const target = pick(open.filter((c) => !c.aborted).length > 0 ? open.filter((c) => !c.aborted) : open);
          if (!target.aborted) abort(target);
        } else {
          // A completion: wait until one open call has settled, letting the worker run meanwhile.
          await pick(open).settled;
        }
      }
      await Promise.all(calls.map((c) => c.settled));
      const h = harms(calls);
      total.calls += calls.length;
      total.aborted += calls.filter((c) => c.aborted).length;
      total.completed += calls.filter((c) => c.outcome!.ok).length;
      total.clients += clients.length;
      total.crossDeliveries += h.crossDeliveries;
      total.foreignCancels += h.foreignCancels;
      total.duplicateIds += duplicateRequestIds(w.sent);
      total.foreignCancelMessages += foreignCancelMessages(w.sent);
      if (h.details.length > 0 && failures.length < 5) failures.push(`seed ${seed}: ${h.details.join("; ")}`);
      w.close();
    }
    // One line for the record: how much the schedules exercised.
    console.log(`JSE-95 schedules=${SCHEDULES} ${Object.entries(total).map(([k, v]) => `${k}=${v}`).join(" ")}`);
    expect(failures).toEqual([]);
    expect(total).toMatchObject({ crossDeliveries: 0, foreignCancels: 0, duplicateIds: 0, foreignCancelMessages: 0 });
    // The schedules did what they are for: many clients, aborts and completions.
    expect(total.aborted).toBeGreaterThan(1000);
    expect(total.completed).toBeGreaterThan(5000);
  });

  it("ids are unique across clients of one realm, including clients made between calls", () => {
    const seen: number[] = [];
    const worker: WorkerLike = {
      postMessage: (m) => {
        const msg = m as { id: number; cancel?: boolean };
        if (!msg.cancel) seen.push(msg.id);
      },
      addEventListener: () => undefined,
      terminate: () => undefined,
    };
    const clients = Array.from({ length: 4 }, () => createWorkerClient(worker));
    for (let i = 0; i < 25; i++) {
      for (const c of clients) void c.toCsv([["x"]]);
      clients.push(createWorkerClient(worker));
    }
    expect(seen.length).toBeGreaterThan(100);
    expect(new Set(seen).size).toBe(seen.length);
    for (const id of seen) expect(Number.isSafeInteger(id) && id > 0).toBe(true);
  });
});

describe("request id counter (JSE-95)", () => {
  it("wraps to 1 after the largest safe integer and stays a positive safe integer", () => {
    const next = idSequence(MAX_REQUEST_ID - 2);
    expect([next(), next(), next(), next()]).toEqual([MAX_REQUEST_ID - 1, MAX_REQUEST_ID, 1, 2]);
    expect(MAX_REQUEST_ID).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("starts at a random offset in [1, 2^52] from crypto.getRandomValues", () => {
    const spy = vi.spyOn(globalThis.crypto, "getRandomValues");
    const starts = Array.from({ length: 64 }, () => randomStart());
    expect(spy).toHaveBeenCalled();
    for (const s of starts) expect(Number.isSafeInteger(s) && s >= 1 && s <= 2 ** 52).toBe(true);
    expect(new Set(starts).size).toBe(starts.length);
  });

  it("the extremes of crypto's words map to 1 and 2^52", () => {
    vi.stubGlobal("crypto", { getRandomValues: (a: Uint32Array) => a.fill(0) });
    expect(randomStart()).toBe(1);
    vi.stubGlobal("crypto", { getRandomValues: (a: Uint32Array) => a.fill(0xffffffff) });
    expect(randomStart()).toBe(2 ** 52);
  });

  it("falls back to Math.random without crypto, or when getRandomValues throws", () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.stubGlobal("crypto", undefined);
    expect(randomStart()).toBe(2 ** 51 + 1);
    vi.stubGlobal("crypto", {});
    expect(randomStart()).toBe(2 ** 51 + 1);
    vi.stubGlobal("crypto", {
      getRandomValues: () => {
        throw new Error("no entropy");
      },
    });
    expect(randomStart()).toBe(2 ** 51 + 1);
    expect(random).toHaveBeenCalledTimes(3);
  });

  it("a realm without crypto: clients load, share one worker and keep their own results", { timeout: 60_000 }, async () => {
    vi.stubGlobal("crypto", undefined);
    const random = vi.spyOn(Math, "random");
    vi.resetModules();
    const fresh = await import("../../src/worker");
    expect(random).toHaveBeenCalled();
    const books = await workbooks(2);
    const w = sharedWorker(fresh.createWorkerClient);
    const a = w.newClient();
    const b = w.newClient();
    const ca = start(a.client, a.index, "read", 0, books);
    abort(ca);
    const cb = start(b.client, b.index, "read", 1, books);
    const cc = start(a.client, a.index, "parseCsv", 2, books);
    await Promise.all([ca.settled, cb.settled, cc.settled]);
    expect(harms([ca, cb, cc])).toEqual({ crossDeliveries: 0, foreignCancels: 0, details: [] });
    expect(cb.outcome).toEqual({ ok: true, tag: "W1" });
    expect(duplicateRequestIds(w.sent)).toBe(0);
  });
});
