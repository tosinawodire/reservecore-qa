// Area E: reservation lifecycle and tenant isolation.
// Lifecycle rules: release and expiry restore stock exactly once.
// Tenancy rules: one tenant cannot touch another tenant's reservations.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  reserve,
  release,
  expire,
  reset,
  seedStock,
  getAvailable,
} from "../src/reservation.js";
import {
  captureSyncError,
  input,
  SKU,
  TENANT_A,
  TENANT_B,
} from "./helpers.js";

const START = new Date("2026-01-01T00:00:00Z");
const TTL = 60_000;

beforeEach(() => {
  reset();
  seedStock(TENANT_A, SKU, 5);
  seedStock(TENANT_B, SKU, 5);
});

describe("E. Lifecycle and tenancy", () => {
  describe("Lifecycle: release", () => {
    it("[CONTROL] releasing once restores the stock exactly", async () => {
      const reservation = await reserve(input({ quantity: 3 }));

      release(TENANT_A, reservation.id);

      expect(getAvailable(TENANT_A, SKU)).toBe(5);
      expect(reservation.status).toBe("RELEASED");
    });

    it("[BUSINESS][DEF-DOUBLE-RELEASE] a second release must be rejected", async () => {
      const reservation = await reserve(input({ quantity: 3 }));
      release(TENANT_A, reservation.id);

      const error = captureSyncError(() => release(TENANT_A, reservation.id));

      expect(error, "second release should throw").toBeDefined();
      expect(error?.message).toMatch(/ALREADY_RELEASED|INVALID_STATUS/);
    });

    it("[BUSINESS][DEF-DOUBLE-RELEASE] a second release must not change stock", async () => {
      const reservation = await reserve(input({ quantity: 3 }));
      release(TENANT_A, reservation.id);

      captureSyncError(() => release(TENANT_A, reservation.id));

      // Correct result: stock stays at 5. Actual result: the units are added again.
      expect(getAvailable(TENANT_A, SKU)).toBe(5);
    });
  });

  describe("Lifecycle: expiry", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(START);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("[CONTROL] expiry restores stock once and marks the reservation EXPIRED", async () => {
      const reservation = await reserve(input({ quantity: 3, ttlMs: TTL }));

      vi.setSystemTime(START.getTime() + TTL + 1);
      expire(Date.now());

      expect(reservation.status).toBe("EXPIRED");
      expect(getAvailable(TENANT_A, SKU)).toBe(5);
    });

    it("[CONTROL] one millisecond before expiresAt the reservation is still ACTIVE", async () => {
      const reservation = await reserve(input({ quantity: 3, ttlMs: TTL }));

      vi.setSystemTime(START.getTime() + TTL - 1);
      expire(Date.now());

      expect(reservation.status).toBe("ACTIVE");
      expect(getAvailable(TENANT_A, SKU)).toBe(2);
    });

    it("[CONTROL] exactly at expiresAt the reservation expires", async () => {
      const reservation = await reserve(input({ quantity: 3, ttlMs: TTL }));

      vi.setSystemTime(START.getTime() + TTL);
      expire(Date.now());

      expect(reservation.status).toBe("EXPIRED");
    });

    it("[CONTROL] repeated sweeper runs restore stock only once", async () => {
      await reserve(input({ quantity: 3, ttlMs: TTL }));

      vi.setSystemTime(START.getTime() + TTL + 1);
      expire(Date.now());
      expire(Date.now());
      expire(Date.now());

      expect(getAvailable(TENANT_A, SKU)).toBe(5);
    });

    it("[BUSINESS][DEF-DOUBLE-RELEASE] releasing an expired reservation must be rejected", async () => {
      const reservation = await reserve(input({ quantity: 3, ttlMs: TTL }));

      vi.setSystemTime(START.getTime() + TTL + 1);
      expire(Date.now());

      const error = captureSyncError(() => release(TENANT_A, reservation.id));

      expect(error, "release after expiry should throw").toBeDefined();
      expect(error?.message).toMatch(/ALREADY_RELEASED|INVALID_STATUS|EXPIRED/);
    });

    it("[BUSINESS][DEF-DOUBLE-RELEASE] a customer release after expiry must not add stock again", async () => {
      const reservation = await reserve(input({ quantity: 3, ttlMs: TTL }));

      vi.setSystemTime(START.getTime() + TTL + 1);
      expire(Date.now());
      captureSyncError(() => release(TENANT_A, reservation.id));

      // Correct result: stock is 5. Actual result: the 3 units are restored twice.
      expect(getAvailable(TENANT_A, SKU)).toBe(5);
    });

    it("[CONTROL] a customer release before the sweeper runs does not restore twice", async () => {
      // Single-threaded JavaScript cannot interleave these two calls, so the race is
      // modelled as an ordering. Here the customer releases first.
      const reservation = await reserve(input({ quantity: 3, ttlMs: TTL }));

      release(TENANT_A, reservation.id);
      vi.setSystemTime(START.getTime() + TTL + 1);
      expire(Date.now());

      expect(getAvailable(TENANT_A, SKU)).toBe(5);
    });

    it("[BUSINESS][DEF-DOUBLE-RELEASE] the sweeper running before a customer release must not double restore", async () => {
      // Same race, opposite order: the sweeper runs first, then the customer releases.
      const reservation = await reserve(input({ quantity: 3, ttlMs: TTL }));

      vi.setSystemTime(START.getTime() + TTL + 1);
      expire(Date.now());
      captureSyncError(() => release(TENANT_A, reservation.id));

      expect(getAvailable(TENANT_A, SKU)).toBe(5);
    });
  });

  describe("Tenancy", () => {
    it("[CONTROL] tenant A can release its own reservation", async () => {
      const reservation = await reserve(input({ tenantId: TENANT_A, quantity: 2 }));

      const released = release(TENANT_A, reservation.id);

      expect(released.status).toBe("RELEASED");
    });

    it("[CONTROL] tenant B sees its own stock, not tenant A's", () => {
      expect(getAvailable(TENANT_B, SKU)).toBe(5);
      expect(getAvailable(TENANT_A, SKU)).toBe(5);
    });

    it("[SECURITY][DEF-TENANT-RELEASE] tenant B must not release tenant A's reservation", async () => {
      const reservation = await reserve(input({ tenantId: TENANT_A, quantity: 2 }));

      // Correct result: tenant B gets the same error as an unknown id.
      expect(() => release(TENANT_B, reservation.id)).toThrow("NOT_FOUND");
    });

    it("[SECURITY][DEF-TENANT-RELEASE] tenant A's reservation stays ACTIVE after tenant B's attempt", async () => {
      const reservation = await reserve(input({ tenantId: TENANT_A, quantity: 2 }));

      captureSyncError(() => release(TENANT_B, reservation.id));

      expect(reservation.status).toBe("ACTIVE");
    });

    it("[SECURITY][DEF-ENUM] a cross-tenant release must look the same as an unknown id", async () => {
      const reservation = await reserve(input({ tenantId: TENANT_A, quantity: 2 }));

      const crossTenantError = captureSyncError(() => release(TENANT_B, reservation.id));
      const unknownIdError = captureSyncError(() => release(TENANT_B, "res-999999"));

      // Correct result: both calls fail with NOT_FOUND, so an attacker cannot learn which ids exist.
      expect(crossTenantError, "cross-tenant release should throw").toBeDefined();
      expect(crossTenantError?.message).toBe(unknownIdError?.message);
    });

    it("[SECURITY][DEF-ID] reservation ids must not be guessable", async () => {
      const first = await reserve(input({ tenantId: TENANT_A, quantity: 1 }));
      const second = await reserve(input({ tenantId: TENANT_B, quantity: 1 }));

      // Sequential ids let one tenant predict and target another tenant's reservations.
      expect(first.id).not.toMatch(/^res-\d+$/);
      expect(second.id).not.toMatch(/^res-\d+$/);
    });
  });
});
