// Area C: idempotency and retries.
// Idempotency keys must be scoped to a tenant, and reusing a key with
// different details must return a conflict.
import { describe, it, expect, beforeEach } from "vitest";
import { reserve, reset, seedStock, getAvailable } from "../src/reservation.js";
import { input, SKU, TENANT_A, TENANT_B } from "./helpers.js";

const SKU_2 = "SKU-2";

beforeEach(() => {
  reset();
  seedStock(TENANT_A, SKU, 5);
  seedStock(TENANT_A, SKU_2, 5);
  seedStock(TENANT_B, SKU, 5);
});

describe("C. Idempotency and retries", () => {
  describe("[CONTROL] same key and same payload", () => {
    it("[CONTROL] a sequential retry returns the same reservation and deducts once", async () => {
      const first = await reserve(input({ quantity: 2, idempotencyKey: "order-1" }));
      const retry = await reserve(input({ quantity: 2, idempotencyKey: "order-1" }));

      expect(retry.id).toBe(first.id);
      expect(getAvailable(TENANT_A, SKU)).toBe(3);
    });

    it("[CONTROL] a retry after a failed attempt succeeds once stock is available", async () => {
      // A rejected attempt must not store the key, so the retry can still succeed.
      await expect(
        reserve(input({ quantity: 6, idempotencyKey: "order-2" }))
      ).rejects.toThrow("OUT_OF_STOCK");

      seedStock(TENANT_A, SKU, 10);
      const retry = await reserve(input({ quantity: 6, idempotencyKey: "order-2" }));

      expect(retry.status).toBe("ACTIVE");
      expect(getAvailable(TENANT_A, SKU)).toBe(4);
    });
  });

  describe("[BUSINESS][DEF-IDEM-CONFLICT] same key with different details", () => {
    it("same key with a different quantity returns a CONFLICT error", async () => {
      await reserve(input({ quantity: 2, idempotencyKey: "order-3" }));

      await expect(
        reserve(input({ quantity: 3, idempotencyKey: "order-3" }))
      ).rejects.toThrow(/CONFLICT/);
    });

    it("same key with a different SKU returns a CONFLICT error", async () => {
      await reserve(input({ sku: SKU, quantity: 2, idempotencyKey: "order-4" }));

      await expect(
        reserve(input({ sku: SKU_2, quantity: 2, idempotencyKey: "order-4" }))
      ).rejects.toThrow(/CONFLICT/);
    });
  });

  describe("[SECURITY][DEF-IDEM-TENANT] idempotency keys must be scoped per tenant", () => {
    it("tenant B receives its own reservation when it reuses tenant A's key", async () => {
      const resA = await reserve(input({ tenantId: TENANT_A, idempotencyKey: "shared-key" }));
      const resB = await reserve(input({ tenantId: TENANT_B, idempotencyKey: "shared-key" }));

      // Correct result: tenant B gets a new reservation under its own tenant.
      expect(resB.tenantId).toBe(TENANT_B);
      expect(resB.id).not.toBe(resA.id);
    });

    it("tenant B's stock is deducted for tenant B's own request", async () => {
      await reserve(input({ tenantId: TENANT_A, idempotencyKey: "shared-key-2" }));
      await reserve(input({ tenantId: TENANT_B, idempotencyKey: "shared-key-2" }));

      // Correct result: tenant B's 1 unit is taken from tenant B's stock.
      expect(getAvailable(TENANT_B, SKU)).toBe(4);
    });
  });

  describe("[BUSINESS][DEF-MUTATE] returned objects must not change stored state", () => {
    it("editing a returned reservation does not change what a retry returns", async () => {
      const reservation = await reserve(input({ quantity: 3, idempotencyKey: "order-5" }));

      // Simulate a careless caller changing the object it was given.
      reservation.quantity = 99;
      reservation.status = "RELEASED";

      const retry = await reserve(input({ quantity: 3, idempotencyKey: "order-5" }));

      expect(retry.quantity).toBe(3);
      expect(retry.status).toBe("ACTIVE");
    });

    it("[CONTROL] stock is unaffected by editing the returned object", async () => {
      const reservation = await reserve(input({ quantity: 3, idempotencyKey: "order-6" }));
      reservation.quantity = 99;

      expect(getAvailable(TENANT_A, SKU)).toBe(2);
    });
  });
});
