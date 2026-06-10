/**
 * Native EmDash plugin exposing the booking core as authenticated reservation
 * routes (hold / confirm / cancel).
 *
 * This is a thin adapter over the already-tested booking functions in
 * `./booking`. It adapts our domain to EmDash 0.15's native-plugin route API:
 *
 *  - `definePlugin` is imported from `"emdash"` and given
 *    `{ id, version, capabilities, routes }` (PluginDefinition). Verified
 *    against reference/emdash/packages/core/src/plugins/define-plugin.ts and the
 *    first-party api-test plugin (packages/plugins/api-test/src/index.ts).
 *  - The native handler receives a SINGLE combined `RouteContext` argument
 *    (types.ts RouteContext l.1055; api-routes.mdx: sandboxed handlers take
 *    `(routeCtx, ctx)`, native handlers take one combined `ctx`).
 *  - `z` is imported from `"astro/zod"`, NOT the bare `"zod"`. EmDash's route
 *    `input` field is typed `input?: z.ZodType<TInput>` where `z` comes from
 *    `"astro/zod"` (types.ts l.34, l.1069). In this workspace `astro/zod`
 *    resolves to astro 6.4.2's bundled zod 4.4.3 — the exact `z` EmDash's route
 *    types are declared against. The bare `"zod"` resolves to zod 3.25.76 here,
 *    whose `ZodObject` is structurally distinct from zod v4's `ZodType`
 *    (missing the v4 `$ZodTypeInternals` members) and is therefore NOT
 *    assignable to EmDash's `input` field (TS2740). Importing from `"astro/zod"`
 *    is the exact pattern EmDash's own plugins and docs use (forms/embeds
 *    src/schemas.ts l.1; api-routes.mdx l.18).
 *  - `ctx.input` is typed `unknown`, by design: `PluginDefinition.routes` is
 *    `Record<string, PluginRoute>` (types.ts l.1258) — NOT generic per route —
 *    so `PluginRoute<TInput>` always collapses to `TInput = unknown`. The docs
 *    say so explicitly: "input: unknown; // narrow with the `input` Zod schema
 *    at the route level" (api-routes.mdx Route context reference). So each
 *    handler narrows `ctx.input` by parsing it through that route's schema,
 *    which also gives us defensive runtime validation in addition to EmDash's
 *    own pre-dispatch parse.
 *  - Routes are authenticated by default (no `public: true`); a public
 *    webhook-style intake route is a later task.
 *  - Cloudflare bindings are NOT on the route context (RouteContext exposes
 *    storage/kv/content/etc, no raw D1). The raw D1 binding is reached through
 *    the Workers runtime `env` from `"cloudflare:workers"`, the same way
 *    EmDash's own cloudflare package reaches D1 (packages/cloudflare/src/db/d1.ts).
 *    `env.DB` is typed `D1Database` via the `Cloudflare.Env` interface merge in
 *    `./env.d.ts`, so no cast is needed.
 *
 *  Hardening (this revision):
 *  - INPUT BOUNDS (`HoldBody`): a hostile/buggy `durationMinutes` or grid would
 *    make `occupiedCellStarts` build a multi-million-element array BEFORE any DB
 *    call (isolate OOM), and a non-date `startUtc` would reach
 *    `new Date(NaN).toISOString()` and throw a raw RangeError. The schema now
 *    caps every numeric field and requires an ISO datetime, and the handler
 *    additionally rejects any duration+grid combo whose total cell count
 *    exceeds `MAX_CELLS` (defense-in-depth + keeps the reserve batch under D1's
 *    ~100-statement / bound-param limit).
 *  - ERROR WRAPPING: each handler body runs inside `runHandler`, which maps
 *    known domain outcomes to clean shapes and turns ANY other throw (raw D1
 *    text, ZodError, RangeError, deploy misconfig) into a generic
 *    `{ ok:false, error:"INTERNAL" }` — never leaking schema/error text to the
 *    caller. Unexpected throws are logged via `ctx.log` (the EmDash
 *    `LogAccess`, always present on the route context per types.ts l.417).
 *  - TENANT FROM ENV: `tenant_id` is sourced from the Worker env (`TENANT_ID`,
 *    a deploy-time wrangler var per PLATFORM_SPEC.v2 §7/§12), NOT the client
 *    request body — trusting a client-supplied tenant id is a tenant-spoofing
 *    vector once multi-tenant / public intake lands.
 *
 * This module is the runtime `entrypoint` referenced by the descriptor in
 * `./plugin-descriptor.ts`. EmDash's generated virtual module imports the named
 * `createPlugin` export from here at request time (the only place the
 * `cloudflare:workers` import below is allowed to load), mirroring
 * @emdash-cms/plugin-embeds (embeds/src/index.ts l.151 `export function
 * createPlugin(): ResolvedPlugin`). `export default createPlugin` is the
 * convenience default the embeds plugin also ships.
 */
