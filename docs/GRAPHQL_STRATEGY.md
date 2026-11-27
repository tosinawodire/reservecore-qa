# GraphQL Quality Strategy for ReserveCore

This strategy covers the risks that the TypeScript function tests cannot see. Those tests call `reserve` and `release` directly. The GraphQL layer adds error shaping, authentication, a tenant context, retries from clients, and a schema contract.

## Three layers of "success"

A GraphQL response can look successful and still hide a failed business operation. A test must check each layer separately.

| Layer | Question | How to check | Example of a false pass |
|---|---|---|---|
| **Protocol** | Did the request reach the server, get parsed, validate, and run? | HTTP status, `errors` key present or absent, schema validation. | A response with `data` and `errors` together is a partial success. Many clients treat any `data` as success. |
| **Payload** | Does the returned object match the contract, and is the business state in it correct? | Non null fields present, `status` is `ACTIVE`, `quantity` is what was requested. | A reservation returned by an idempotent replay can look valid, but it may belong to another tenant or another request. |
| **Effect** | Did the stored state change exactly as the business rule says? | Read the stock with a separate query, check the conservation invariant, check the status change in storage. | A mutation can return a reservation while stock was never deducted, which is the DEF-PARTIAL case. |

Rule: only the effect layer proves a business operation happened. A passing protocol and payload check is not enough.

## Six high value test cases

For each case: risk, setup, GraphQL operation, expected result, automation approach. Status shows whether the case runs in this repository.

### Case 1: errors and partial data

- **Risk.** A client treats a response with `data` as success, or misses an error because of a partial response. Clients may then show the customer an order that was never placed.
- **Setup.** Tenant A has 5 units of SKU-1.
- **Operation.**
  ```graphql
  mutation Reserve($input: ReserveStockInput!) {
    reserveStock(input: $input) { id sku quantity status expiresAt }
  }
  ```
  Variables: quantity 6.
- **Expected result.** `data` is `null` (because the field is non null, GraphQL nulls the parent). `errors[0].extensions.code` is `OUT_OF_STOCK`. No reservation exists and stock is still 5.
- **Automation approach.** Contract test on every build, asserting the error shape and `data` null. Repository: `tests/graphql.contract.test.ts`, "[CONTROL] out of stock returns data null and a stable extensions.code". **Executable, and passing.**

### Case 2: authentication and tenant isolation

- **Risk.** A caller passes a different tenant ID in the query or in a variable, or uses another tenant's reservation ID.
- **Setup.** Tenant A reserves 2 units through GraphQL and gets reservation ID `R`. Tenant B is authenticated and has its own context.
- **Operation.**
  ```graphql
  mutation Release($reservationId: ID!) {
    releaseReservation(reservationId: $reservationId) { id status }
  }
  ```
  Variables: `reservationId: R`, sent with tenant B's context.
- **Expected result.** An error with `extensions.code` of `NOT_FOUND`, the same as an unknown ID. Reservation `R` stays ACTIVE.
- **Automation approach.** Contract test in CI, and a second test that also sends a `tenantId` field in the input to confirm it is ignored. Repository: `tests/graphql.contract.test.ts`, "[SECURITY][DEF-TENANT-RELEASE] tenant B cannot release tenant A's reservation". **Executable, and failing (DEF-TENANT-RELEASE).**

### Case 3: concurrent mutations

- **Risk.** Several reservations for the same SKU arrive at the same time through the API. Each one passes the check before any write.
- **Setup.** Tenant A has 5 units of SKU-1.
- **Operation.** Ten `reserveStock` mutations sent in parallel, each for 1 unit with a unique idempotency key.
- **Expected result.** Exactly 5 succeed, 5 return `OUT_OF_STOCK`, and stock ends at 0. The conservation invariant holds.
- **Automation approach.** Integration test against a real server in CI, with the same parallel run repeated across several seeds. In this repository, the barrier version is in the `b-concurrency` suite, and the GraphQL version runs without a barrier to show the defect through the API. **Executable, and failing (DEF-RACE).**

### Case 4: client retries and idempotency

- **Risk.** A mobile client retries after a timeout. The retry carries the same key, but the client may also reuse a key with a changed quantity. Either case must not reserve twice, and a changed payload must not silently return the old result.
- **Setup.** Tenant A has 5 units.
- **Operation.** Send `reserveStock` with key `K` and quantity 2. Then send it again with key `K` and quantity 3.
- **Expected result.** The first call succeeds. The second returns an error with `extensions.code` `CONFLICT`. Stock is 3 (not 0 and not 2).
- **Automation approach.** Contract test for the conflict path, plus a retry test for the same key and same payload (which must return the same reservation and deduct once). The same-payload retry is covered in `tests/c-idempotency.test.ts` at the function level, not through GraphQL. **Conflict case executable and failing (DEF-IDEM-CONFLICT). Same-payload retry at function level, passing.**

### Case 5: schema validation and contract

- **Risk.** The schema drifts from the contract, for example a field becomes nullable or `Int` becomes `Float`. Clients break without any test failing.
- **Setup.** Load the SDL from the contract file.
- **Operation.** Introspect the schema and compare the types and nullability of `Reservation`, `ReserveStockInput`, and the mutation return types. Also send a negative quantity to check the range rules.
- **Expected result.** The types match the contract exactly. A negative quantity passes `Int!` at the schema level, so business validation must reject it.
- **Automation approach.** Schema snapshot test on every build, with a breaking-change check in CI. Repository: `tests/graphql.contract.test.ts`, "[CONTROL] schema matches the contract for types and nullability" (**passing**), and "[SECURITY][DEF-QTY] a negative quantity must not increase stock through GraphQL" (**failing**).

### Case 6: backend failure behaviour

- **Risk.** The backend fails partway through a mutation (after the stock write, before the reservation is stored). The API must not return a success, and stock must not change.
- **Setup.** Inject a failure after the stock write, using a test hook or a fault proxy in the staging environment.
- **Operation.** Send `reserveStock` once with the failure injected, then retry with the same key and no failure.
- **Expected result.** The first call returns an error, not a reservation. Stock is unchanged after the failure. The retry deducts exactly once, so stock is the original minus the quantity.
- **Automation approach.** A fault injection test in staging, and a reconciliation check after each run. In this repository, the same behaviour is tested at function level in `tests/d-failure-recovery.test.ts`. The GraphQL version is **specified only**. The harness does not inject faults through GraphQL resolvers, so this case is not executable here. **Function level version executable and failing (DEF-PARTIAL).**

## What is executable in this repository

| Case | Executable here | Result |
|---|---|---|
| 1. Errors and partial data | Yes | Passing |
| 2. Authentication and tenant isolation | Yes | Failing (security) |
| 3. Concurrent mutations | Yes | Failing (business) |
| 4. Client retries and idempotency | Conflict case, yes. Same-payload retry at function level | Failing (conflict), passing (retry) |
| 5. Schema validation and contract | Yes | Passing (schema), failing (negative quantity) |
| 6. Backend failure behaviour | Function level only. GraphQL level is specified | Failing (function level) |

The GraphQL harness runs the real `graphql-js` schema and executor in process. It does not start a server, use HTTP, or talk to a database. Those are the parts a production contract test would add.
