# ReserveCore Defect Report

Test run used for every number in this report: `npm test` on the supplied `src/reservation.ts`, unchanged. Result: 60 tests, 21 pass, 39 fail. Every failing test is tagged with a defect ID. Every `[CONTROL]` test passes, which shows that the test setup is sound and the failures come from the implementation.

## How the ranking was decided

Each finding is judged on three factors. The most important is first.

1. **Blast radius.** How many tenants, customers or stock units are affected if the defect fires?
2. **Likelihood.** How easily can a normal client, a retry, a sweeper run or a malicious tenant trigger it?
3. **Reversibility.** Can the damage be repaired by a reconciliation job, or is it lost (an oversold order, a leaked record, a cancelled hold)?

Security defects that let one tenant act on another tenant's data are ranked above business defects with similar numbers, because the blast radius crosses business boundaries and the trust model is broken.

## Top five findings, in the order engineering should fix them

| Rank | ID | Title | Type | Severity |
|---|---|---|---|---|
| 1 | DEF-TENANT-RELEASE | Any tenant can release another tenant's reservation | SECURITY | Critical |
| 2 | DEF-RACE | Concurrent requests oversell limited stock | BUSINESS | Critical |
| 3 | DEF-IDEM-TENANT | Idempotency keys are not scoped to a tenant | SECURITY | High |
| 4 | DEF-QTY | Quantity is not validated (negative and NaN corrupt stock) | BUSINESS | High |
| 5 | DEF-DOUBLE-RELEASE | A reservation can be released twice and restore stock twice | BUSINESS | High |

### Why this order

- **Rank 1** is first because one authenticated tenant can cancel another business's holds. The reservation IDs are sequential (`res-1`, `res-2`), so the IDs are easy to guess. The fix is small: check the caller's tenant before the release. It should ship before anything else.
- **Rank 2** is the most damaging business defect. It fires under the exact load the product is built for. Customers are sold units that do not exist. Once orders are taken, the damage cannot be undone. The fix needs a real design change: the check and the write must be one atomic step.
- **Rank 3** is ranked above the quantity defect because it leaks data across tenants. Keys such as `order-1` are common, so collisions are likely once two tenants use the service. Tenant B also gets a wrong result: a reservation that does not exist in its own stock.
- **Rank 4** is a one-line validation fix, but the damage is permanent. A NaN quantity sets stock to NaN, after which every comparison is false and the SKU accepts unlimited orders. The GraphQL `Int!` type does not stop negative numbers, so this is reachable through the API.
- **Rank 5** is ranked last because it needs a caller to repeat a release (a client retry or a sweeper race). The damage is still real: stock is inflated each time, and that inflated stock later causes oversells. Reconciliation can detect it.

Two other defects are close to rank 5 and are listed under "Additional observations". DEF-PARTIAL should be fixed as part of the atomic write in rank 2.

---

## 1. DEF-TENANT-RELEASE: any tenant can release another tenant's reservation

**Severity:** Critical (security). **Type:** SECURITY.

**Description.** `release(tenantId, reservationId)` never reads its `tenantId` argument. It looks up the reservation by ID alone and then restores the stock of the reservation's real owner. Any caller who knows an ID can cancel any tenant's hold. The error for a foreign ID is also different from the error for an unknown ID, which lets a caller probe which IDs exist (DEF-ENUM).

**Business requirement violated.** "One tenant cannot access, modify, or release another tenant's reservations." and "Operations must respect the authenticated tenant's identity."

**Reproduction steps.**
1. Tenant A seeds 5 units and reserves 2 (`res-1`).
2. Tenant B calls `release("tenant-b", "res-1")`.
3. The call succeeds. The reservation is RELEASED and tenant A's stock is restored.

**Supporting tests.**
- `tests/e-lifecycle-tenancy.test.ts`: "[SECURITY][DEF-TENANT-RELEASE] tenant B must not release tenant A's reservation"
- `tests/e-lifecycle-tenancy.test.ts`: "[SECURITY][DEF-TENANT-RELEASE] tenant A's reservation stays ACTIVE after tenant B's attempt"
- `tests/graphql.contract.test.ts`: "[SECURITY][DEF-TENANT-RELEASE] tenant B cannot release tenant A's reservation"