import { definePlugin } from "emdash";
import type { ResolvedPlugin, RouteContext } from "emdash";
import { env as workersEnv } from "cloudflare:workers";
import { z } from "astro/zod";
import type { D1Database } from "@cloudflare/workers-types/experimental";
import { ensureSchema } from "@smb/db";
import { occupiedCellStarts, requiredCells } from "@smb/core-domain";
import { hold, confirmBooking, cancelBooking } from "./booking";
import { SlotTakenError } from "./errors";

/**
 * Maximum number of grid cells a single hold may occupy. 96 = one full day at a
 * 15-minute grid (24h / 15min). No legitimate single appointment spans more
 * than a day, and this keeps the reserve batch (1 header + N cell INSERTs) well
 * under D1's ~100-statement / bound-parameter ceiling. The schema already caps
 * `durationMinutes` at 1440 and the grid at 15|30, so the worst individually
 * in-bounds combo (1440min @ 15min grid + buffers) is exactly what this guards.
 */
const MAX_CELLS = 96;

/**
 * Worker-env shape this plugin reads. `DB` and `TENANT_ID` are declared on the
 * `Cloudflare.Env` merge in `./env.d.ts`, so `workersEnv` is typed; the alias
 * keeps the two reads readable.
 */
type SchedulingEnv = { DB: D1Database; TENANT_ID: string };

/**
 * Test seam. Under `@cloudflare/vitest-pool-workers` the `env` exported from
 * `cloudflare:workers` is `undefined` (the pool injects bindings via
 * `cloudflare:test`'s `env`, not the runtime `cloudflare:workers` binding —
 * verified empirically). In production (real workerd, the EmDash host) the
 * `cloudflare:workers` `env` IS populated — that is exactly how EmDash's own D1
 * adapter reaches the binding (packages/cloudflare/src/db/d1.ts). So tests
 * inject the env here; production falls through to the real binding.
 */
let testEnv: SchedulingEnv | undefined;

/** @internal test-only: inject the Worker env the handlers should read. */
export function __setTestEnv(e: SchedulingEnv | undefined): void {
  testEnv = e;
}

function resolveEnv(): SchedulingEnv {
  const e = (testEnv ?? (workersEnv as SchedulingEnv | undefined));
  if (!e) {
    // Neither a test env nor the runtime binding is available. This is a
    // misconfiguration, not a client error; the wrapper turns it into INTERNAL.
    throw new Error("scheduling: Worker env is unavailable");
  }
  return e;
}

const HoldBody = z.object({
  resourceId: z.string(),
  serviceId: z.string(),
  customerRef: z.string(),
  // Must be a real ISO datetime (zod v4 via astro/zod). Rejects garbage BEFORE
  // any Date math, so `new Date(NaN).toISOString()` can never throw downstream.
  startUtc: z.string().datetime(),
  // ≤ 24h: a sane per-appointment cap that bounds the cell array up front.
  durationMinutes: z.number().int().positive().max(1440),
  bufferBeforeMin: z.number().int().nonnegative().max(1440).default(0),
  bufferAfterMin: z.number().int().nonnegative().max(1440).default(0),
  // Only 15 or 30 are valid grids (matches @smb/tenant-config's
  // SchedulingConfigSchema). A literal union also rules out a 0/negative grid
  // that would make the cell loop diverge.
  gridMinutes: z.union([z.literal(15), z.literal(30)]),
  holdTtlSeconds: z.number().int().min(60),
  idemKey: z.string(),
});

