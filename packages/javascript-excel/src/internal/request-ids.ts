// Request ids for worker clients (JSE-95): one counter per realm, shared by every client, so clients
// on one worker never issue the same id. It starts at a random offset, so clients of different realms
// on one endpoint are unlikely to collide. Ids are positive safe integers, as any 2.x worker expects.

export const MAX_REQUEST_ID: number = Number.MAX_SAFE_INTEGER;

interface CryptoLike {
  getRandomValues<T extends ArrayBufferView>(array: T): T;
}

/** A random integer in [1, 2^52], from `crypto.getRandomValues` when it works, else `Math.random`. */
export function randomStart(): number {
  const c = (globalThis as { crypto?: Partial<CryptoLike> }).crypto;
  if (c !== undefined && c !== null && typeof c.getRandomValues === "function") {
    try {
      const words = c.getRandomValues(new Uint32Array(2));
      return (words[0]! & 0xfffff) * 2 ** 32 + words[1]! + 1;
    } catch {
      // Math.random below.
    }
  }
  return Math.floor(Math.random() * 2 ** 52) + 1;
}

/** Issues the ids after `start`, wrapping to 1 after `MAX_REQUEST_ID`. */
export function idSequence(start: number): () => number {
  let last = start;
  return () => {
    last = last >= MAX_REQUEST_ID ? 1 : last + 1;
    return last;
  };
}

export const nextRequestId: () => number = idSequence(randomStart());
