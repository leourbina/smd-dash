# Platform Spec — AI-Enabled SMB Suite on EmDash

> **What this is:** a build plan for an EmDash-based, deploy-per-client platform for small businesses (clinics, salons, consultancies, trades) in LatAm. Each client gets the **same codebase deployed into their own Cloudflare account** (single-tenant per deployment). Not self-serve SaaS — but architected so a SaaS pivot stays cheap.
>
> **This version is grounded on verified EmDash facts** (the repo's `creating-plugins` SKILL.md + storage reference, fetched May 2026). An earlier draft assumed plugins could enforce DB constraints in sandboxed storage and that scheduling needed a separate Durable Object worker — both wrong. See §15 for what changed and what is still unverified.

## How to use this with Claude Code

1. Execute in the **Build Phases** order (§13). Phase 1 (scheduling, with the no-double-book test) is the correctness core and the main risk — build and test it before any UI.
2. **Authoritative source for the plugin API is the EmDash skill files in the scaffolded repo** (`skills/creating-plugins/SKILL.md` and `references/*.md`). EmDash is v0.1.0 and will drift. Where this spec's signatures conflict with those, the skill wins — flag the conflict.
3. Items marked **[VERIFY]** are unknowns to confirm against the running v0.1.0 before relying on them.

---

## 1. Architecture overview

The platform is **one Cloudflare Worker per client**: an EmDash site with our first-party plugins compiled in, talking to that client's own D1, R2, and KV. There are **no sibling workers and no Durable Objects** in the default design — that tier was removed once we confirmed native plugins get direct DB access.

**Two classes of plugin, and the distinction is the whole security story:**

- **Native, first-party plugins (trusted)** — *our* code: scheduling, payments+ledger, intake-agent, analytics, notifications. Native plugins run **in the host isolate, in-process with the site**, have **direct access to the D1 database**, can render **React admin UI**, and are added in `astro.config.mjs` (`plugins: []`). They are compiled into the site bundle and ship on a single `wrangler deploy`. They **cannot** be sandboxed or published to the marketplace — which is fine, because they're our code, not third-party extensions.
- **Sandboxed, third-party plugins (untrusted)** — what a *business* might install later from the marketplace. Capability-scoped, isolated V8 isolates, no DB access except via declared capabilities, network only via `ctx.http`/`allowedHosts`, CPU 50ms / 10 subrequests / 30s / ~128MB. We don't build these; we just don't break the model that contains them.

The only things outside the EmDash Worker are the **MCP servers** (§12) — stateless `createMcpHandler` endpoints (owner read-only + intake) that reach the same D1 via read-only/scoped bindings, not service bindings, so they don't couple to EmDash's deploy.

```
                 client's Cloudflare account
  ┌──────────────────────────────────────────────────────────┐
  │  EmDash Worker (single deploy)                             │
  │   ├─ website (Astro theme)                                 │
  │   ├─ native plugin: scheduling   ─┐                        │
  │   ├─ native plugin: payments+ledger│ in-process,           │
  │   ├─ native plugin: intake-agent   │ direct D1 access      │
  │   ├─ native plugin: analytics      │                       │
  │   └─ native plugin: notifications ─┘                       │
  │            │                    │                          │
  │            ▼                    ▼                          │
  │     D1 (SQLite)            R2 (media) / KV                 │
  └──────────────────────────────────────────────────────────┘
        ▲ voice/WhatsApp        ▲ PSP webhooks    ▲ owner agent
        │ (plugin routes)       │ (plugin route)  │ (read-only MCP worker)
```

**Why native, not sandboxed, for our code:** correctness-critical logic (no double-book, idempotent payments) needs real DB guarantees and unbounded CPU. Sandboxed plugin storage is a document store with **no constraints, no transactions, no atomic compare-and-set** — it cannot enforce these invariants. Native plugins reach raw D1 (SQLite), where a `UNIQUE` constraint enforces them atomically at the database. The sandbox model still protects each business from the *third-party* plugins it installs.

---

## 2. Monorepo layout

pnpm workspace. No `workers/` dir — the engines are now native plugins inside the site.

```
platform/
  apps/
    site/                  # EmDash instance (Astro theme + seed + astro.config plugins[])
  plugins/
    scheduling/            # native: D1 tables, availability, holds, React calendar admin
    payments/              # native: per-session charge + append-only ledger (D1)
    intake-agent/          # native: voice/WhatsApp webhook routes + LLM + reservation calls
    analytics/             # native: SQL reads over plugin tables + React dashboard
    notifications/         # email + WhatsApp sending (cron-triggered)
  mcp/
    owner/                 # stateless createMcpHandler Worker: read-only D1 binding + OAuth
    intake/                # stateless createMcpHandler: reservation tools, service-token auth
                           #   (may instead live as an Astro route in apps/site — see §12.2)
  packages/
    core-domain/           # domain types: Appointment, Resource, Slot, Hold, LedgerEntry
    db/                    # shared SQL: table DDL, migrations, query helpers, prefixing
    mcp-tools/             # shared MCP tool definitions (read-only vs reservation), used by mcp/*
    tenant-config/         # ClientConfig schema + loader + validation
    llm/                   # LLM provider abstraction (Gemini / Workers AI / ...)
    payments-sdk/          # PSP provider abstraction (MercadoPago/dLocal/Stripe)
  clients/
    _template/             # reference config
    <client-slug>/         # CONFIG ONLY — never code
      client.config.ts
  ci/                      # deploy pipeline + secret-sync scripts
  pnpm-workspace.yaml
  package.json
```

**Non-negotiable:** per-client difference is **config only**. Which plugins are enabled + their settings. No code forks per client.

---

## 3. Domain model (`packages/core-domain`)

Operational data lives in **real D1 tables owned by the native plugins** (table names prefixed per plugin, e.g. `sched_*`, `pay_*`). Every row carries `tenant_id` even though each deploy is single-tenant today — cheap SaaS insurance. Times stored **UTC**; each resource has an IANA `timezone`; availability evaluated in resource-local time.

```ts
type ISODateTime = string;   // UTC
type TenantId = string;      // == client slug, stable forever

interface Resource {          // therapist, chair, room, consultant
  id: string;
  tenantId: TenantId;
  displayName: string;
  timezone: string;           // IANA
  serviceIds: string[];
}

interface Service {
  id: string;
  tenantId: TenantId;
  name: string;
  durationMinutes: number;
  bufferBeforeMin?: number;
  bufferAfterMin?: number;
  currency?: string;          // ISO 4217
  // payment policy is PER SERVICE (config holds only the default):
  // "none" | "on_site" | "deposit" | "full"
  paymentPolicy: "none" | "on_site" | "deposit" | "full";
  priceMinorUnits?: number;   // required for "full" / "on_site"
  depositMinorUnits?: number; // required for "deposit"
}

type AppointmentStatus =
  | "held" | "pending_payment" | "confirmed"
  | "cancelled" | "no_show" | "completed";

interface Appointment {
  id: string;
  tenantId: TenantId;
  resourceId: string;
  serviceId: string;
  customerRef: string;
  start: ISODateTime;
  end: ISODateTime;
  status: AppointmentStatus;
  idempotencyKey: string;
  createdVia: "web" | "voice" | "whatsapp" | "admin";
}

interface Slot { start: ISODateTime; end: ISODateTime; resourceId: string; }
```

---

## 4. Scheduling — native plugin with direct D1 (the correctness core)

Scheduling is a **native first-party plugin**, in-process with EmDash, with direct access to the `DB` (D1/SQLite) binding. No sibling worker. No Durable Object.

### 4.1 The no-double-book guarantee lives in the database

This is the load-bearing decision. The plugin owns SQL tables and enforces the invariant with a **DB-level constraint**, not application logic and not low traffic:

```sql
CREATE TABLE IF NOT EXISTS sched_booking (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  resource_id   TEXT NOT NULL,
  slot_start    TEXT NOT NULL,          -- UTC ISO
  slot_end      TEXT NOT NULL,
  service_id    TEXT NOT NULL,
  customer_ref  TEXT NOT NULL,
  status        TEXT NOT NULL,          -- held | pending_payment | confirmed | ...
  expires_at    TEXT,                   -- for holds
  idem_key      TEXT NOT NULL,
  created_via   TEXT NOT NULL
);

-- A resource can have at most ONE active (held/pending/confirmed) row per slot.
-- Cancelled/no_show rows must not block re-booking, so the unique index is partial.
CREATE UNIQUE INDEX IF NOT EXISTS sched_one_active_per_slot
  ON sched_booking (resource_id, slot_start)
  WHERE status IN ('held','pending_payment','confirmed');

CREATE UNIQUE INDEX IF NOT EXISTS sched_idem
  ON sched_booking (idem_key);
```

Reserve is then a single atomic insert: `INSERT ... ON CONFLICT DO NOTHING` (or catch the constraint error). If two requests race for the same slot, the database rejects the second — the application never has to "check then write." This holds at any volume; low SMB contention just means it rarely fires.

> Buffers/overlap: a same-start unique index covers identical slots. For *overlapping* (not identical) slots given variable durations + buffers, also reject overlaps in the reserve transaction (query existing active rows for the resource in the time window inside the same transaction). The unique index is the backstop; the overlap check is the primary guard. **[VERIFY]** the exact native D1 access pattern (raw `env.DB` prepared statements vs an EmDash db helper) in-repo before writing this — see §15.

### 4.2 Holds and expiry

Holds are rows with `status='held'` and `expires_at`. They occupy the slot (the partial unique index counts them). Expiry is swept by **`ctx.cron`** (available to all plugins): every minute, flip expired holds to `cancelled`. We lose Durable Object Alarms' precision, but minute-granularity expiry is invisible at SMB cadence. Avoid sub-minute hold TTLs.

### 4.3 Availability, reminders, no-show

- **Availability:** RRULE working-hours + exceptions + buffers + timezone, computed in plugin code. Native = no 50ms CPU ceiling, so wide-range computation is fine.
- **Reminders / no-show:** `ctx.cron` sweep emits reminder sends (T-24h, T-1h from config) and flags overdue `confirmed` rows for staff (never auto-`no_show` without a policy flag).

### 4.4 Admin UI

Native plugins support **React admin** — so the calendar/availability editor is a real React component, not Block Kit JSON. (Sandboxed plugins are Block-Kit-only; that limitation does not apply to our native plugins.)

### 4.5 Escalation path (only if needed)

If a future client has genuine high contention on individual slots (many simultaneous bookers for one resource), the partial-unique-index approach still holds correctness but you may want serialization + precise alarms. Only then introduce a sibling **Durable Object** worker for that resource and have the plugin call it via `ctx.http`. Do not build this preemptively — SMB scheduling does not need it.

---

## 5. Plugins (all native, first-party)

All of ours are native: in-process, direct D1, React admin where useful. They reach outbound services (LLM, PSP, WhatsApp) — native plugins have full network, but still declare `network:fetch` + `allowedHosts` so intent is documented and the code is sandbox-portable if ever needed.

### 5.1 Transport (the old problem is gone)

Native plugins run in-process and read/write D1 directly, so the plugin↔engine transport that dominated earlier drafts **no longer exists**. Cross-plugin calls are in-process function/route calls in the same Worker. Only *outbound* third-party calls use `ctx.http`.

### 5.2 `plugins/scheduling`
See §4. Owns `sched_*` tables; React calendar admin; `ctx.cron` for expiry/reminders; public routes only as needed.

### 5.3 `plugins/intake-agent`
The AI front door for ElevenLabs/Vapi (voice) and WhatsApp.
- **Public routes** (`/_emdash/api/plugins/intake-agent/...`) receive provider webhooks; **verify provider signatures** first.
- **Reservation tools** — `check_availability`, `hold`, `confirm`, `reschedule`, `cancel` — call the scheduling plugin in-process (same Worker), inheriting the DB constraint. The provider's function-calling config points at these routes. (If you also want MCP transport, see §12.2.)
- **Caller-scoped, enforced server-side:** the agent acts for one customer (verified phone number or, preferably, a per-call intake token — see §12). The plugin validates ownership on every write; the model is never trusted to.
- **LLM abstraction (`packages/llm`):** `Gemini` (clean path for VE-served tenants) + Workers AI, chosen by config. Never hardcode a model.
- Outbound: `network:fetch` + `allowedHosts` for the LLM/voice provider.

### 5.4 `plugins/payments` (+ ledger)
BYO merchant — **funds flow to the client's own PSP account; never merchant-of-record.**
- **Provider abstraction (`packages/payments-sdk`):** MercadoPago / dLocal / Stripe — `createCheckout()`, `verifyWebhook()`, `parseEvent()`, `refund()`.
- **Per-session charge** from `Service.paymentPolicy`: `deposit`→deposit, `full`→price, `on_site`→confirm now/settle later, `none`→no charge.
- **Flow (prepay-to-confirm):** scheduling creates a `hold` → payments creates checkout → returns pay link (web/WhatsApp) → PSP webhook (public route) verified → **append ledger row first**, then flip the booking `held`→`confirmed`.
- **Slow methods (Pix/OXXO/Boleto):** don't hold a slot for hours. Use a *provisional* booking that doesn't occupy the slot, convert on payment (re-checking availability, refunding if lost). Per-service flag.
- **Cancellation ↔ money:** cancel/reschedule past policy → forfeit / partial / full refund, recorded as a ledger row. Never leave money state untouched on appointment change.
- Ledger details in §10.

### 5.5 `plugins/notifications`
Email (`email:send` + a configured provider) + WhatsApp. Triggered by scheduling/payments events and the cron sweep. Localized to `client.config.locale`.

---

## 6. EmDash collections vs. plugin tables

Split by purpose:
- **EmDash collections** (visual schema builder, real SQL tables managed by EmDash): website-facing content — `services`, `resources` (public bios/photos), pages. The Astro theme reads these.
- **Plugin-owned D1 tables** (`sched_*`, `pay_*`): operational/transactional data — bookings, holds, ledger. These need constraints EmDash collections don't expose, so the native plugins own them via direct SQL. Create them idempotently in the `plugin:install` hook (or a migration step) using `packages/db`.

`customerRef` links a booking to a lightweight customer record. Keep PII minimal (see §9).

---

## 7. Tenant config (`packages/tenant-config`)

```ts
interface ClientConfig {
  tenantId: TenantId;              // slug, stable
  displayName: string;
  locale: string;                  // "es-VE" | "pt-BR" | "es-MX" | ...
  defaultTimezone: string;         // IANA
  cloudflare: { accountId: string; zoneId?: string }; // deploy target, NO secrets
  plugins: {
    scheduling?: { enabled: boolean; holdTtlSeconds: number;
      reminders: { offsetMinutes: number; channel: ("email"|"whatsapp")[] }[];
      noShowGraceMinutes: number };
    intakeAgent?: { enabled: boolean; channels: ("voice"|"whatsapp")[];
      llmProvider: "gemini"|"workers-ai"; voiceProvider?: "vapi"|"elevenlabs" };
    payments?: { enabled: boolean; provider: "mercadopago"|"dlocal"|"stripe";
      defaultPolicy: "deposit"|"full" };
    analytics?: { enabled: boolean };
    notifications?: { enabled: boolean; channels: ("email"|"whatsapp")[] };
  };
  expectedSecrets: string[];       // names only; values set as CF secrets
}
```

Native plugins are enabled by being included in that client's `astro.config.mjs` `plugins: []` (driven by this config at build time). Validate with zod; fail the deploy on a missing `expectedSecrets` entry.

---

## 8. Deployment pipeline (`ci/`) — automated from client #1

Single-tenant per deploy makes this much simpler than the old multi-worker fan-out: **one Worker** (EmDash + native plugins) plus D1/R2/KV. No DO namespace, no sibling-worker ordering, no service bindings. (`worker_loaders`/LOADER binding is only needed if you enable *sandboxed third-party* plugins for a client.)

**Per-client deploy (re-running = upgrade):**
1. Assume the client's **scoped CF API token** (from your vault, keyed by slug).
2. **Provision storage idempotently:** create-if-missing D1, R2, KV by name; capture generated IDs into a per-client resources manifest.
3. **Render `wrangler` config** from `client.config` + captured IDs (account_id, `DB`/`MEDIA`/KV bindings, vars: `tenantId`, locale, tz, route/custom domain).
4. **Build** the site with the client's enabled native plugins compiled in.
5. **Sync secrets** (`wrangler secret put`) into the account; verify every `expectedSecret` exists; abort if not.
6. **Deploy** the EmDash Worker (single `wrangler deploy`).
7. **Initialize:** run plugin DDL/migrations (creates `sched_*`/`pay_*` tables), seed EmDash collections, apply plugin settings via the EmDash CLI. **[VERIFY]** CLI scriptability for a self-hosted (non-marketplace) deploy.
8. **Smoke test:** health check; synthetic `availability → hold → confirm → cancel`; assert the partial-unique-index rejects a duplicate active booking; assert a replayed PSP webhook adds no duplicate ledger row.

**Secrets rule:** secrets live only in the vault and the target CF account. Never in `clients/<slug>/`, never in git.

---

## 9. LatAm / compliance notes (engineering-relevant; not legal advice)

- **No HDS-style certified-host mandate** in LatAm (that was the France constraint, now moot). Health/psychology data is "sensitive" under LGPD (BR), LFPDPPP (MX), and peers — heightened consent + security, but Cloudflare-as-store is fine. **Minimize PII**; keep clinical notes out unless explicitly needed, and if stored, encrypt and gate by RBAC.
- **Per-deploy isolation is a feature:** each client's data sits in their own CF account — strong story for sensitive verticals.
- **Venezuela:** confirm Cloudflare + chosen PSP + LLM availability for VE-domiciled tenants (sanctions/service posture). The `llmProvider`/`provider` switches let a VE tenant run Gemini + a VE-available PSP while others differ.
- **Wedge:** validate on low-regulation verticals (salon, gym, consultancy, trades) before clinics.

---

## 10. Money ledger (in `plugins/payments`)

**Scope:** an append-only **record** of money events occurring in the client's own PSP — the source of truth for "money happened." **Not** an accounting/tax system (no chart of accounts, no IVA computation, no bank reconciliation). Keep it reconcilable so it can feed an accountant; don't become the books.

- **Real D1 table**, owned by the payments plugin. Append-only: never edit/delete; corrections are **reversal** rows referencing the original.
- **Idempotency is now enforceable** (unlike the old sandboxed-storage plan): `UNIQUE(psp_event_id)` rejects a replayed webhook at the DB.
- **Balances are projections** (sum of rows), computed or rolled up — never a mutable field.

```sql
CREATE TABLE IF NOT EXISTS pay_ledger (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL,
  ts                TEXT NOT NULL,
  type              TEXT NOT NULL,   -- charge_captured | refund | deposit_forfeit | payout | fee | adjustment | reversal
  amount_minor      INTEGER NOT NULL,
  currency          TEXT NOT NULL,
  direction         TEXT NOT NULL,   -- inflow | outflow
  psp_event_id      TEXT NOT NULL,
  related_booking   TEXT,
  related_customer  TEXT,
  actor             TEXT NOT NULL,   -- webhook:psp | human:<id> | agent
  reversal_of       TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS pay_ledger_idem ON pay_ledger (psp_event_id);
```

On a verified PSP webhook: append the ledger row **first**, then drive the booking state change. The ledger leads.

---

## 11. Analytics (in `plugins/analytics`)

**Right-size it.** A single SMB has thousands of rows, not millions. Plain SQL over the plugin tables answers everything; add rollups (via `ctx.cron`) only if dashboards get slow. No warehouse, no OLAP, no streaming.

- **Metrics:** revenue (booked/collected/pending/refunded), average ticket, bookings by service/resource/channel, **resource utilization %**, no-show & cancellation rates, new vs returning customers, intake funnel (started→held→booked→paid). Channel attribution via `created_via` — how the owner sees what the voice/WhatsApp agent drove.
- **Reads** run in-process over the plugin's D1 tables; **dashboard** is a native React admin page.
- **Per-deployment only.** No cross-client aggregation (preserves isolation). A portfolio view across your clients is a separate opt-in export.

---

## 12. MCP — three servers, disjoint

MCP clients connect to multiple servers, so we don't extend EmDash's built-in MCP — we **coexist** with it and add our own. Three servers in play per deployment:

1. **EmDash core MCP** (`/_emdash/api/mcp`) — content/schema/media, EmDash-maintained, already does stateless Streamable HTTP + OAuth 2.1. We don't touch it; the owner's agent simply also lists it.
2. **Owner business MCP** (ours) — read-only domain tools.
3. **Intake MCP** (ours) — caller-scoped reservation writes.

We build #2 and #3 with the **same mechanism**, so there's one codepath, not two. Checking whether EmDash core is tool-extensible is *informational only* — we need our own endpoints regardless (the intake surface must never live on the admin server), so it's off the critical path.

### Implementation — Cloudflare Agents SDK
Use **`createMcpHandler()`** from the Agents SDK: stateless, **no Durable Object**, a web-standard `(request, env, ctx) => Response` handler conforming to Streamable HTTP. (`McpAgent` is the DO-per-session alternative — do **not** use it; we don't want the DO. Raw `WebStandardStreamableHTTPServerTransport` is the SDK-free fallback.) Ref: Cloudflare "Build a Remote MCP server" guide.

**"Read-only" is a property of our business MCP, not of the owner's whole agent.** The agent can still write *content* through EmDash's core MCP (admin scope) — that's EmDash-governed. Our business server never mutates bookings, money, or the ledger; those stay on the deterministic non-MCP paths and the admin UI.

### 12.1 Owner business MCP — read-only
- Tools: analytics, inspect appointments/availability, balances + ledger history. **Generating** an artifact (accountant summary, CSV) is read-only; **persisting** it is a write and is out.
- **Dedicated stateless Worker with a read-only D1 binding** — physically cannot write (restores binding-level isolation). It reads the same D1 the EmDash Worker uses (bound by database ID — a D1 binding, **not** a service binding, so no deploy ordering vs. EmDash).
- **Auth: OAuth 2.1**, per the guide — `OAuthProvider` from `@cloudflare/workers-oauth-provider`, with either **Cloudflare Access OAuth** (aggregates IdPs like Google/GitHub; natural since we're all-in on Cloudflare) or a third-party provider. Needs an `OAUTH_KV` namespace. Scopes map to read-only. This is why the owner endpoint is its own Worker: the OAuthProvider wants to own `/authorize`, `/token`, `/register`, `/callback`, which is awkward to bolt onto EmDash's Astro app.

### 12.2 Intake MCP — reservation writes, caller-scoped
- The endpoint the ElevenLabs/Vapi agent uses. Tools (only these): `check_availability`, `hold`, `confirm`, `reschedule`, `cancel` — writing **only reservations**, through the scheduling plugin's routes (or the same booking SQL), inheriting the partial-unique-index guarantee.
- **No ledger/analytics/cross-customer bindings exist on this server.** An injected "refund everyone / cancel all" hits a surface with no such tool and no such capability.
- **Auth is a service token, not interactive OAuth** — the caller is a machine (the voice provider). A static scoped bearer token (CF secret) validated on each request; the provider's function-calling config carries it.
- **Caller-scoped server-side:** one customer per session (per-call intake token preferred over caller-ID, which is spoofable); the scheduling logic validates ownership on every call.
- **Abuse controls server-side:** rate-limit holds/cancels; enforce the forfeit/refund policy regardless of what the caller says.
- Because it needs no OAuth machinery, the intake server can be either a small dedicated Worker **or** an Astro route in the EmDash Worker — pick by preference; both are stateless `createMcpHandler` handlers.

### 12.3 Shared invariants
All authenticated (no unauthenticated MCP, even read-only). Tool sets **disjoint**; bindings **least-privilege per server** (owner = read-only D1; intake = no money/analytics access) so nothing leaks across surfaces. Connect to engine data via **D1 bindings or HTTP, never service bindings** — keeps each MCP server's deploy independent of EmDash's (no ordering). All calls audited.

---

## 13. Build phases (execution order)

**Phase 0 — Scaffold.** pnpm monorepo; `packages/core-domain`, `packages/db` (DDL + migration helpers + prefixing), `packages/tenant-config` (zod). Scaffold EmDash (`npm create emdash@latest`). *Done when:* build + typecheck pass; `_template` config validates.

**Phase 1 — Scheduling (the risk; build first).** Native plugin: `sched_*` tables with the **partial unique index**, reserve via atomic insert + in-transaction overlap check, holds + `ctx.cron` expiry, RRULE availability with timezone. *Done when:* a test fires **concurrent** confirms on one slot and exactly one wins (DB rejects the rest); holds expire via cron; idempotent replays return the original; timezone correct across a DST boundary. **First confirm the native D1 accessor in-repo (§15) before coding.**

**Phase 2 — Scheduling admin UI.** Native React calendar / availability editor / appointment list reading the plugin tables. *Done when:* an admin can set availability and book/cancel, and a duplicate active booking is rejected with a clean error.

**Phase 3 — Intake agent.** Webhook routes + signature verification + `packages/llm` (Gemini + Workers AI) + reservation tools calling scheduling in-process; caller-scoping enforced. *Done when:* a simulated voice/WhatsApp intake books end-to-end, a replay is a no-op, and the agent cannot touch another customer's bookings.

**Phase 4 — Payments + ledger.** `packages/payments-sdk` + payments plugin; per-session policy; prepay-to-confirm + slow-method provisional path; cancel→refund/forfeit; append-only ledger with `UNIQUE(psp_event_id)`. *Done when:* a sandbox payment confirms a held booking, a duplicate webhook adds no ledger row and doesn't double-confirm, and a charge→refund yields the correct projected balance with no edits/deletes.

**Phase 5 — Notifications.** Email/WhatsApp from events + cron; localized. *Done when:* confirm/cancel/reminder deliver in the client's locale.

**Phase 6 — Analytics.** SQL reads + metrics catalog + React dashboard. *Done when:* revenue, utilization, no-show/cancellation, channel attribution, and funnel render for seeded data and match hand-computed values.

**Phase 7 — MCP.** Owner read-only MCP (`createMcpHandler`, read-only D1 binding, OAuth via `workers-oauth-provider` + `OAUTH_KV`) + intake MCP (`createMcpHandler`, service-token auth, reservation tools only); shared tool defs in `packages/mcp-tools`; coexist with EmDash core MCP (don't extend it). *Done when:* the owner agent answers read questions and exposes no mutating tool; the intake server writes only the calling customer's reservations; both reject unauthenticated requests; an injected "refund/cancel-all" fails for lack of any such tool/binding; and neither connects to EmDash via a service binding (D1/HTTP only).

**Phase 8 — Deploy pipeline.** Config-driven per-client deploy + secret sync + smoke test for two sample clients with different enabled-plugin sets, zero code differences. *Done when:* both deploy from one pipeline and pass smoke tests.

---

## 14. Per-client deployment, concretely

A customer deployment is **one EmDash Worker** + D1 + R2 + KV in their account, plus **two stateless MCP servers** (owner read-only + intake; the intake one can fold into the EmDash Worker as an Astro route). The owner MCP needs an `OAUTH_KV` namespace for the OAuth provider. The MCP servers reach data via a **read-only/scoped D1 binding or HTTP — never a service binding** — so there's no deploy ordering between them and EmDash. Compared to the old design: still no DO namespace, no payments/scheduling sibling workers, no cross-worker state. Remaining real costs: a scoped API token into each account, per-client secrets (PSP/LLM/WhatsApp keys + BYO merchant + the intake service token + OAuth client creds), and **Workers Paid (~$5/mo)** if you enable sandboxed third-party plugins — **[VERIFY]** current tier rules for native-only. Operational cost is linear in clients, so the automated pipeline (§8) is mandatory from client #1.

---

## 15. Verification status (read before trusting this spec)

**Confirmed against EmDash v0.1.0 skill files (May 2026):**
- Native plugins: direct DB access, React admin, run in host isolate, added via `astro.config` `plugins: []`, not sandboxable/marketplace. Standard/sandboxed plugins: no DB access, Block-Kit-only UI, `ctx.http`-only network, CPU 50ms/10 subrequests/30s/128MB.
- Plugin `ctx.storage` is a document store (`get/put/query/count`, indexed queries) with **no constraints, transactions, or atomic CAS** — which is why correctness-critical logic must be native + raw D1, not sandboxed storage.
- `ctx.cron` available to plugins (reminder/expiry sweep viable). `email:send`, `network:fetch`+`allowedHosts`, public plugin routes — all confirmed.
- DB is D1 (SQLite) bound as `DB`; supports `UNIQUE`/partial indexes/`ON CONFLICT` → the no-double-book guarantee is real and volume-independent.
- Sandboxing needs the Worker Loader binding + Workers Paid.
- **MCP hosting:** Cloudflare Agents SDK `createMcpHandler()` is stateless and needs **no Durable Object** (`McpAgent` is the DO-per-session alternative we avoid); web-standard Streamable HTTP. OAuth via `@cloudflare/workers-oauth-provider` (Cloudflare Access or third-party), needs `OAUTH_KV`. EmDash's own core MCP confirms the same pattern (stateless Streamable HTTP + OAuth 2.1 at `/_emdash/api/mcp`).

**Still [VERIFY] — confirm in-repo before depending on it:**
1. **Exact native D1 accessor** — how a native plugin obtains the `DB` handle (raw `env.DB`/`Astro.locals.runtime.env.DB` prepared statements vs an EmDash db helper, and whether running DDL like `CREATE TABLE`/`CREATE UNIQUE INDEX` from `plugin:install` is supported). *This is Phase 1's prerequisite — do not code scheduling until confirmed.*
2. **EmDash CLI scriptability** for plugin enable/settings + collection seeding in a self-hosted (non-marketplace) deploy.
3. **Workers plan tier** for a native-only deploy (no sandboxed plugins).
4. **Owner MCP's read path** — confirm the read-only D1 binding can serve the analytics/ledger reads it needs (a binding-level read-only D1 handle, or a separate read replica/role).
5. *(Informational, not blocking)* whether EmDash core MCP is tool-extensible — irrelevant to the plan since we run our own endpoints, but nice-to-know.
6. EmDash is a **v0.1.0 preview** — expect API drift; pin the version and treat the in-repo skill files as authoritative over this spec.