const BookingIdBody = z.object({ bookingId: z.string() });

/**
 * Run a handler body, mapping known domain outcomes to clean response shapes
 * and collapsing every other throw to a generic INTERNAL — so a raw D1 error
 * (schema text, `UNIQUE constraint failed: ...`), a ZodError from a bypassed
 * pre-validation, a RangeError, or a deploy misconfig never leaks to the
 * caller. Unexpected throws are logged via the EmDash route logger.
 */
async function runHandler(
  ctx: RouteContext,
  body: () => Promise<unknown>,
): Promise<unknown> {
  try {
    return await body();
  } catch (e) {
    if (e instanceof SlotTakenError) return { ok: false, error: "SLOT_TAKEN" };
    // Unexpected: do NOT surface e.message/D1 text. Log internally, return generic.
    ctx.log.error("scheduling route handler failed", {
      route: ctx.plugin?.id,
      // Class name only — not the message, which can carry SQL/constraint text.
      kind: e instanceof Error ? e.name : typeof e,
    });
    return { ok: false, error: "INTERNAL" };
  }
}

export function createPlugin(): ResolvedPlugin {
  return definePlugin({
  id: "scheduling",
  version: "0.1.0",
  capabilities: [],
  routes: {
    hold: {
      input: HoldBody,
      handler: (ctx) =>
        runHandler(ctx, async () => {
          const env = resolveEnv();
          const d1 = env.DB;
          await ensureSchema(d1);
          const i = HoldBody.parse(ctx.input);
          const cells = requiredCells(
            i.durationMinutes,
            i.bufferBeforeMin,
            i.bufferAfterMin,
            i.gridMinutes,
          );
          // Bound the resulting cell count BEFORE building the array / touching
          // the reserve batch. Catches a duration+grid combo that is each
          // individually in-bounds but together produces too many cells.
          if (cells > MAX_CELLS) {
            return { ok: false, error: "BOOKING_TOO_LARGE" };
          }
          const endUtc = new Date(
            Date.parse(i.startUtc) +
              (i.durationMinutes + i.bufferAfterMin) * 60000,
          ).toISOString();
          const cellStarts = occupiedCellStarts(
            i.startUtc,
            i.durationMinutes,
            i.bufferBeforeMin,
            i.bufferAfterMin,
            i.gridMinutes,
          );
          // occupiedCellStarts can exceed requiredCells for a non-aligned start
          // (grid.ts contract); re-check the materialized length to be safe.
          if (cellStarts.length > MAX_CELLS) {
            return { ok: false, error: "BOOKING_TOO_LARGE" };
          }
          const { id } = await hold(d1, {
            tenantId: env.TENANT_ID,
            resourceId: i.resourceId,
            serviceId: i.serviceId,
            customerRef: i.customerRef,
            startUtc: i.startUtc,
            endUtc,
            cellStarts,
            createdVia: "web",
            idemKey: i.idemKey,
            nowMs: Date.now(),
            holdTtlSeconds: i.holdTtlSeconds,
          });
          return { ok: true, id, cells };
        }),
    },
    confirm: {
      input: BookingIdBody,
      handler: (ctx) =>
        runHandler(ctx, async () => {
          const d1 = resolveEnv().DB;
          await ensureSchema(d1);
          const { bookingId } = BookingIdBody.parse(ctx.input);
          await confirmBooking(d1, bookingId);
          return { ok: true };
        }),
    },
    cancel: {
      input: BookingIdBody,
      handler: (ctx) =>
        runHandler(ctx, async () => {
          const d1 = resolveEnv().DB;
          await ensureSchema(d1);
          const { bookingId } = BookingIdBody.parse(ctx.input);
          await cancelBooking(d1, bookingId);
          return { ok: true };
        }),
    },
  },
  });
}

export default createPlugin;
