// Area B: concurrency and race conditions.
// Every race here is forced with a barrier placed between the stock check and
// the stock write. No timers, no sleeps, no repeated runs.
import { describe, it, expect, beforeEach } from "vitest";
import { reserve, reset, seedStock, getAvailable } from "../src/reservation.js";
import { createBarrier, input, SKU, TENANT_A } from "./helpers.js";

beforeEach(() => {
  reset();
  seedStock(TENANT_A, SKU, 5);
});

function fulfilledCount(results: PromiseSettledResult<{ quantity: number; status: string }>[]) {
  return results.filter((r) => r.status === "fulfilled").length;
}

describe("B. Concurrency", () => {
  describe("[CONTROL] sequential requests", () => {
    it("[CONTROL] a second 3-unit request is rejected when only 2 units remain", async () => {
      await reserve(input({ quantity: 3 }));

      await expect(reserve(input({ quantity: 3 }))).rejects.toThrow("OUT_OF_STOCK");
      expect(getAvailable(TENANT_A, SKU)).toBe(2);
    });
  });

  describe("[BUSINESS][DEF-RACE] two concurrent requests for 3 units against stock 5", () => {
    it("allows only one reservation to succeed", async () => {
      const barrier = createBarrier(2);

      const results = await Promise.allSettled([
        reserve(input({ quantity: 3 }), { beforeCommit: barrier.hook }),
        reserve(input({ quantity: 3 }), { beforeCommit: barrier.hook }),
      ]);

      // Both requests must reach the barrier, which proves they both read the stock first.
      expect(barrier.arrivedCount()).toBe(2);
      expect(fulfilledCount(results)).toBe(1);
    });

    it("keeps stock and reservations in balance (available + reserved = 5)", async () => {
      // Note: a plain "available is 2" check would pass by coincidence here,
      // so this test checks the balance between stock and what was reserved.
      const barrier = createBarrier(2);

      const results = await Promise.allSettled([
        reserve(input({ quantity: 3 }), { beforeCommit: barrier.hook }),
        reserve(input({ quantity: 3 }), { beforeCommit: barrier.hook }),
      ]);

      const reservedUnits = results
        .flatMap((r) => (r.status === "fulfilled" ? [r.value.quantity] : []))
        .reduce((sum, q) => sum + q, 0);

      // Correct result: 3 reserved, 2 available, and the total is 5.
      expect(getAvailable(TENANT_A, SKU) + reservedUnits).toBe(5);
    });
  });

  describe("[BUSINESS][DEF-RACE] ten concurrent requests for 1 unit against stock 5", () => {
    it("allows at most 5 reservations to succeed", async () => {
      const barrier = createBarrier(10);

      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () =>
          reserve(input({ quantity: 1 }), { beforeCommit: barrier.hook })
        )
      );

      expect(barrier.arrivedCount()).toBe(10);
      expect(fulfilledCount(results)).toBe(5);
    });

    it("never leaves stock below zero and never reserves more than was seeded", async () => {
      const barrier = createBarrier(10);

      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () =>
          reserve(input({ quantity: 1 }), { beforeCommit: barrier.hook })
        )
      );

      const reservedUnits = results
        .flatMap((r) => (r.status === "fulfilled" ? [r.value.quantity] : []))
        .reduce((sum, q) => sum + q, 0);

      expect(reservedUnits).toBeLessThanOrEqual(5);
      expect(getAvailable(TENANT_A, SKU)).toBeGreaterThanOrEqual(0);
    });
  });

  describe("[INVARIANT][DEF-RACE] conservation: available + ACTIVE reserved = seeded stock", () => {
    it("holds after ten concurrent 1-unit requests", async () => {
      const barrier = createBarrier(10);

      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () =>
          reserve(input({ quantity: 1 }), { beforeCommit: barrier.hook })
        )
      );

      const activeReserved = results
        .flatMap((r) =>
          r.status === "fulfilled" && r.value.status === "ACTIVE" ? [r.value.quantity] : []
        )
        .reduce((sum, q) => sum + q, 0);

      // Seeded stock is 5. Available plus active reservations must still add to 5.
      expect(getAvailable(TENANT_A, SKU) + activeReserved).toBe(5);
    });
  });

  describe("[BUSINESS][DEF-RACE] no test hooks at all", () => {
    it("ten concurrent calls without any hook still break conservation", async () => {
      // This shows the race is in the implementation, not only in the barrier.
      // reserve() awaits even when no hook is given, so all calls read the stock first.
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => reserve(input({ quantity: 1 })))
      );

      const activeReserved = results
        .flatMap((r) =>
          r.status === "fulfilled" && r.value.status === "ACTIVE" ? [r.value.quantity] : []
        )
        .reduce((sum, q) => sum + q, 0);

      expect(getAvailable(TENANT_A, SKU) + activeReserved).toBe(5);
    });
  });

  describe("[BUSINESS][DEF-IDEM-RACE] same idempotency key sent concurrently", () => {
    it("two concurrent requests with the same key produce one reservation", async () => {
      const barrier = createBarrier(2);

      const results = await Promise.allSettled([
        reserve(input({ quantity: 2, idempotencyKey: "same-key" }), { beforeCommit: barrier.hook }),
        reserve(input({ quantity: 2, idempotencyKey: "same-key" }), { beforeCommit: barrier.hook }),
      ]);

      const ids = new Set(
        results.flatMap((r) => (r.status === "fulfilled" ? [r.value.id] : []))
      );

      // The key is only stored after the write, so both calls pass the lookup.
      expect(ids.size).toBe(1);
    });
  });
});
