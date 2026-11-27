// Shared helpers for every test file.
// Keep this file small: it only builds inputs, a barrier and error capture.
import type { ReserveInput } from "../src/reservation.js";

export const TENANT_A = "tenant-a";
export const TENANT_B = "tenant-b";
export const SKU = "SKU-1";

// A counter gives every request a unique idempotency key unless a test
// sets one on purpose. This keeps tests independent of each other.
let keyCounter = 0;

export function input(overrides: Partial<ReserveInput> = {}): ReserveInput {
  keyCounter += 1;
  return {
    tenantId: TENANT_A,
    sku: SKU,
    quantity: 1,
    idempotencyKey: `key-${keyCounter}`,
    ttlMs: 60_000,
    ...overrides,
  };
}

/**
 * A deterministic barrier. It has no timers and no sleeps.
 *
 * Pass `hook` as `beforeCommit`. Every call waits until `parties` calls have
 * arrived, then all of them continue together. Because the wait happens after
 * the stock check and before the stock write, every request has already read
 * the stock before any request writes it. That forces the race every time.
 */
export function createBarrier(parties: number) {
  let arrived = 0;
  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });

  const hook = async (): Promise<void> => {
    arrived += 1;
    if (arrived === parties) {
      openGate();
    }
    await gate;
  };

  return {
    hook,
    arrivedCount: () => arrived,
  };
}

/** Returns the error thrown by an async call, or undefined if it resolved. */
export async function captureAsyncError(
  promise: Promise<unknown>
): Promise<Error | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error as Error;
  }
}

/** Returns the error thrown by a synchronous call, or undefined if it returned. */
export function captureSyncError(fn: () => unknown): Error | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error as Error;
  }
}
