# Deferred follow-ups (Phase 0 + Phase 1)

Captured during subagent-driven implementation + code review of the scheduling
correctness core. None block Phase 1; each names the phase that should pick it up.

> An adversarial 4-lens review of the whole branch (correctness, deploy-realism,
> security, test-integrity) ran after Phase 1. It found and FIXED two Criticals
> (D1 introspector — commit `e6cc1c2`; sweep TOCTOU — `f3cc33c`) and the
> now-items (input bounds / error-wrap / tenant-from-env + first route-handler
> tests — `098e185`). The items below are what that review DEFERRED, with the
> phase/prerequisite that should pick each up.

## MUST confirm before/at first real deploy
- **Real-D1 introspector smoke test (Critical, verified-but-unreproducible-in-CI).**
  `e6cc1c2` replaced kysely-d1's stock `SqliteIntrospector` (whose
  `pragma_table_info` cross-join real Cloudflare D1 *rejects*) with a ported
  D1-safe `D1Introspector`. miniflare ACCEPTS the old cross-join, so no CI test
  can prove the fix against the real failure. **Run a real-D1 smoke test**
  (`wrangler d1 execute` against a deployed DB, or a deploy + first-request
  check) confirming `ensureSchema` migrates cleanly on a fresh production D1.

## Scheduling / plugin
- **Through-the-route test for plugin handler glue.** ✅ DONE in `098e185`
  (`plugins/scheduling/test/plugin.test.ts` invokes the hold/confirm/cancel
  handlers directly: free-slot, SLOT_TAKEN, BOOKING_TOO_LARGE, garbage-date,
  confirm/cancel). Kept here for history. Note the test relies on a `__setTestEnv`
  seam (the `cloudflare:workers` `env` is undefined under vitest-pool-workers; it
  is populated in production) and a test-only `better-sqlite3` stub alias in
  `vitest.config.ts` — both inert in the production build.

## Security — escalates when the PUBLIC intake route lands (intake-agent phase)
The three current routes are authenticated-by-default, which contains these. A
`public: true` intake route removes that containment — address ALL before shipping it:
- **Tenant isolation.** Indexes are `(resource_id, cell_start)` and `UNIQUE(idem_key)`
  — NOT tenant-scoped. Contained today by single-tenant-per-deploy. Before
  multi-tenant/public-intake: scope to `(tenant_id, resource_id, cell_start)` and
  `(tenant_id, idem_key)`, and scope `hold`'s idem pre-check by tenant. (`tenant_id`
  is now sourced from `env.TENANT_ID`, not client input, as of `098e185`.)
- **idemKey as a capability.** Booking id is `bk_<idemKey>` and idemKey is
  client-supplied → guessable/enumerable, and an unscoped replay can return
  another booking's id. Mint server-side opaque idemKeys/ids; treat any client
  idempotency token as opaque + tenant-scoped, never as the booking id.
- **Webhook signature verification + caller-scoped ownership** on the public
  intake route (per PLATFORM_SPEC.v2 §5.3) — none exist yet.

## Routing / integration (intake-agent phase)
- **Routes are unreachable by the intended automated caller.** hold/confirm/cancel
  require an EmDash admin session (browser+CSRF) or an admin-scoped API token; the
  intake agent / web UI has no path in. The public intake route (a later task) is
  the intended entry. Until then these routes are admin-only by design.

## Payments phase (when `held → pending_payment` is introduced)
- **`pending_payment` hold expiry.** `@smb/sweep`'s `runSweep` targets only
  `status='held'`. Nothing writes `pending_payment` or an `expires_at` on it
  today, so this is correct now (tripwire already in `sweep.ts` docstring). When
  payments add a `held → pending_payment` transition, decide whether stale
  `pending_payment` rows must also expire (and whether they carry `expires_at`).

## Multi-tenant / SaaS pivot (out of scope for single-tenant-per-deploy)
- **Tenant-scoped idempotency.** `hold`'s idempotency lookup and `sched_idem` are
  keyed on `idem_key` alone. Correct under single-tenant-per-deployment; revisit
  (index on `(tenant_id, idem_key)`) if multi-tenant. (See Security above — same
  underlying change.)

## Test-integrity / coverage gaps (lower priority; from the test-integrity lens)
- **`ensureSchema` race-recovery has zero runtime coverage.** The "concurrent"
  test always takes the no-op path; the `RACE_RE`/10s-wait/rethrow logic
  (`packages/db/src/ensureSchema.ts`) is never exercised. Force the race branch in
  a test, or adopt EmDash's cheaper `getAppliedMigrationCount` fast-path (which
  also sidesteps the introspection cost per cold isolate).
- **`requiredCells` vs `occupiedCellStarts` divergence on a non-grid-aligned
  start** is unvalidated on the route; the hold route never calls
  `assertGridMultiples` (from `@smb/tenant-config`, currently wired into nothing).
  Consider validating grid-alignment at the route or config-load boundary.

## Cron trigger (operational, confirm-at-deploy — from PLATFORM_SPEC.v2 §15)
- **Cron Trigger free-tier availability.** Cloudflare's own docs are internally
  inconsistent about Cron Triggers on the Workers Free plan. The site is wired
  with `triggers.crons: ["* * * * *"]`; verify on the real client account at first
  deploy. Worst case: Workers Paid (~$5/mo) or a cheap external 1-min ping to a
  sweep route. **The sweep is the ONLY hold-expiry mechanism** (EmDash's own cron
  is request-driven, dead at zero traffic), so if the trigger doesn't fire, holds
  never expire — confirm it runs in production.
- **compatibility_date pinning.** Tests pin `2026-02-24` but the installed workerd
  caps at `2024-12-30` and falls back, so "tested at 2026-02-24" is not actually
  true. Pin to a date the deployed workerd honors, or document the gap.
- **OAuthProvider `/.well-known/*` path clash check** (Phase 7, owner MCP) — verify
  OAuthProvider's well-known paths don't collide with EmDash's `/.well-known/oauth-*`.

## Payments phase (when `held → pending_payment` is introduced)
- **`pending_payment` hold expiry.** `@smb/sweep`'s `runSweep` targets only
  `status='held'`. Nothing writes `pending_payment` or an `expires_at` on it
  today, so this is correct now (tripwire already in `sweep.ts` docstring). When
  payments add a `held → pending_payment` transition, decide whether stale
  `pending_payment` rows must also expire (and whether they carry `expires_at`).

## Multi-tenant / SaaS pivot (out of scope for single-tenant-per-deploy)
- **Tenant-scoped idempotency.** `hold`'s idempotency lookup and `sched_idem` are
  keyed on `idem_key` alone. Correct under single-tenant-per-deployment; revisit
  (index on `(tenant_id, idem_key)`) if multi-tenant.

## Cron trigger (operational, confirm-at-deploy — from PLATFORM_SPEC.v2 §15)
- **Cron Trigger free-tier availability.** Cloudflare's own docs are internally
  inconsistent about Cron Triggers on the Workers Free plan. The site is wired
  with `triggers.crons: ["* * * * *"]`; verify on the real client account at first
  deploy. Worst case: Workers Paid (~$5/mo) or a cheap external 1-min ping to a
  sweep route.
- **OAuthProvider `/.well-known/*` path clash check** (Phase 7, owner MCP) — verify
  OAuthProvider's well-known paths don't collide with EmDash's `/.well-known/oauth-*`.
