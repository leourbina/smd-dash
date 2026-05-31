# Platform Spec v2 — AI-Enabled SMB Suite on EmDash

> **What this is:** a build plan for an EmDash-based, deploy-per-client platform for small businesses (clinics, salons, consultancies, trades) in LatAm. Each client gets the **same codebase deployed into their own Cloudflare account** (single-tenant per deployment). Not self-serve SaaS — but architected so a SaaS pivot stays cheap.
>
> **Grounding:** verified against the **EmDash source** (`emdash-cms/emdash`, **v0.15.0**, cloned read-only at `reference/emdash/`, May 2026) and current **Cloudflare docs** (D1, Agents SDK, Durable Objects, Workers tiers). Claims carry citations like `(registry.ts:689)` relative to `reference/emdash/packages/`. Where this spec and the source disagree, **the source wins** — flag it.
>
> **Correction history:** (1) an early v2 draft claimed "D1 forbids runtime DDL" — wrong; EmDash runs `CREATE TABLE`/partial `CREATE INDEX` at runtime (`core/src/schema/registry.ts:689-775`). (2) This revision settles all former [VERIFY] items against source (§15) and corrects three mechanisms that the verification disproved: the reserve uses **`env.DB.batch()`** (not a Kysely transaction — that silently degrades to non-atomic on D1), schema is created by a **lazy first-touch guard** (not `plugin:install`, which doesn't fire for native plugins), and the cron sweep runs in our **own Workers Cron Trigger** (EmDash's cron is dead at zero traffic). See §16.

## How to use this with Claude Code

1. Execute in the **Build Phases** order (§13). Phase 1 (scheduling, with the no-double-book test) is the correctness core and the main risk — build and test it before any UI.
2. **Authoritative source for the EmDash API is `reference/emdash/`** (a read-only, gitignored clone of v0.15.0) plus <https://docs.emdashcms.com>. EmDash is **pre-1.0 and drifts fast** (15 minors since the April launch) — **pin the dependency version**. The clone's own `.claude/CLAUDE.md` documents its internal patterns (Kysely-only, never interpolate SQL, forward-only migrations, `apiError`/`handleError`, Kumo admin, Lingui) — follow them in code written in EmDash's style.
3. There are no open design unknowns left; the two **confirm-at-build** items (§15) are operational checks, not architecture risks.

---

## 1. Architecture overview

The platform is **one Cloudflare Worker per client**: an EmDash site (Astro 6 integration) with our first-party plugins compiled in, talking to that client's own D1, R2, and KV. A **custom `src/worker.ts`** wraps EmDash's handler to add the owner MCP (a Durable Object) and a Cron Trigger sweep. There are **no sibling Workers**.

**EmDash's two plugin execution modes** (verified — `docs/.../plugins/sandbox.mdx`, `packages/cloudflare/src/sandbox`):

- **Native plugins (trusted, our code).** Run **in-process with the Astro site**, registered **in code** (`astro.config.mjs` integration `plugins: []`). Capabilities are **advisory, not enforced** — a native plugin has the same access as application code (can `import` anything, read `env`, reach any binding). Native plugins ship **React admin pages** (via `admin.entry`), Portable-Text components, and `page:fragments`. Our scheduling/payments/intake/analytics/notifications plugins are native.
- **Sandboxed plugins (untrusted, third-party).** Isolated V8 isolate via **Dynamic Worker Loader**. Capabilities **enforced** by an RPC bridge; no direct DB/binding/env; network only via `ctx.http` + `allowedHosts`; limits **CPU 50ms / 10 subrequests / 30s wall / ~128 MB**; **Block-Kit-only** UI. Requires **Workers Paid** ($5/mo) for the Worker Loader. We don't build these; we just don't break the model.

**Database access (verified).** The plugin `ctx` exposes **no SQL** — only `ctx.storage` (a document store) and `ctx.kv`. But our plugins are **native/in-process**, so they reach real D1 the way EmDash's own code does: a `Kysely<Database>` from `locals.emdash.db` (`packages/core/src/astro/types.ts:410`) or `getDb()` (`loader.ts:470`) for ordinary queries, and the **raw `D1Database` binding** via `import { env } from "cloudflare:workers"` (`d1.ts:192`) for the atomic reserve (§4.2). **Runtime DDL works on D1** (EmDash creates collection tables + partial indexes at runtime — `registry.ts:689`).

**On Durable Objects:** DOs are cheap (perf and ops) and we use them where they fit. EmDash already ships one (`EmDashPreviewDB`, a SQLite-backed DO — `packages/cloudflare/src/db/do-class.ts`); we add the **owner-MCP session host** (`McpAgent`), off every correctness path. (Scheduling's no-double-book stays on a D1 partial-unique index — that's an *atomic constraint at the database*, the right primitive regardless of DO cost.)

```
                 client's Cloudflare account
  ┌──────────────────────────────────────────────────────────┐
  │  EmDash Worker (single deploy; custom src/worker.ts)       │
  │   export default {                                         │
  │     fetch:  OAuthProvider( defaultHandler: EmDash+Astro,   │
  │                            apiHandler:    OwnerMcp /mcp )   │
  │     scheduled: ourSweep(env.DB)   ← Workers Cron Trigger   │
  │   }                                                        │
  │   ├─ native plugins: scheduling / payments / intake /      │
  │   │                  analytics / notifications (in-proc)   │
  │   ├─ DO: OwnerMcp (McpAgent)  + DO: EmDashPreviewDB        │
  │   └─ public route: intake MCP (service token)             │
  │            │                    │                          │
  │            ▼                    ▼                          │
  │     D1 (SQLite, Kysely)    R2 (MEDIA) / KV / OAUTH_KV      │
  └──────────────────────────────────────────────────────────┘
        ▲ voice/WhatsApp        ▲ PSP webhooks    ▲ owner agent
        │ (public plugin routes)│ (public route)  │ (OAuth → /mcp DO)
```