**Expected versus actual.**
- Expected: tenant B's release throws `NOT_FOUND`. Actual: `expected [Function] to throw an error`. No error is thrown.
- Expected: reservation status stays `ACTIVE` after tenant B's attempt. Actual: `expected 'RELEASED' to be 'ACTIVE'`.
- GraphQL: expected error code `NOT_FOUND`. Actual: `expected undefined to be 'NOT_FOUND'`, which means the release succeeded.

**Impact.** A tenant can cancel another business's holds, which lets that business oversell or lets the attacker read and change another business's inventory state. Reservation IDs are sequential, so an attacker can enumerate them. This is a cross-business security incident.

**Recommended fix.**
1. In `release`, load the reservation and return `NOT_FOUND` when `reservation.tenantId !== tenantId`. Use the same error for both missing and foreign IDs.
2. Derive `tenantId` from authentication in every resolver, never from client input.
3. Add the cross-tenant tests to the release gate in CI.

---

## 2. DEF-RACE: concurrent requests oversell limited stock

**Severity:** Critical. **Type:** BUSINESS.

**Description.** `reserve` reads the stock, then awaits, then writes `available - quantity`. The write uses the value read before the await. Any request that starts during that await reads the same old value, so every request passes the check and every write overwrites the others. Stock is decremented once, but several reservations are created. The defect happens even with no test hooks, because `await hooks.beforeCommit?.()` yields even when the hook is absent.

**Business requirement violated.** "Concurrent requests must never reserve more units than are available." and "Inventory must never become negative."

**Reproduction steps.** Run `npx vitest run tests/b-concurrency.test.ts`. The barrier forces every request to read the stock before any write, so the result is the same every run.
1. Seed 5 units.
2. Run 10 concurrent reservations of 1 unit each, with the barrier as `beforeCommit`.
3. Count the fulfilled results and read the stock.

**Supporting tests.**
- `tests/b-concurrency.test.ts`: "allows only one reservation to succeed" (two requests for 3 units)
- `tests/b-concurrency.test.ts`: "keeps stock and reservations in balance (available + reserved = 5)"
- `tests/b-concurrency.test.ts`: "allows at most 5 reservations to succeed" (ten requests for 1 unit)
- `tests/b-concurrency.test.ts`: "holds after ten concurrent 1-unit requests" (conservation invariant)
- `tests/b-concurrency.test.ts`: "ten concurrent calls without any hook still break conservation"
- `tests/graphql.contract.test.ts`: "ten concurrent GraphQL reservations of 1 unit must not exceed stock"

**Expected versus actual, with numbers from the run.**

| Scenario | Expected | Actual |
|---|---|---|
| 2 requests for 3 units, stock 5 | 1 fulfilled, stock 2 | `expected 2 to be 1` (2 fulfilled). Stock 2, but 6 units reserved |
| Conservation, 2 × 3 units | available + reserved = 5 | `expected 8 to be 5` (2 + 6) |
| 10 requests for 1 unit, stock 5 | 5 fulfilled | `expected 10 to be 5` (10 fulfilled) |
| Conservation, 10 × 1 unit | available + reserved = 5 | `expected 14 to be 5` (4 + 10) |
| Conservation, no hooks, 10 × 1 unit | available + reserved = 5 | `expected 14 to be 5` (4 + 10) |
| GraphQL, 10 concurrent | 5 successes | `expected 10 to be 5` |

**Impact.** At peak, customers are sold units that do not exist. Orders cannot be fulfilled and must be cancelled after the customer has paid. The conservation check is the clearest signal: the system's own books show 14 units of stock when there were 5. This directly threatens revenue and customer trust, and it cannot be reversed for orders already taken.

**Recommended fix.** Make the check and the write one atomic operation. Options, from simplest to most robust:
1. Use a single database conditional update, such as `UPDATE stock SET available = available - ? WHERE sku = ? AND available >= ?`, and check the affected row count.
2. Hold a row lock (`SELECT ... FOR UPDATE`) for the whole reservation transaction.
3. In a single process only, run the reservation through a per-SKU queue. This is not a fix for multiple instances.

Re-run the conservation tests after the fix. They must stay green under the barrier.

---

## 3. DEF-IDEM-TENANT: idempotency keys are not scoped to a tenant

**Severity:** High (security and data exposure). **Type:** SECURITY.

**Description.** `requestKeys` is keyed only by `idempotencyKey`, not by tenant. If tenant B sends a key that tenant A used, `reserve` returns tenant A's reservation object. Tenant B's request is never processed: its stock is not deducted, and it gets back a reservation that belongs to another tenant.

