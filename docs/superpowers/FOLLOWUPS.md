# Deferred follow-ups (Phase 0 + Phase 1)

Captured during subagent-driven implementation + code review of the scheduling
correctness core. None block Phase 1; each names the phase that should pick it up.

## Scheduling / plugin
- **Through-the-route test for plugin handler glue.** The e2e integration test
  (`apps/site/test/integration.test.ts`) calls the libs directly; the plugin
  route handlers' own glue is not exercised at runtime: the `endUtc` computation,
  the `createdVia: "web"` hardcode, the route zod schemas, and the
  `SlotTakenError → { ok:false, error:"SLOT_TAKEN" }` mapping
  (`plugins/scheduling/src/plugin.ts`). Add a test invoking a route handler with a
  mock `RouteContext` (or a booted EmDash) — most valuable when the **public
  intake route** lands (intake-agent phase), since the route surface grows then.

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