**Why native + raw D1 for our code:** correctness-critical logic (no double-book, idempotent payments) needs an atomic DB constraint (partial `UNIQUE` index) and unbounded CPU. `ctx.storage` is a document store with no constraints/transactions. The sandbox model still protects each business from any *third-party* plugin it installs.

---

## 2. Monorepo layout

pnpm workspace. EmDash is consumed as a **pinned npm dependency** (`emdash@0.15.x`, `@emdash-cms/*`); a read-only reference clone lives at `reference/emdash/` (gitignored).

```
platform/
  apps/
    site/                  # EmDash instance: astro.config (plugins[]) + custom src/worker.ts + seed.json
  plugins/
    scheduling/            # native: discrete-grid bookings, holds, availability, React (Kumo) calendar admin
    payments/              # native: per-session charge + append-only ledger
    intake-agent/          # native: voice/WhatsApp public webhook routes + LLM + reservation calls
    analytics/             # native: SQL reads over our tables + React dashboard
    notifications/         # email (email:send provider) + WhatsApp; sweep-triggered
  mcp/
    owner/                 # OwnerMcp McpAgent (DO) + OAuthProvider wiring (used by apps/site/src/worker.ts)
    tools/                 # shared MCP tool defs (read-only owner tools vs intake reservation tools)
  packages/
    core-domain/           # domain types: Appointment, Resource, Service, Slot, Hold, LedgerEntry
    db/                    # our Kysely table interfaces + our own Migrator + ensureSchema guard + helpers
    sweep/                 # the scheduled() sweep: hold-expiry, reminders, no-show flagging (env.DB)
    tenant-config/         # ClientConfig schema (zod) + loader + validation
    llm/                   # LLM provider abstraction (Gemini / Workers AI / ...)
    payments-sdk/          # PSP provider abstraction (MercadoPago/dLocal/Stripe)
  clients/
    _template/             # reference config
    <client-slug>/         # CONFIG ONLY — never code
      client.config.ts
  ci/                      # deploy pipeline + secret-sync scripts
  reference/emdash/        # read-only clone of emdash-cms/emdash @ v0.15.0 (gitignored)
  pnpm-workspace.yaml
  package.json
```

**Non-negotiable:** per-client difference is **config only**. No code forks per client.

**Query layer:** EmDash is **Kysely**-only over D1 (`.claude/CLAUDE.md` § Database). Our `packages/db` matches: Kysely interfaces for our tables, our own forward-only `Migrator`, helpers. Never interpolate into SQL — `sql` tagged template for values, `sql.ref()` for identifiers. **For the reserve only**, drop to the raw `D1Database` binding (§4.2).

---

## 3. Domain model (`packages/core-domain`)

Our own D1 tables (prefixed `sched_*`, `pay_*`). Every row carries `tenant_id` (cheap SaaS insurance). Times stored **UTC**; each resource has an IANA `timezone`; availability evaluated in resource-local time. Booking model is **discrete-grid** (§4).

```ts
type ISODateTime = string;   // UTC
type TenantId = string;      // == client slug, stable forever

interface Resource {          // therapist, chair, room, consultant
  id: string; tenantId: TenantId; displayName: string;
  timezone: string;           // IANA
  serviceIds: string[];
  gridMinutes: number;        // cell size for this resource (e.g. 15 or 30)
}

interface Service {
  id: string; tenantId: TenantId; name: string;
  durationMinutes: number;    // whole number of the resource's grid cells (validated)
  bufferBeforeMin?: number;   // rounded up to whole cells
  bufferAfterMin?: number;
  currency?: string;          // ISO 4217
  paymentPolicy: "none" | "on_site" | "deposit" | "full";  // per service; config holds only the default
  priceMinorUnits?: number;   // required for "full" / "on_site"
  depositMinorUnits?: number; // required for "deposit"
}

type AppointmentStatus =
  | "held" | "pending_payment" | "confirmed"
  | "cancelled" | "no_show" | "completed";

interface Appointment {        // booking "header"
  id: string; tenantId: TenantId; resourceId: string; serviceId: string;
  customerRef: string;
  start: ISODateTime;          // first cell start
  end: ISODateTime;            // last cell end
  status: AppointmentStatus;
  idempotencyKey: string;
  createdVia: "web" | "voice" | "whatsapp" | "admin";
}

interface Slot { start: ISODateTime; end: ISODateTime; resourceId: string; }
```

---

## 4. Scheduling — native plugin, discrete grid, batch-atomic reserve (the correctness core)

Native (in-process) plugin. Persists bookings in **our own D1 tables** (not `ctx.storage` — no constraints there), reached via `locals.emdash.db` for reads/admin and the **raw `env.DB` binding** for the atomic reserve.

### 4.1 Schema ownership — a lazy first-touch guard (settled mechanism)