**Business requirement violated.** "Idempotency keys are scoped to a tenant." and "One tenant cannot access ... another tenant's reservations."

**Reproduction steps.**
1. Tenant A reserves 1 unit with key `shared-key`.
2. Tenant B reserves 1 unit with key `shared-key`.
3. Tenant B's result has `tenantId: 'tenant-a'`, and tenant B's stock is still 5.

**Supporting tests.**
- `tests/c-idempotency.test.ts`: "tenant B receives its own reservation when it reuses tenant A's key"
- `tests/c-idempotency.test.ts`: "tenant B's stock is deducted for tenant B's own request"

**Expected versus actual.**
- Expected `resB.tenantId` to be `tenant-b`. Actual: `expected 'tenant-a' to be 'tenant-b'`.
- Expected tenant B's stock to be 4. Actual: `expected 5 to be 4`.

**Impact.** Tenant B sees another tenant's reservation, including its ID, SKU and quantity. Tenant B believes it has a hold when it does not, so it can take an order it cannot fulfil. Keys such as `order-1` are predictable, so this can happen by accident between two businesses.

**Recommended fix.** Change the key to a composite of tenant and key: `requestKeys.get(\`${tenantId}:${idempotencyKey}\`)`. Also store the request fingerprint (see DEF-IDEM-CONFLICT in the observations) so the same key with a different payload is rejected.

---

## 4. DEF-QTY: quantity is not validated

**Severity:** High. **Type:** BUSINESS.

**Description.** `reserve` only checks `input.quantity > available`. That check is false for 0, negative numbers, fractions and NaN, so these values are accepted:
- A negative quantity increases stock. (`available - (-3)`)
- A fractional quantity puts fractions into stock.
- NaN makes stock NaN. Every later `quantity > NaN` is false, so the SKU accepts unlimited reservations.
- Negative infinity makes stock Infinity.
- Positive infinity is rejected, but with `OUT_OF_STOCK` instead of a validation error.

**Business requirement violated.** "Reservations must use positive, whole-number quantities." and "Inventory must never become negative."

**Reproduction steps.** Seed 5 units, then call `reserve` with quantity `-3`, then read the stock.

**Supporting tests.**
- `tests/a-data-integrity.test.ts`: "rejects zero / negative / fractional / NaN / negative infinity / positive infinity quantity with INVALID_QUANTITY" (6 cases)
- `tests/a-data-integrity.test.ts`: "a negative quantity must not increase stock"
- `tests/a-data-integrity.test.ts`: "a NaN quantity must not corrupt stock"
- `tests/graphql.contract.test.ts`: "a negative quantity must not increase stock through GraphQL"

**Expected versus actual.**
- Quantity `-3`: expected stock 5, actual `expected 8 to be 5`.
- Quantity NaN: expected stock to be a number, actual `expected true to be false` (stock is NaN).
- Quantity `Infinity`: expected `INVALID_QUANTITY`, actual `OUT_OF_STOCK`.
- Quantities `0`, `-1`, `1.5`, `NaN`, `-Infinity`: expected rejection, actual `promise resolved`.

**Impact.** A client bug or a malicious GraphQL caller can inflate stock or switch off the stock check for a SKU. The GraphQL schema accepts negative values because `Int!` only checks the type, not the range. This damage is silent and spreads to every later reservation of that SKU.

**Recommended fix.** Validate at the top of `reserve`, before any read or write: `Number.isInteger(quantity) && quantity > 0`, and `Number.isFinite(ttlMs) && ttlMs > 0`, and `idempotencyKey.trim() !== ""`. Return `INVALID_QUANTITY`, `INVALID_TTL` and `INVALID_KEY`. Add the same checks to the GraphQL layer, and add a stock sanity check (stock must be a finite whole number) to the monitoring.

---

## 5. DEF-DOUBLE-RELEASE: a reservation can be released twice

**Severity:** High. **Type:** BUSINESS.

**Description.** `release` never checks the reservation's status. Calling it again restores the stock again. The sweeper has the same problem: `expire` checks for ACTIVE before it calls `release`, but a customer release after expiry runs `release` without any check.

**Business requirement violated.** "Releasing a reservation must restore its inventory exactly once." "Expired reservations must restore inventory exactly once." "A released reservation cannot be released again."

**Reproduction steps.**
1. Seed 5 units, reserve 3 units.
2. Release the reservation twice.
3. Read the stock: it is 8, not 5.

