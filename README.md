# ReserveCore QA Assessment

A test suite that challenges the ReserveCore inventory reservation contract, plus the defect report, GraphQL strategy and release recommendation.

**Result of the supplied implementation:** 60 tests, 21 pass, 39 fail. Every failure is a real defect in `src/reservation.ts`, and every `[CONTROL]` test passes. The implementation was not changed.

## Approach

1. **Read the business contract first.** Each test name cites a rule from the contract.
2. **Write controls before defects.** Every area has passing `[CONTROL]` tests that show the setup works. A failure is only meaningful when the matching control passes.
3. **Force concurrency, do not hope for it.** `tests/helpers.ts` has a barrier. It sits between the stock check and the stock write, so every request reads the stock before any request writes. No timers, no sleeps, no repeated runs.
4. **Assert the business outcome, not only the error.** Each rejection test also checks that stock is unchanged. Some tests check the invariant instead: available stock plus active reservations must equal the seeded stock.
5. **Tag every test.** Each name carries a defect ID such as `[DEF-RACE]` and a category: `[SECURITY]` for risks that cross a trust boundary, `[BUSINESS]` for incorrect behaviour, `[INVARIANT]` for conservation rules, and `[CONTROL]` for passing checks.
6. **Keep failing assertions honest.** No assertion was weakened, and the implementation was not changed. Where a test could fail for a setup reason, it checks the setup first.

## How to run

Requirements: Node.js 20 or later (tested with Node 26.13.1), npm.

```bash
npm install
npm test              # run the full suite once
npm run test:report   # same, with verbose per-test output
npm run typecheck     # TypeScript check, no emit
```

Run one area:

```bash
npx vitest run tests/b-concurrency.test.ts
npx vitest run -t "DEF-TENANT-RELEASE"
```

Expected output: 39 tests fail and 21 pass. The failing tests are the defects; they are supposed to fail.

## Defect ID map

| Defect ID | Category | Test file | Status |
|---|---|---|---|
| DEF-TENANT-RELEASE | SECURITY | e-lifecycle-tenancy, graphql.contract | Failing |
| DEF-RACE | BUSINESS | b-concurrency, graphql.contract | Failing |
| DEF-IDEM-TENANT | SECURITY | c-idempotency | Failing |
| DEF-QTY | BUSINESS | a-data-integrity, graphql.contract | Failing |
| DEF-DOUBLE-RELEASE | BUSINESS | e-lifecycle-tenancy | Failing |
| DEF-PARTIAL | BUSINESS | d-failure-recovery | Failing |
| DEF-IDEM-CONFLICT | BUSINESS | c-idempotency, graphql.contract | Failing |
| DEF-IDEM-RACE | BUSINESS | b-concurrency | Failing |
| DEF-MUTATE | BUSINESS | c-idempotency | Failing |
| DEF-TTL | BUSINESS | a-data-integrity | Failing |
| DEF-KEY-EMPTY | BUSINESS | a-data-integrity | Failing |
| DEF-ENUM | SECURITY | e-lifecycle-tenancy | Failing |
| DEF-ID | SECURITY | e-lifecycle-tenancy | Failing |

The full list of defects, with expected and actual values, is in `docs/DEFECT_REPORT.md`.

## Assumptions

These are also listed at the end of `docs/DEFECT_REPORT.md`.

- The tenant comes from authentication. The core receives `tenantId` as an argument, so it must check ownership itself.
- The brief does not name the validation and conflict error codes. The tests use `INVALID_QUANTITY`, `INVALID_TTL`, `INVALID_KEY`, `CONFLICT` and `ALREADY_RELEASED`, with regular expressions where the name was uncertain.
- An unknown SKU is treated as out of stock.
- Exact stock is allowed. A reservation expires when `now >= expiresAt`.
- Release and expiry run synchronously, so "racing" them is modelled as two orderings. The real race is across the `await` in `reserve`.
- The GraphQL harness maps core messages to error codes. The contract tests prove that mapping, and a production server must provide it too.

## What was not completed