Runtime DDL is allowed on D1, but **EmDash's migration registry is a static import map we can't extend** (`runner.ts` `StaticMigrationProvider`), **and `plugin:install` does not auto-fire for native plugins** — it's only invoked by an admin API call that isn't even wired for in-code plugins (`manager.ts:165`, verified). So schema setup is a **lazy first-touch guard**, the EmDash-blessed pattern (`.claude/CLAUDE.md` § Performance):

```ts
// packages/db/ensureSchema.ts
const READY = Symbol.for("smb:schema-ready");            // per-isolate singleton (survives Vite module dup)
export async function ensureSchema(db: Kysely<Database>) {
  if ((globalThis as any)[READY]) return;
  const migrator = new Migrator({ db, provider: SMB_MIGRATIONS,
    migrationTableName: "_smb_migrations", migrationLockTableName: "_smb_migrations_lock" });
  await migrateWithRaceRecovery(migrator, db);           // mirror runner.ts:257-321 (UNIQUE-wait, 10s/100ms)
  (globalThis as any)[READY] = true;
}
```

`ensureSchema(db)` is called at the top of every scheduling route/hook **and** at the top of the `scheduled()` sweep — so the schema exists no matter which entry point fires first (request or cron tick) on a fresh isolate. EmDash's own core migrations run at boot **before** any plugin code (`emdash-runtime.ts:1291`), so core tables are always present when ours runs. Our own `Migrator` (own tables `_smb_migrations`/`_smb_migrations_lock`) is independent of EmDash's and version-safe across EmDash upgrades. Our tables coexist freely — nothing rejects non-`ec_`/`_emdash_` tables; orphan discovery only scans `ec_*`. **We are the first EmDash plugin to own SQL tables** (all first-party ones use `ctx.storage`), so this is new ground, but it's exactly EmDash's own `runMigrations()` pattern applied to our table set.

### 4.2 Discrete-grid model + the batch-atomic, no-double-book reserve

A resource's time is divided into fixed **cells** of `gridMinutes`. A booking occupies **N contiguous cells** (`durationMinutes` + buffers, rounded to whole cells), stored as **one row per cell** sharing a `booking_id`. The invariant — *one active booking per resource-cell* — is a **partial UNIQUE index** (partial indexes verified at runtime — EmDash uses them, e.g. `idx_bylines_user_id_unique ... WHERE user_id IS NOT NULL`, `031_bylines.ts:31`):

```sql
-- created by our Kysely Migrator (forward-only)
CREATE TABLE sched_booking (        -- header
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL,
  service_id TEXT NOT NULL, customer_ref TEXT NOT NULL,
  start_utc TEXT NOT NULL, end_utc TEXT NOT NULL,
  status TEXT NOT NULL, expires_at TEXT, idem_key TEXT NOT NULL, created_via TEXT NOT NULL
);
CREATE TABLE sched_cell (           -- one row per occupied grid cell
  booking_id TEXT NOT NULL, tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL,
  cell_start TEXT NOT NULL, status TEXT NOT NULL
);
CREATE UNIQUE INDEX sched_one_active_per_cell
  ON sched_cell (resource_id, cell_start) WHERE status IN ('held','pending_payment','confirmed');
CREATE UNIQUE INDEX sched_idem ON sched_booking (idem_key);
```

**The reserve uses `env.DB.batch()` — and must NOT use a Kysely transaction.** This is settled and load-bearing (verified):

- **D1 has no interactive transactions.** EmDash's own `withTransaction()` helper *probes once and silently falls back to non-atomic direct execution* when D1 rejects `BEGIN` (`core/src/database/transaction.ts:1-55`). So `db.transaction().execute(...)` for the reserve would **look correct and quietly not be atomic** — a correctness trap. Do not use it here.
- **`D1Database.batch([...])` is the only atomic primitive** — D1 wraps a batch in a single transaction; if any statement fails (e.g. the partial-unique violation from a racing cell), the **whole batch rolls back** (Cloudflare D1 docs; EmDash relies on this — `apps/aggregator/src/records-consumer.ts:566`, `marketplace/src/db/queries.ts:209`).

```ts
import { env } from "cloudflare:workers";            // raw D1 binding (d1.ts:192)
const db = (env as any).DB as D1Database;
await db.batch([                                     // all-or-nothing
  db.prepare("INSERT INTO sched_booking (...) VALUES (...)").bind(...),
  ...cells.map(c => db.prepare(
    "INSERT INTO sched_cell (booking_id,tenant_id,resource_id,cell_start,status) VALUES (?,?,?,?,?)"
  ).bind(bookingId, tenantId, resourceId, c.cellStart, "held")),
]);                                                  // racing cell → UNIQUE violation → entire batch rolls back
```

The loser of a race catches the `"UNIQUE constraint failed: ..."` error (EmDash catches this string for user-facing conflicts — `handlers/taxonomies.ts`) and returns a clean "slot taken." No "check-then-write." Holds at any volume; low SMB contention just means it rarely fires. Idempotency: `sched_idem` UNIQUE rejects a replayed `idem_key`; on conflict, return the original booking.

### 4.3 Holds, expiry, reminders — our own sweep in `scheduled()` (not `ctx.cron`)

`ctx.cron` exists (`ctx.cron.schedule/cancel/list` + a `cron` hook, persisted in `_emdash_cron_tasks` — `core/src/plugins/cron.ts`), **but on Cloudflare it cannot be relied on for our sweeps** (verified): its scheduler is a **piggyback tick that only runs on incoming requests, debounced to once / 60s** (`plugins/scheduler/piggyback.ts:16`) and **does nothing at zero traffic**; and its `tick()` is **not exported** from the `emdash` barrel, so we can't drive it from outside. For a scheduling product that's unacceptable — on a quiet site, holds would never expire and reminders would never fire.

