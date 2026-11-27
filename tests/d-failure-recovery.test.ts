// Area D: failure recovery.
// The test hooks inject a failure in the middle of a reservation.
// Business rule: a failed operation must not change inventory.
import { describe, it, expect, beforeEach } from "vitest";
import { reserve, reset, seedStock, getAvailable } from "../src/reservation.js";
import { input, SKU, TENANT_A } from "./helpers.js";

beforeEach(() => {
  reset();
  seedStock(TENANT_A, SKU, 5);
});

describe("D. Failure recovery", () => {
  describe("[CONTROL] failure before the stock write", () => {
    it("[CONTROL] a failure in beforeCommit leaves stock unchanged", async () => {
      await expect(
        reserve(input({ quantity: 2 }), {
          beforeCommit: async () => {
            throw new Error("INJECTED_BEFORE_COMMIT");
          },
        })
      ).rejects.toThrow("INJECTED_BEFORE_COMMIT");

      expect(getAvailable(TENANT_A, SKU)).toBe(5);
    });

    it("[CONTROL] a client retry after a beforeCommit failure deducts exactly once", async () => {
      await expect(
        reserve(input({ quantity: 2, idempotencyKey: "retry-key" }), {
          beforeCommit: async () => {
            throw new Error("INJECTED_BEFORE_COMMIT");
          },
        })
      ).rejects.toThrow();

      await reserve(input({ quantity: 2, idempotencyKey: "retry-key" }));

      expect(getAvailable(TENANT_A, SKU)).toBe(3);
    });
  });

  describe("[BUSINESS][DEF-PARTIAL] failure after the stock write", () => {
    it("a failure in afterStockWrite must leave stock unchanged", async () => {
      // The stock write has happened, but no reservation was created.
      await expect(
        reserve(input({ quantity: 2 }), {
          afterStockWrite: async () => {
            throw new Error("INJECTED_AFTER_STOCK_WRITE");
          },
        })
      ).rejects.toThrow("INJECTED_AFTER_STOCK_WRITE");

      expect(getAvailable(TENANT_A, SKU)).toBe(5);
    });

    it("a client retry after that failure must deduct exactly once", async () => {
      await expect(
        reserve(input({ quantity: 2, idempotencyKey: "order-d" }), {
          afterStockWrite: async () => {
            throw new Error("INJECTED_AFTER_STOCK_WRITE");
          },
        })
      ).rejects.toThrow();

      const retry = await reserve(input({ quantity: 2, idempotencyKey: "order-d" }));

      expect(retry.status).toBe("ACTIVE");
      // Correct result: 5 - 2 = 3. The failed attempt should not have taken stock.
      expect(getAvailable(TENANT_A, SKU)).toBe(3);
    });
  });
});