The same happens when the sweeper expires the reservation and then the customer releases it.

**Supporting tests.**
- `tests/e-lifecycle-tenancy.test.ts`: "[BUSINESS][DEF-DOUBLE-RELEASE] a second release must be rejected"
- `tests/e-lifecycle-tenancy.test.ts`: "[BUSINESS][DEF-DOUBLE-RELEASE] a second release must not change stock"
- `tests/e-lifecycle-tenancy.test.ts`: "[BUSINESS][DEF-DOUBLE-RELEASE] releasing an expired reservation must be rejected"
- `tests/e-lifecycle-tenancy.test.ts`: "[BUSINESS][DEF-DOUBLE-RELEASE] a customer release after expiry must not add stock again"
- `tests/e-lifecycle-tenancy.test.ts`: "[BUSINESS][DEF-DOUBLE-RELEASE] the sweeper running before a customer release must not double restore"

**Expected versus actual.** Expected stock 5 after any number of releases. Actual stock 8 (3 units restored twice). A second release should throw. Actual: it does not throw.

**Impact.** Client retries of a release, which are common, inflate stock silently. Inflated stock causes oversells later, and the defect is hard to trace back to its source.

**Recommended fix.** In `release`, throw `ALREADY_RELEASED` when the status is not ACTIVE. Check and update the status in the same atomic step as the stock write (see DEF-RACE). Make `expire` and `release` share one code path so the rule lives in one place.

---

## Additional observations

These are real defects but ranked below the top five. Several of them are fixed by the same changes.

| ID | Finding | Evidence | Fix with |
|---|---|---|---|
| DEF-PARTIAL | A failure after the stock write leaves stock deducted with no reservation. A client retry then deducts a second time. | `d-failure-recovery`: stock 3 after the failed attempt (expected 5). Retry leaves 1 (expected 3). | DEF-RACE: use one transaction |
| DEF-IDEM-CONFLICT | The same key with a different quantity or SKU returns the old reservation with no error. | `c-idempotency`: resolves instead of rejecting with `CONFLICT`. | Store a request fingerprint with the key |
| DEF-MUTATE | Returned reservation objects are live references to stored state. Editing one changes what a retry returns. | `c-idempotency`: a retry returns `quantity 99` (expected 3). | Return copies, or make the store immutable |
| DEF-TTL | `ttlMs` of 0, negative or NaN is accepted. `expiresAt` becomes past or NaN, so the reservation expires at once or never. | `a-data-integrity`: resolves instead of rejecting with `INVALID_TTL`. | DEF-QTY validation |
| DEF-KEY-EMPTY | An empty idempotency key is accepted and shared by every empty-key request. | `a-data-integrity`: resolves instead of rejecting with `INVALID_KEY`. | DEF-QTY validation |
| DEF-ENUM | A cross-tenant release and an unknown ID produce different results, which reveals which IDs exist. | `e-lifecycle-tenancy`: "cross-tenant release should throw". | DEF-TENANT-RELEASE |
| DEF-ID | Reservation IDs are sequential (`res-1`, `res-2`). | `e-lifecycle-tenancy`: `expected 'res-1' not to match /^res-\d+$/`. | Use random IDs such as UUIDv4 |

---

## Assumptions

1. **Tenant identity** comes from the authenticated context. The core API receives `tenantId` as an argument, so the tests assume the caller passes the authenticated tenant, and that the core must enforce ownership itself.
2. **Error codes.** The brief does not define codes for validation or conflict errors. The tests use `INVALID_QUANTITY`, `INVALID_TTL`, `INVALID_KEY`, `CONFLICT` and `ALREADY_RELEASED`. Where the wording was uncertain, a regular expression accepts several names.
3. **Unknown SKU** returns `OUT_OF_STOCK`. The brief does not say otherwise, so the test only checks that the request is rejected and stock is unchanged.
4. **Exact stock** (quantity equal to available) is allowed.
5. **Expiry boundary.** A reservation expires when `now >= expiresAt`. The tests check both sides of the boundary.
6. **Concurrency model.** The code is single process and in memory. JavaScript runs one synchronous block at a time, so a "release racing the sweeper" is modelled as two orderings, not a real interleaving. The real race is across the `await`.
7. **GraphQL error codes** are produced by a small adapter in the test harness, which maps core messages to codes. The GraphQL contract tests therefore prove the adapter's shape, and the production server must own the same mapping.