- **No real GraphQL server, HTTP, authentication or database.** The GraphQL tests run `graphql-js` in process with a simple tenant context.
- **No GraphQL level fault injection.** The backend failure case is tested at function level only.
- **No real multi process concurrency.** The barrier models concurrent requests inside one process.
- **No load or performance testing.**
- **No tests for sweeper scheduling, or for seeding stock.**
- **No fix was applied.** The brief asked for findings, not a rewrite.
- **Dependencies.** Vitest and Vite were upgraded to current major versions so that `npm audit` reports 0 vulnerabilities. The suite results were unchanged after the upgrade.
- **The release recommendation is a judgment,** based on the scenario in the brief, not on a production run.

## Repo map

```
assessment/
├── README.md
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── .gitignore
├── src/
│   └── reservation.ts              supplied implementation, untouched
├── tests/
│   ├── helpers.ts                  barrier, input builders, error capture
│   ├── a-data-integrity.test.ts    boundaries and invalid input
│   ├── b-concurrency.test.ts       barrier based races and conservation
│   ├── c-idempotency.test.ts       keys, conflicts, tenant scope, mutation
│   ├── d-failure-recovery.test.ts  hooks that inject failures
│   ├── e-lifecycle-tenancy.test.ts release, expiry, tenancy, enumeration, ids
│   └── graphql.contract.test.ts    GraphQL harness, 8 tests
└── docs/
    ├── DEFECT_REPORT.md
    ├── GRAPHQL_STRATEGY.md
    └── RELEASE_RECOMMENDATION.md
```

## Part 7: engineering reflection

### 1. The most dangerous assumption in the implementation

The implementation assumes that nothing else can run between the stock check and the stock write. `reserve` reads the stock, awaits, and then writes a value computed before the await. Under concurrency, that assumption fails: every request reads the same stock, and each one writes a stale result. Stock goes down once while several reservations are created, so the books no longer balance.

It is dangerous because the code looks correct when read alone. Single request tests always pass. The failure only appears when requests interleave, and it does not need any test hook to appear: `reserve` awaits even when no hook is given.

The tests expose it in two ways. The barrier tests force every request to read the stock before any write, which makes the failure deterministic. The conservation test checks that available stock plus active reservations equals the seeded stock. With 10 concurrent requests for 1 unit against 5 units, the test reports 14 where it should report 5.

### 2. The test that gives the greatest confidence

The most valuable test is the conservation invariant under concurrency: "holds after ten concurrent 1-unit requests" in `tests/b-concurrency.test.ts`.

A happy path test checks one input and one output, so it can pass even when the system is wrong in general. The conservation test checks a law that must hold for every sequence of operations: no units are created or lost. It does not depend on which requests succeed or in what order. It catches the oversell, the stale write and the lost update in one assertion, and it still works when someone adds a new feature. It is also a good monitoring check in production, which a happy path test is not.

### 3. Automation strategy at one million reservations per day

One million reservations per day averages about 11.6 per second. Peak load will be several times higher, and reservations for a launch SKU can concentrate on a few stock rows. The strategy has five layers, each covering a different risk.

- **Unit tests.** Fast checks of pure rules: quantity, TTL, key validation, and the expiry boundary. Use property based tests (for example, `fast-check`) with random quantities, so the boundaries are covered without writing each case by hand. These run on every commit.
- **Integration tests.** The real store, with real database transactions, and the barrier replaced by real parallel workers. These prove the atomic write works and catch DEF-PARTIAL. Run on every merge to main.
- **Contract tests.** The GraphQL schema against the agreed contract, a breaking change check in CI, and consumer driven tests from the clients that call the API. Run on every change to the schema.
- **Concurrency tests.** Repeated parallel runs of the same SKU with the conservation check after each run, at more than one seed and concurrency level. Run nightly and before each release, because they are slower and need real parallelism.
- **Production verification.** A reconciliation job that checks the invariant per SKU every few minutes, synthetic reservations on a canary SKU, alerts on invariant mismatch, probing (cross tenant `NOT_FOUND` spikes) and conflict spikes, and a kill switch per SKU. These catch what the test environment cannot reproduce.

What I would not do: rely on one large end to end suite. It is slow, it flakes on timing, and it does not show which layer failed. The layers above give a fast signal on each commit, and a production check for everything the tests cannot reach.
