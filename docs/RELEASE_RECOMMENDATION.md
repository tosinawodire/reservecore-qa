# Production Release Recommendation

## Recommendation

**Do not release ReserveCore to the customer launch as it stands.**

The release gate should be based on risk, not on pass rate. "247 passing" does not outweigh one open security failure, and the failures in this scenario are not equal in weight. The release can only be reconsidered when the blockers below are fixed and verified.

## Why "most tests pass" is not a safety argument

- The passing tests show that the normal path works. They do not show that the failing paths are safe.
- A test suite with 247 passing tests can still have a critical security hole, if none of those tests tries the attack. Our own suite shows this: all 21 passing tests in this repository are `[CONTROL]` tests, and the tenant release defect was not visible until a cross-tenant test was written.
- One failing test of a stock invariant can outweigh the entire passing suite. The question is what the failing test protects.

## Evidence I would collect before deciding

1. **The three failing tests.** Their names, what they assert, and the actual values. Do not accept "3 failing" as a number; read each message.
2. **Whether the failures are real defects or test defects.** Each failing test should fail for the reason it describes, as this repository's suite does. A failure caused by a test setup mistake does not block the release.
3. **The intermittent failure.** Its exact assertion, the seed data and the number of runs in which it appeared.
4. **Coverage of the security paths.** Whether any test sends a request as tenant B against tenant A's IDs, and whether the GraphQL layer derives the tenant from authentication.
5. **Stock conservation in staging or production data.** Run the invariant check (available plus active reserved equals seeded stock) for every SKU. If it already fails, the defect is live.
6. **Production traffic shape for the launch.** Expected requests per second for the launch SKUs, the stock per SKU, and the typical quantity. This shows how likely the race is at launch.
7. **Rollback status.** Whether the current deployment can be rolled back without losing reservations.

## Release blockers

Each blocker is judged on blast radius, likelihood and reversibility.

| Blocker | Why it blocks | Blast radius | Reversible? |
|---|---|---|---|
| DEF-TENANT-RELEASE | Any tenant can cancel another business's holds. A security incident across customers. | All tenants | Partly: holds can be restored, but the breach and the trust damage cannot be reversed |
| DEF-RACE | Concurrent requests oversell at the moment of highest demand. The launch is exactly that moment. | All SKUs under load | No, for orders already taken |
| DEF-IDEM-TENANT | Tenant B can see tenant A's reservation data and gets a false result. | Any two tenants using the same key | Partly |
| DEF-QTY | A negative or NaN quantity corrupts stock for a SKU. Reachable through GraphQL. | One SKU per incident, but silent | Only with a full stock reconciliation |
| DEF-DOUBLE-RELEASE | Client retries inflate stock. Causes later oversells. | Per SKU, cumulative | Yes, with reconciliation |

**Blocking today:** DEF-TENANT-RELEASE, DEF-RACE, DEF-IDEM-TENANT, DEF-QTY. These four are blockers for any deployment that accepts traffic from more than one tenant or any traffic at launch volumes.

**Blocking for full release, but acceptable for a limited deployment with monitoring:** DEF-DOUBLE-RELEASE, DEF-PARTIAL, and the observations listed in the defect report.

The intermittent concurrency failure is a blocker, not a flaky test, until investigation proves otherwise (see below).

## How to investigate the intermittent concurrency failure

Treat it as a real race until proven otherwise. The race is in the code as written: the stock is read, the code awaits, and then it writes a stale value. A failure that appears sometimes is what an intermittent race looks like.

