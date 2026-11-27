// GraphQL contract tests.
// These run a small in-process GraphQL harness: buildSchema builds the schema
// from the contract, and graphql() parses, validates and executes each operation.
// The tenant comes from the context (set by authentication), never from the query.
import { describe, it, expect, beforeEach } from "vitest";
import { buildSchema, graphql, GraphQLError } from "graphql";
import { reserve, release, reset, seedStock, getAvailable } from "../src/reservation.js";
import type { Reservation } from "../src/reservation.js";

const SDL = /* GraphQL */ `
  enum ReservationStatus {
    ACTIVE
    RELEASED
    EXPIRED
  }

  type Stock {
    sku: ID!
    available: Int!
  }

  type Reservation {
    id: ID!
    sku: ID!
    quantity: Int!
    status: ReservationStatus!
    expiresAt: Float!
  }

  input ReserveStockInput {
    sku: ID!
    quantity: Int!
    idempotencyKey: String!
    ttlMs: Int!
  }

  type Query {
    stock(sku: ID!): Stock
  }

  type Mutation {
    reserveStock(input: ReserveStockInput!): Reservation!
    releaseReservation(reservationId: ID!): Reservation!
  }
`;

const schema = buildSchema(SDL);

const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";
const SKU = "SKU-1";

type Ctx = { tenantId?: string };

// Map the core's plain Error messages to GraphQL error codes.
// Anything unknown becomes INTERNAL_ERROR, so no internal detail leaks by accident.
const KNOWN_CODES = ["OUT_OF_STOCK", "NOT_FOUND", "CONFLICT", "INVALID_QUANTITY"];

function toGraphQLError(error: unknown): GraphQLError {
  const message = error instanceof Error ? error.message : "INTERNAL_ERROR";
  const code = KNOWN_CODES.includes(message) ? message : "INTERNAL_ERROR";
  return new GraphQLError(message, { extensions: { code } });
}

// The tenant must come from authentication. A missing tenant is rejected here.
function requireTenant(ctx: Ctx | undefined): string {
  if (!ctx?.tenantId) {
    throw new GraphQLError("Not authenticated", {
      extensions: { code: "UNAUTHENTICATED" },
    });
  }
  return ctx.tenantId;
}

// Convert the core's Reservation (which has tenantId and idempotencyKey) to the public shape.
function toPublic(r: Reservation) {
  return {
    id: r.id,
    sku: r.sku,
    quantity: r.quantity,
    status: r.status,
    expiresAt: r.expiresAt,
  };
}

const rootValue = {
  stock: (args: { sku: string }, ctx: Ctx) => {
    const tenantId = requireTenant(ctx);
    return { sku: args.sku, available: getAvailable(tenantId, args.sku) };
  },

  reserveStock: async (
    args: { input: { sku: string; quantity: number; idempotencyKey: string; ttlMs: number } },
    ctx: Ctx
  ) => {
    const tenantId = requireTenant(ctx);
    try {
      const reservation = await reserve({ tenantId, ...args.input });
      return toPublic(reservation);
    } catch (error) {
      throw toGraphQLError(error);
    }
  },

  releaseReservation: (args: { reservationId: string }, ctx: Ctx) => {
    const tenantId = requireTenant(ctx);
    try {
      return toPublic(release(tenantId, args.reservationId));
    } catch (error) {
      throw toGraphQLError(error);
    }
  },
};

// Run one operation as a given tenant. The tenant is in the context, not the query.
function run(source: string, variableValues: Record<string, unknown> = {}, tenantId?: string) {
  return graphql({
    schema,
    source,
    rootValue,
    contextValue: { tenantId } satisfies Ctx,
    variableValues,
  });
}

const RESERVE = /* GraphQL */ `
  mutation Reserve($input: ReserveStockInput!) {
    reserveStock(input: $input) {
      id
      sku
      quantity
      status
      expiresAt
    }
  }
`;

const RELEASE = /* GraphQL */ `
  mutation Release($reservationId: ID!) {
    releaseReservation(reservationId: $reservationId) {
      id
      status
    }
  }
`;

const STOCK = /* GraphQL */ `
  query Stock($sku: ID!) {
    stock(sku: $sku) {
      sku
      available
    }
  }
`;