**Resolution:** we run our **own** sweep directly against `env.DB`, invoked from a Workers **Cron Trigger** `scheduled()` handler in our custom `src/worker.ts` (and, as a bonus, opportunistically on requests). Cron Triggers give **1-minute granularity** via `scheduled(controller, env, ctx)`. The sweep, each minute: flips expired `held` rows (header + cells) to `cancelled`; emits due reminders (T-24h, T-1h from config); flags overdue `confirmed` rows for staff (never auto-`no_show` without a policy flag). It calls `ensureSchema(db)` first. Design hold TTLs for minute-level granularity.

### 4.4 Availability
RRULE working-hours + exceptions + buffers + timezone, computed in plugin code, projected onto the grid. Native = no 50ms CPU ceiling.

### 4.5 Admin UI
Native (native-format) plugins mount **React admin pages** via `admin.entry` (a module exporting `{ pages, widgets, fields }` React components), loaded into the admin SPA by `PluginAdminProvider` (`packages/admin/src/lib/plugin-context.tsx`). Build the calendar with **Kumo** (`@cloudflare/kumo`, the design system EmDash's admin uses — styling/dark-mode/RTL/a11y for free). **There is no `usePluginAPI()` hook in the source** (docs mention one; source lacks it) — admin components `fetch()` the plugin's own routes, sending `X-EmDash-Request: 1` on writes (CSRF, enforced by the plugin-route dispatcher — `routes/api/plugins/[pluginId]/[...path].ts`).

### 4.6 Escalation path (only if needed)
If a future client has genuine high contention on individual cells, the partial-unique index still holds correctness. DOs being cheap, a per-resource serializing DO with precise alarms is a fine escalation — unnecessary at SMB volumes; don't build it preemptively.

---

## 5. Plugins (all native, first-party)

### 5.0 Plugin format choice (verified)
Two **formats**: **standard** (`{ hooks, routes }`, portable across modes) and **native** (`id`/`version`/`capabilities`/`admin` in `definePlugin()`, native-only, unlocks React admin / PT components / page fragments — `docs/.../plugins/sandbox.mdx`). Ours use the **native format**. Capabilities in native mode are **advisory**; still declare `network:request` + `allowedHosts` and `email:send` for documentation/portability.

Shared surface: 22 hooks incl. `cron` and `plugin:install/activate/deactivate/uninstall`; **API routes** at `/_emdash/api/plugins/<id>/<route>` (authenticated by default; `public: true` for webhooks; Zod input); `ctx.storage`/`ctx.kv`; capability-gated `ctx.content/media/http/email/users/cron`.

> **Do not rely on `plugin:install` for schema or scheduling** (verified): it does not auto-fire for native plugins (`manager.ts:165`). Schema is the lazy `ensureSchema()` guard (§4.1); the sweep is our `scheduled()` handler (§4.3). `plugin:install`/`activate` remain usable for trivial idempotent setup (KV defaults), but nothing critical may depend on them firing.

### 5.1 Transport
Native plugins are in-process; cross-plugin calls are ordinary function/route calls. Only *outbound* third-party calls use `ctx.http` (or, in native mode, plain `fetch`).

### 5.2 `plugins/scheduling`
See §4. Owns `sched_*`; React (Kumo) calendar admin; expiry/reminders via the `scheduled()` sweep (§4.3).

### 5.3 `plugins/intake-agent`
AI front door for ElevenLabs/Vapi (voice) + WhatsApp.
- **Public routes** (`public: true`) receive provider webhooks; public routes skip EmDash auth/CSRF (`routes/api/plugins/[pluginId]/[...path].ts`), so **verify provider signatures yourself** and validate with the route's Zod schema.
- **Reservation tools** — `check_availability`, `hold`, `confirm`, `reschedule`, `cancel` — call scheduling in-process, inheriting the batch-atomic guarantee.
- **Caller-scoped, enforced server-side:** one customer per call (per-call intake token preferred over spoofable caller-ID); validate ownership on every write.
- **LLM abstraction (`packages/llm`):** Gemini (clean for VE) + Workers AI by config. Never hardcode a model.

### 5.4 `plugins/payments` (+ ledger)
BYO merchant — **funds flow to the client's own PSP; never merchant-of-record.**
- **Provider abstraction (`packages/payments-sdk`):** MercadoPago / dLocal / Stripe — `createCheckout()`, `verifyWebhook()`, `parseEvent()`, `refund()`.
- **Prepay-to-confirm:** hold → checkout → pay link → verified PSP webhook (public route) → **append ledger row first**, then flip `held`→`confirmed`.
- **Slow methods (Pix/OXXO/Boleto):** *provisional* booking that doesn't occupy the grid; convert on payment (re-check availability, refund if lost). Per-service flag.
- **Cancellation ↔ money:** forfeit / partial / full refund as a ledger row. Never leave money state untouched on appointment change.
- **Note:** EmDash ships native **x402** (crypto micropayment) — *not* our path; we're BYO-PSP fiat. Plugin secrets are encrypted at rest via `EMDASH_ENCRYPTION_KEY` (`emdash secrets generate` + `wrangler secret put`).
- Ledger in §10.

### 5.5 `plugins/notifications`
Email (`email:send` + a provider plugin; transport via the exclusive `email:deliver` hook) + WhatsApp. Triggered by scheduling/payments events + the sweep. Customer-facing copy localized to `client.config.locale` (our own i18n; EmDash admin strings use Lingui).

---

## 6. Three storage tiers

- **EmDash collections** (`ec_*`, real per-collection SQL tables managed by `SchemaRegistry`; `UNIQUE(slug, locale)`, row-per-locale i18n): website-facing content — `services`, `resources` (public bios/photos), pages. Theme reads these. Defined/seeded via admin or a **seed file** (`.emdash/seed.json`, applied on first boot or `emdash seed`).
- **Plugin `ctx.storage`** (per-plugin document collections with indexes; no constraints/transactions): non-critical plugin state (cached settings, intake transcripts).
- **Our own D1 tables** (`sched_*`, `pay_*`): transactional data needing **constraints** (partial unique index, `UNIQUE(psp_event_id)`). Created by `ensureSchema()` (§4.1), accessed via `locals.emdash.db` and (for the reserve) raw `env.DB`. We maintain our own Kysely types (`emdash types` only generates collection types).

`customerRef` links a booking to a lightweight customer record. Keep PII minimal (§9).

---

## 7. Tenant config (`packages/tenant-config`)

```ts
interface ClientConfig {
  tenantId: TenantId; displayName: string;
  locale: string;                  // "es-VE" | "pt-BR" | "es-MX" | ...
  defaultTimezone: string;         // IANA
  cloudflare: { accountId: string; zoneId?: string }; // deploy target, NO secrets
  plugins: {
    scheduling?: { enabled: boolean; gridMinutes: number; holdTtlSeconds: number;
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

Native plugins are enabled by inclusion in that client's `astro.config.mjs` `plugins: []` (driven by this config at build time). Validate with zod; fail the deploy on a missing `expectedSecret`; validate each service's `durationMinutes`/buffers are whole multiples of `gridMinutes`. **Baseline `expectedSecrets`:** `EMDASH_ENCRYPTION_KEY` (always), plus per-plugin (PSP key, LLM key, WhatsApp token, intake service token, owner-MCP OAuth client creds).

---

## 8. Deployment pipeline (`ci/`) — automated from client #1

One Worker (EmDash + native plugins + owner-MCP DO) plus D1/R2/KV/OAUTH_KV. No sibling Workers, no service bindings. Worker Loader binding only if a client enables *sandboxed third-party* plugins (needs Workers Paid).

**Per-client deploy (re-running = upgrade):**
1. Assume the client's **scoped CF API token** (vault, keyed by slug).
2. **Provision idempotently:** D1, R2, KV, **OAUTH_KV** by name; capture IDs into a per-client manifest. (`wrangler` also auto-provisions D1/R2 on first deploy.)
3. **Render `wrangler.jsonc`** from `client.config` + IDs: `main: ./src/worker.ts`; `DB`/`MEDIA`/KV/`OAUTH_KV` bindings; `durable_objects.bindings` (owner-MCP `McpAgent`, + EmDash's `EmDashPreviewDB` if used) with `migrations.new_sqlite_classes`; **`triggers.crons` (the 1-min sweep)**; vars (`tenantId`, locale, tz, route); `compatibility_flags: ["nodejs_compat","global_fetch_strictly_public"]` (the latter for OAuthProvider SSRF safety). Node **v22.12+**.
4. **Build** the site with enabled native plugins + the custom `src/worker.ts` (wraps EmDash's Astro handler with `OAuthProvider`, exports `OwnerMcp` (+ `PluginBridge` only if sandboxed plugins are on), and exports the `scheduled()` sweep). See §12.1 for the exact shape.
5. **Sync secrets** (`wrangler secret put`): `EMDASH_ENCRYPTION_KEY` + every `expectedSecret`; abort if any missing.
6. **Deploy** (`wrangler deploy`).
7. **Seed** collections + settings via the **`emdash` CLI** (`emdash seed .emdash/seed.json`). EmDash's own migrations auto-run on first request; **our** `_smb_migrations` run via `ensureSchema()` on the first request/sweep — no separate migrate step.
8. **Smoke test:** health check; synthetic `availability → hold → confirm → cancel`; assert a duplicate active cell is rejected (the batch rolls back); assert a replayed PSP webhook adds no duplicate ledger row; assert the `scheduled()` sweep expires a hold on a zero-traffic worker; assert `/mcp` rejects unauthenticated and exposes no write tool.

**Secrets rule:** secrets live only in the vault and the target CF account. Never in `clients/<slug>/`, never in git. Back up `EMDASH_ENCRYPTION_KEY` durably.

**Tier:** native-only runs on the **Workers free tier**; SQLite-backed DOs (owner MCP) are **free-tier** (5 GB / 100k req-day). Cron Triggers count toward the 100k/day request cap and (per most sources) are free-tier at 5/account — **confirm on the live account at first deploy** (§15). **Workers Paid (~$5/mo)** only for sandboxed third-party plugins.

---

## 9. LatAm / compliance notes (engineering-relevant; not legal advice)

- **No HDS-style certified-host mandate** in LatAm. Health/psychology data is "sensitive" under LGPD (BR), LFPDPPP (MX), peers — heightened consent + security, but Cloudflare-as-store is fine. **Minimize PII**; keep clinical notes out unless needed; if stored, encrypt + gate by RBAC.
- **Per-deploy isolation is a feature:** each client's data sits in their own CF account.
- **Venezuela:** confirm Cloudflare + chosen PSP + LLM availability for VE-domiciled tenants. The `llmProvider`/`provider` switches let a VE tenant run Gemini + a VE-available PSP.
- **Wedge:** validate on low-regulation verticals (salon, gym, consultancy, trades) before clinics.

---

## 10. Money ledger (in `plugins/payments`)

Append-only **record** of money events in the client's own PSP — source of truth for "money happened." Not an accounting/tax system. Keep it reconcilable; don't become the books.

- **Our own D1 table** (via `ensureSchema()`). Append-only; corrections are **reversal** rows.
- **Idempotency at the DB:** `UNIQUE(psp_event_id)` rejects a replayed webhook.
- **Balances are projections** (sum of rows) — never a mutable field.

```sql
CREATE TABLE pay_ledger (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, ts TEXT NOT NULL,
  type TEXT NOT NULL,            -- charge_captured | refund | deposit_forfeit | payout | fee | adjustment | reversal
  amount_minor INTEGER NOT NULL, currency TEXT NOT NULL,
  direction TEXT NOT NULL,       -- inflow | outflow
  psp_event_id TEXT NOT NULL, related_booking TEXT, related_customer TEXT,
  actor TEXT NOT NULL,           -- webhook:psp | human:<id> | agent
  reversal_of TEXT
);
CREATE UNIQUE INDEX pay_ledger_idem ON pay_ledger (psp_event_id);
```

On a verified PSP webhook: append the ledger row **first**, then drive the booking state change. The ledger leads. The append + state change should go in one `env.DB.batch()` for the same atomicity reason as the reserve (§4.2).

---

## 11. Analytics (in `plugins/analytics`)

**Right-size it.** Thousands of rows, not millions. Plain SQL over our tables; rollups (in the sweep) only if dashboards slow. No warehouse/OLAP/streaming.

- **Metrics:** revenue (booked/collected/pending/refunded), average ticket, bookings by service/resource/channel, **resource utilization %**, no-show & cancellation rates, new vs returning, intake funnel (started→held→booked→paid). Channel attribution via `created_via`.
- **Reads** run in-process over our D1 tables; **dashboard** is a React (Kumo) admin page. Optionally enable D1 **read replication** (`d1({ binding:"DB", session:"auto" })`); EmDash's rule: anonymous reads → nearest replica, **writes + authenticated reads → primary**. Latency feature, not an access boundary.
- **Per-deployment only.** Portfolio view is a separate opt-in export.

---

## 12. MCP — three servers, disjoint

1. **EmDash core MCP** — content/schema/media. Verified at `/_emdash/api/mcp` (POST), **stateless** `WebStandardStreamableHTTPServerTransport` (`routes/api/mcp.ts`), requires a `user` (session or API/OAuth token) with per-tool scope/role checks (`mcp/server.ts`). We don't touch it; the owner's agent also lists it.
2. **Owner business MCP** (ours) — read-only domain tools.
3. **Intake MCP** (ours) — caller-scoped reservation writes.

### 12.1 Owner business MCP — in-Worker DO + OAuth (settled wiring)
- Tools: analytics, inspect appointments/availability, balances + ledger history. Generating a CSV/summary is read-only; **persisting** it is out.
- **Hosted inside the EmDash Worker** as an `McpAgent` **Durable Object** (SQLite-backed → free tier), wrapped by `OAuthProvider`. Feasible and collision-free (verified): EmDash sites already ship a custom `src/worker.ts` (`demos/playground` adds DOs/KV via `durable_objects` + `migrations.new_sqlite_classes`); all EmDash routes live under `/_emdash/*` so `/mcp` `/authorize` `/token` `/register` don't collide; `OAuthProvider` passes every non-OAuth/non-`apiRoute` request through to `defaultHandler` untouched. The Astro handler is a **bare function**, so wrap it as `{ fetch }`:

  ```ts
  // apps/site/src/worker.ts
  import astroHandler from "@astrojs/cloudflare/entrypoints/server";  // bare fetch fn
  import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
  import { runSweep } from "../../../packages/sweep";
  export { OwnerMcp } from "../../../mcp/owner";          // McpAgent DO class
  // export { PluginBridge } from "@emdash-cms/cloudflare/sandbox";  // only if sandboxed plugins enabled

  const oauth = new OAuthProvider({
    apiRoute: "/mcp",
    apiHandler: OwnerMcp.serve("/mcp"),                   // read-only tools only
    defaultHandler: { fetch: astroHandler },             // everything else → EmDash/Astro
    authorizeEndpoint: "/authorize", tokenEndpoint: "/token", clientRegistrationEndpoint: "/register",
  });

  export default {
    fetch: (req: Request, env: any, ctx: ExecutionContext) => oauth.fetch(req, env, ctx),
    scheduled: (_c: ScheduledController, env: any, ctx: ExecutionContext) =>
      ctx.waitUntil(runSweep((env as any).DB)),          // §4.3 cron-trigger sweep
  } satisfies ExportedHandler;
  ```
- **Auth: OAuth 2.1** via `@cloudflare/workers-oauth-provider` (needs `OAUTH_KV`), with **Cloudflare Access** as upstream IdP (EmDash already integrates Access with `roleMapping` — `packages/cloudflare/src/auth/cloudflare-access.ts`).
- **Read-only is by construction:** the DO shares the Worker's `env.DB` (no scoped-binding write barrier exists), so read-only means **we register zero mutating tools**. Acceptable because tools are our deterministic parameterized reads (the model never emits SQL) and the surface is OAuth-gated.
- **Confirm-at-build:** EmDash also serves `/.well-known/oauth-authorization-server/_emdash` and `/.well-known/oauth-protected-resource`; ensure `OAuthProvider`'s own well-known paths don't clash (they're suffixed differently, so expected-clear — verify).

### 12.2 Intake MCP — reservation writes, caller-scoped
- Tools only: `check_availability`, `hold`, `confirm`, `reschedule`, `cancel` — reservations only, through scheduling in-process.
- **No ledger/analytics/cross-customer tools exist here.** An injected "refund/cancel-all" hits a surface with no such tool.
- **Auth: a service token** (CF secret), validated per request — the caller is a machine (the voice provider) carrying it in its function-calling config.
- **Hosted as a stateless `public: true` plugin route** in the EmDash Worker (`createMcpHandler` or raw transport), doing its own token check + caller-scoping. No DO needed (no session state); a `McpAgent` is a fine option for uniformity, DOs being cheap.
- **Abuse controls server-side:** rate-limit holds/cancels; enforce forfeit/refund policy regardless of caller claims.

### 12.3 Shared invariants
All authenticated. Tool sets **disjoint**. Owner = OAuth + read-only tools; intake = service token + reservation tools. All calls audited. Stateless MCP servers build a **new `McpServer` per request** (MCP SDK ≥1.26.0 security fix); `McpAgent` (the owner DO) is unaffected.

---

## 13. Build phases (execution order)

**Phase 0 — Scaffold (mostly done).** Scaffold EmDash (`npm create emdash@latest`, Node v22.12+); pnpm monorepo; `packages/core-domain`, `packages/db` (Kysely types + Migrator + `ensureSchema`), `packages/sweep`, `packages/tenant-config` (zod); custom `src/worker.ts` skeleton. Reference clone @ v0.15.0 in place. *Done when:* build + typecheck pass; `_template` validates; `ensureSchema()` applies `_smb_migrations` to local D1; a query via `locals.emdash.db` works from a plugin route; the live account confirms Cron-Trigger availability (§15).

**Phase 1 — Scheduling (the risk; build first).** `sched_*` via `ensureSchema()` (partial unique index); reserve via **`env.DB.batch()`** (never a Kysely transaction); holds expired by the `scheduled()` sweep; RRULE availability projected onto the grid with timezone. *Done when:* concurrent confirms on one cell → exactly one wins (batch rolls back the rest); a hold expires via the sweep on a **zero-traffic** worker; idempotent replays return the original; DST boundary correct.

**Phase 2 — Scheduling admin UI.** Native React (Kumo) calendar/availability editor/appointment list, fetching the plugin's routes (`X-EmDash-Request:1` on writes). *Done when:* an admin sets availability and books/cancels; a duplicate active booking is rejected cleanly.

**Phase 3 — Intake agent.** `public: true` webhook routes + signature verification + Zod + `packages/llm` + reservation tools; caller-scoping enforced. *Done when:* a simulated voice/WhatsApp intake books end-to-end; a replay is a no-op; the agent can't touch another customer's bookings.

**Phase 4 — Payments + ledger.** `packages/payments-sdk` + payments plugin; per-session policy; prepay-to-confirm + slow-method provisional path; cancel→refund/forfeit; append-only ledger `UNIQUE(psp_event_id)`; ledger-append + state-change in one `env.DB.batch()`. *Done when:* a sandbox payment confirms a held booking; a duplicate webhook adds no row and doesn't double-confirm; charge→refund yields the right projected balance with no edits/deletes.

**Phase 5 — Notifications.** Email (provider + `email:deliver`) / WhatsApp from events + sweep; localized. *Done when:* confirm/cancel/reminder deliver in the client's locale.

**Phase 6 — Analytics.** SQL reads + metrics catalog + React dashboard. *Done when:* revenue, utilization, no-show/cancellation, channel attribution, funnel render for seeded data and match hand-computed values.

**Phase 7 — MCP.** Owner MCP (`McpAgent` DO + `OAuthProvider` in the worker entry, `OAUTH_KV`, no mutating tools) + intake MCP (`public:true` route, service token, reservation tools only); shared defs in `mcp/tools`; coexist with EmDash core MCP. *Done when:* the owner agent answers read questions and exposes no mutating tool; the intake server writes only the calling customer's reservations; both reject unauthenticated; an injected "refund/cancel-all" fails for lack of any such tool.

**Phase 8 — Deploy pipeline.** Config-driven per-client deploy (durable-objects + crons + OAUTH_KV in rendered wrangler) + secret sync + smoke test for two sample clients with different enabled-plugin sets, zero code differences. *Done when:* both deploy from one pipeline (free tier) and pass smoke tests.

---

## 14. Per-client deployment, concretely

**One EmDash Worker** + D1 + R2 + KV + `OAUTH_KV` in the client's account. The owner MCP rides **inside** that Worker as a SQLite-backed `McpAgent` DO; the intake MCP is a public route in the same Worker; a Workers **Cron Trigger** drives the sweep. A custom `src/worker.ts` (§12.1) composes all three. Remaining real costs: a scoped API token per account, and per-client secrets (`EMDASH_ENCRYPTION_KEY` + PSP/LLM/WhatsApp + intake token + OAuth client creds). **Free tier suffices** (Workers + SQLite DOs + Cron Triggers); **Workers Paid (~$5/mo)** only for sandboxed third-party plugins. Operational cost is linear in clients → the pipeline (§8) is mandatory from client #1.

---

## 15. Verification status — all former [VERIFY] items resolved

**Resolved against `reference/emdash/` v0.15.0 + Cloudflare docs (May 2026):**
1. **Atomic reserve** → **`env.DB.batch([...])`**, the only atomic primitive on D1. Kysely `.transaction()` / EmDash `withTransaction()` **silently degrade to non-atomic** on D1 (`core/src/database/transaction.ts:1-55`) — must not be used for the reserve. Raw binding via `cloudflare:workers` (`d1.ts:192`); partial unique index rejects the batch; catch `"UNIQUE constraint failed"` (`records-consumer.ts:566`, `handlers/taxonomies.ts`).
2. **Our schema setup** → **lazy first-touch `ensureSchema()`** (globalThis `Symbol.for` singleton + own Kysely `Migrator` with `_smb_migrations`/`_smb_migrations_lock` + race-recovery mirroring `runner.ts:257-321`). `plugin:install` is **not** reliable for native plugins (`manager.ts:165`). Core tables exist first (`emdash-runtime.ts:1291`). We're the first plugin to own SQL tables (others use `ctx.storage`).
3. **OAuthProvider wrap** → feasible/collision-free. Custom `src/worker.ts` (`main: ./src/worker.ts`), `defaultHandler: { fetch: astroHandler }`, DOs via `durable_objects` + `migrations.new_sqlite_classes` (`demos/playground/wrangler.jsonc`). All EmDash routes are under `/_emdash/*`.
4. **Cron sweep** → our **own Workers Cron Trigger** `scheduled()` against `env.DB`. EmDash's `tick()` isn't exported and its piggyback scheduler is dead at zero traffic (`DEBOUNCE_MS=60s`, `piggyback.ts:16`). Cron Triggers: 1-min granularity, `scheduled(controller,env,ctx)`.
5. **Version** → EmDash **v0.15.0** (clone's `packages/core/package.json`), not v0.1.0. Pin it.

**Also reconfirmed:** in-process D1 via `locals.emdash.db`/`getDb()` (`astro/types.ts:410`, `loader.ts:470`); runtime DDL + partial indexes (`registry.ts:689`, `031_bylines.ts`); `ctx.cron` exists but CF-piggyback; plugin routes + public/CSRF model; Cloudflare Access RBAC (`cloudflare-access.ts`); SQLite DOs free-tier; core MCP stateless at `/_emdash/api/mcp`; Kumo admin, no `usePluginAPI`; collections `ec_*` + seed file/CLI.

**Confirm-at-build (operational, not architectural):**
- **Cron-Trigger free-tier availability** — Cloudflare's own docs are internally inconsistent (one page implies "not on Free," several others state 5/account on Free). Verify on the actual client account at first deploy; worst case, the deploy needs Workers Paid for the sweep (still ~$5/mo) or we lean on a cheap external 1-min ping.
- **OAuthProvider `/.well-known/*` paths** vs EmDash's `/.well-known/oauth-*` — expected-clear (different suffixes); verify when wiring Phase 7.
- EmDash is **pre-1.0** — pin v0.15.x; `reference/emdash/` is authoritative over this spec.

---

## 16. Changelog

**v1 → v2 (verified) and v2 self-corrections:**

| Area | v1 / early-v2 | settled v2 |
|---|---|---|
| Plugin DB access | "direct D1 through the plugin system" | `ctx` has **no SQL**; native code uses `locals.emdash.db` (Kysely) / raw `env.DB` in-process |
| Runtime DDL | (v1: via `plugin:install`) / (early-v2: "forbidden") | **Allowed** (EmDash does it, `registry.ts:689`) |
| Schema setup | runtime DDL in `plugin:install` / pre-deploy wrangler migrations | **Lazy `ensureSchema()` guard** — `plugin:install` doesn't fire for native plugins (`manager.ts:165`); our own Kysely Migrator + race-recovery |
| **Reserve atomicity** | (unspecified / "Kysely transaction") | **`env.DB.batch()` only** — Kysely/`withTransaction()` silently non-atomic on D1 (`transaction.ts`) — *correctness trap avoided* |
| Slot model | ambiguous | **discrete-grid**, partial unique index per cell, batch reserve |
| cron | "simple sweep" / `ctx.cron` | **own Workers Cron Trigger** `scheduled()` (EmDash cron dead at zero traffic, `tick()` not exported) |
| Owner MCP | separate Worker w/ "read-only D1 binding" | **in-Worker `McpAgent` DO + `OAuthProvider`** (one deploy, free-tier DO); read-only **by construction**; wiring in §12.1 |
| Intake MCP | separate or route | stateless **public route + service token** in the EmDash Worker |
| Workers tier | "[VERIFY]" | **Free tier** (Workers + SQLite DOs + Cron Triggers, the last to confirm on-account); Paid only for sandboxed plugins |
| Auth | unspecified | Passkeys default; **Cloudflare Access** + `roleMapping`; permission-based RBAC |
| Admin UI | "React" | React via `admin.entry`, **Kumo** components; no `usePluginAPI` (fetch routes) |
| Version / source | "v0.1.0" / skill-file read | **v0.15.0**, pinned; **read-only reference clone** at `reference/emdash/` |