1. **Reproduce deterministically.** Do not rerun the test until it fails. Use the barrier (as in `tests/b-concurrency.test.ts`) to force the interleaving. If the barrier version fails every time, the defect is confirmed and no longer intermittent.
2. **Check the conservation invariant.** For the failing run, compare the seeded stock, the available stock and the sum of ACTIVE reservations. The invariant identifies the failure precisely: a mismatch means oversell, not a timing glitch.
3. **Read the logs with request IDs.** Find every request for the affected SKU in the failing window. Look for two requests that read the same stock value.
4. **Check the timing source.** Look for any shared state the test relies on, such as fake timers, global counters or ordering assumptions. A flaky test can hide a real defect, and a real defect can look like a flaky test.
5. **Fix, then prove.** The fix is an atomic check and write. Re-run the barrier tests, the conservation tests and the GraphQL concurrency test. Only when all are green should the intermittent label be removed.
6. **Do not close the investigation on "passed on re-run".** A re-run that passes proves nothing about a race.

## Conditions for a limited deployment

A limited deployment is acceptable only when all of the following are true:

1. **Security blockers are fixed and verified.** DEF-TENANT-RELEASE and DEF-IDEM-TENANT have passing tests in CI. The fix is reviewed.
2. **Quantity validation is in place.** DEF-QTY is fixed and tested at both the core and the GraphQL layer.
3. **The race is contained, not just hoped about.** Options:
   - Reservations for the launch SKUs use a database conditional update, so the oversell is blocked in the database.
   - If the fix is not ready, the launch is limited to a single SKU with per tenant stock caps, low concurrency, and a manual hold on purchases above the cap.
4. **Feature flag.** Reservations sit behind a flag that defaults to off. Only allow-listed tenants see it.
5. **Tenant allow list.** Start with 1 or 2 known tenants whose traffic is understood, with a named contact on each.
6. **Stock caps.** Each SKU has a maximum reservable quantity well below the real stock, so a race cannot exceed physical stock.
7. **Reconciliation job.** Runs every few minutes and checks the conservation invariant per SKU. It alerts on any mismatch and can freeze the SKU.
8. **Monitoring and alerts.** Alerts on: invariant mismatch, any `CONFLICT` spike, any cross-tenant `NOT_FOUND` spike (probing), and reservation error rate.
9. **Rollback plan.** The flag is the rollback. Turning it off stops new reservations. The rollback is tested in staging before launch day.
10. **Explicit sign off.** Named sign off from engineering (the lead) and product (the manager), with the known open risks written down.

If any of these conditions is not met, the recommendation is to postpone the reservation feature for the launch and launch without it, or to delay the launch.

## How to communicate the recommendation

### To the engineering lead

> Subject: ReserveCore release: not ready for launch, with a clear path
>
> We have 247 passing tests and 3 failing, plus one intermittent race. I recommend we do not ship the reservation path as it is.
>
> The most serious failure is a security issue: one tenant can release another tenant's reservation, and IDs are sequential, so they are easy to guess. The second is a race that lets us oversell under concurrent load. I reproduced it deterministically with a barrier test, and the conservation check shows 14 units of stock where there should be 5.
>
> The fixes are small for the security issue and a design change for the race. I'd like to pair on the atomic stock write, and I'd like the cross tenant and conservation tests as hard CI gates.
>
> I will re-run the full suite when the fixes are in and send you the result.

### To the product manager

> Subject: ReserveCore launch: we need a decision by tomorrow morning
>
> The reservation feature is not safe to launch in its current form. There is a security problem that would let one customer cancel another customer's holds, and a bug that can sell more units than we have when many customers buy at once. Both would show up as real customer harm during the launch.
>
> Options:
> 1. Delay the reservation feature and launch the rest of the product on time. This is my recommendation.
> 2. Launch the reservation feature to one or two known customers, with a stock cap and a feature flag, after the security fix is in. Oversell risk remains and must be monitored.
> 3. Full launch on the current code. I do not recommend this.
>
> If we choose option 2, I need the fixes merged and tested by a set time, and I need your sign off on the open risk.

## Summary of the decision logic

- The decision is about risk, not pass rate.
- Security defects that cross tenants block release.
- Race conditions that oversell block release at launch volume.
- Defects that can be reconciled block only a full release, not a limited one with monitoring.
- The recommendation changes when the blockers are fixed and verified, not when the test count goes up.