function reserveVars(overrides: Partial<{ sku: string; quantity: number; idempotencyKey: string; ttlMs: number }> = {}) {
  return {
    input: {
      sku: SKU,
      quantity: 1,
      idempotencyKey: `gql-${Math.random().toString(36).slice(2)}`,
      ttlMs: 60_000,
      ...overrides,
    },
  };
}

beforeEach(() => {
  reset();
  seedStock(TENANT_A, SKU, 5);
  seedStock(TENANT_B, SKU, 5);
});

describe("GraphQL contract", () => {
  it("[CONTROL] schema matches the contract for types and nullability", () => {
    const reservation = schema.getType("Reservation") as import("graphql").GraphQLObjectType;
    const input = schema.getType("ReserveStockInput") as import("graphql").GraphQLInputObjectType;
    const mutation = schema.getMutationType()!;

    expect(reservation.getFields().quantity.type.toString()).toBe("Int!");
    expect(reservation.getFields().expiresAt.type.toString()).toBe("Float!");
    expect(input.getFields().ttlMs.type.toString()).toBe("Int!");
    expect(mutation.getFields().reserveStock.type.toString()).toBe("Reservation!");
  });

  it("[CONTROL] out of stock returns data null and a stable extensions.code", async () => {
    const result = await run(RESERVE, reserveVars({ quantity: 6 }), TENANT_A);

    expect(result.data).toBeNull();
    expect(result.errors?.[0]?.extensions?.code).toBe("OUT_OF_STOCK");
  });

  it("[SECURITY][DEF-QTY] a negative quantity must not increase stock through GraphQL", async () => {
    // Int! accepts -3 at the schema level. Business validation must reject it.
    // Assert the stock first, because that is the business damage.
    await run(RESERVE, reserveVars({ quantity: -3 }), TENANT_A);

    expect(getAvailable(TENANT_A, SKU)).toBe(5);
  });

  it("[SECURITY][DEF-TENANT-RELEASE] tenant B cannot release tenant A's reservation", async () => {
    const created = await run(RESERVE, reserveVars({ quantity: 2 }), TENANT_A);
    const reservationId = (created.data as { reserveStock: { id: string } }).reserveStock.id;

    const result = await run(RELEASE, { reservationId }, TENANT_B);

    // Correct result: an error with code NOT_FOUND, the same as an unknown id.
    expect(result.errors?.[0]?.extensions?.code).toBe("NOT_FOUND");
  });

  it("[BUSINESS][DEF-IDEM-CONFLICT] the same idempotency key with a different quantity returns CONFLICT", async () => {
    const key = "gql-order-1";
    await run(RESERVE, reserveVars({ quantity: 2, idempotencyKey: key }), TENANT_A);

    const result = await run(RESERVE, reserveVars({ quantity: 3, idempotencyKey: key }), TENANT_A);

    expect(result.errors?.[0]?.extensions?.code).toBe("CONFLICT");
  });

  it("[CONTROL] stock query is scoped to the authenticated tenant", async () => {
    await run(RESERVE, reserveVars({ quantity: 2 }), TENANT_A);

    const bStock = await run(STOCK, { sku: SKU }, TENANT_B);

    // Tenant B still has 5 units. Tenant A's reservation does not affect it.
    expect(bStock.data).toEqual({ stock: { sku: SKU, available: 5 } });
  });

  it("[CONTROL] a request with no authenticated tenant is rejected and changes nothing", async () => {
    const result = await run(RESERVE, reserveVars({ quantity: 2 }), undefined);

    expect(result.errors?.[0]?.extensions?.code).toBe("UNAUTHENTICATED");
    expect(getAvailable(TENANT_A, SKU)).toBe(5);
  });

  it("[BUSINESS][DEF-RACE] ten concurrent GraphQL reservations of 1 unit must not exceed stock", async () => {
    // Concurrent mutations go through the same code path as the unit tests.
    // No barrier is used, so this shows the race through the API layer.
    const results = await Promise.all(
      Array.from({ length: 10 }, () => run(RESERVE, reserveVars({ quantity: 1 }), TENANT_A))
    );

    const successes = results.filter((r) => !r.errors).length;

    expect(successes).toBe(5);
  });
});
