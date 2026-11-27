// Area A: data integrity and boundary conditions.
// Rule: every invalid input must be rejected AND leave stock unchanged.
import { describe, it, expect, beforeEach } from "vitest";
import { reserve, reset, seedStock, getAvailable } from "../src/reservation.js";
import { input, SKU, TENANT_A } from "./helpers.js";

beforeEach(() => {
  reset();
  seedStock(TENANT_A, SKU, 5);
});

describe("A. Data integrity and boundaries", () => {
  describe("[CONTROL] valid and ordinary requests", () => {
    it("[CONTROL] reserves exactly the available stock", async () => {
      const reservation = await reserve(input({ quantity: 5 }));

      expect(reservation.status).toBe("ACTIVE");
      expect(getAvailable(TENANT_A, SKU)).toBe(0);
    });

    it("[CONTROL] rejects stock+1 and leaves stock unchanged", async () => {
      await expect(reserve(input({ quantity: 6 }))).rejects.toThrow("OUT_OF_STOCK");

      expect(getAvailable(TENANT_A, SKU)).toBe(5);
    });

    it("[CONTROL] rejects an unknown SKU and leaves stock unchanged", async () => {
      await expect(
        reserve(input({ sku: "UNKNOWN-SKU", quantity: 1 }))
      ).rejects.toThrow("OUT_OF_STOCK");

      expect(getAvailable(TENANT_A, "UNKNOWN-SKU")).toBe(0);
    });
  });

  describe("[BUSINESS][DEF-QTY] quantity must be a positive whole number", () => {
    // Every case here should be rejected with INVALID_QUANTITY.
    // The implementation has no validation, so most of these are accepted.
    it.each([
      ["zero", 0],
      ["negative", -1],
      ["fractional", 1.5],
      ["NaN", Number.NaN],
      ["negative infinity", Number.NEGATIVE_INFINITY],
      ["positive infinity", Number.POSITIVE_INFINITY],
    ])("rejects %s quantity with INVALID_QUANTITY and leaves stock unchanged", async (_label, quantity) => {
      await expect(reserve(input({ quantity }))).rejects.toThrow(/INVALID_QUANTITY/);

      expect(getAvailable(TENANT_A, SKU)).toBe(5);
    });

    it("[BUSINESS][DEF-QTY] a negative quantity must not increase stock", async () => {
      // We do not require a particular error here, only that stock is not inflated.
      await reserve(input({ quantity: -3 })).catch(() => undefined);

      expect(getAvailable(TENANT_A, SKU)).toBe(5);
    });

    it("[BUSINESS][DEF-QTY] a NaN quantity must not corrupt stock", async () => {
      await reserve(input({ quantity: Number.NaN })).catch(() => undefined);

      // NaN stock makes every later comparison false, so the store would accept any request.
      expect(Number.isNaN(getAvailable(TENANT_A, SKU))).toBe(false);
    });
  });

  describe("[BUSINESS][DEF-TTL] ttlMs must be a positive number", () => {
    it.each([
      ["zero", 0],
      ["negative", -1],
      ["NaN", Number.NaN],
    ])("rejects %s ttlMs with INVALID_TTL and leaves stock unchanged", async (_label, ttlMs) => {
      await expect(reserve(input({ ttlMs }))).rejects.toThrow(/INVALID_TTL/);

      expect(getAvailable(TENANT_A, SKU)).toBe(5);
    });
  });

  describe("[BUSINESS][DEF-KEY-EMPTY] idempotencyKey must not be empty", () => {
    it("rejects an empty idempotency key with INVALID_KEY and leaves stock unchanged", async () => {
      await expect(
        reserve(input({ idempotencyKey: "" }))
      ).rejects.toThrow(/INVALID_KEY/);

      expect(getAvailable(TENANT_A, SKU)).toBe(5);
    });
  });
});
