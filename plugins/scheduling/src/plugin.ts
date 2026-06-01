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
 * This module is the runtime `entrypoint` referenced by the descriptor in
 * `./plugin-descriptor.ts`. EmDash's generated virtual module imports the named
 * `createPlugin` export from here at request time (the only place the
 * `cloudflare:workers` import below is allowed to load), mirroring
 * @emdash-cms/plugin-embeds (embeds/src/index.ts l.151 `export function
 * createPlugin(): ResolvedPlugin`). `export default createPlugin` is the
 * convenience default the embeds plugin also ships.
 */
import { definePlugin } from "emdash";
import type { ResolvedPlugin } from "emdash";
import { env } from "cloudflare:workers";
import { z } from "astro/zod";
import type { D1Database } from "@cloudflare/workers-types/experimental";
import { ensureSchema } from "@smb/db";
import { occupiedCellStarts, requiredCells } from "@smb/core-domain";
import { hold, confirmBooking, cancelBooking } from "./booking";
import { SlotTakenError } from "./errors";

const HoldBody = z.object({
  tenantId: z.string(),
  resourceId: z.string(),
  serviceId: z.string(),
  customerRef: z.string(),
  startUtc: z.string(),
  durationMinutes: z.number().int().positive(),
  bufferBeforeMin: z.number().int().nonnegative().default(0),
  bufferAfterMin: z.number().int().nonnegative().default(0),
  gridMinutes: z.number().int().positive(),
  holdTtlSeconds: z.number().int().min(60),
  idemKey: z.string(),
});

const BookingIdBody = z.object({ bookingId: z.string() });

function db(): D1Database {
  return env.DB;
}

export function createPlugin(): ResolvedPlugin {
  return definePlugin({
  id: "scheduling",
  version: "0.1.0",
  capabilities: [],
  routes: {
    hold: {
      input: HoldBody,
      handler: async (ctx) => {
        const d1 = db();
        await ensureSchema(d1);
        const i = HoldBody.parse(ctx.input);
        const cells = requiredCells(
          i.durationMinutes,
          i.bufferBeforeMin,
          i.bufferAfterMin,
          i.gridMinutes,
        );
        const endUtc = new Date(
          Date.parse(i.startUtc) + (i.durationMinutes + i.bufferAfterMin) * 60000,
        ).toISOString();
        const cellStarts = occupiedCellStarts(
          i.startUtc,
          i.durationMinutes,
          i.bufferBeforeMin,
          i.bufferAfterMin,
          i.gridMinutes,
        );
        try {
          const { id } = await hold(d1, {
            tenantId: i.tenantId,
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
        } catch (e) {
          if (e instanceof SlotTakenError) return { ok: false, error: "SLOT_TAKEN" };
          throw e;
        }
      },
    },
    confirm: {
      input: BookingIdBody,
      handler: async (ctx) => {
        const d1 = db();
        await ensureSchema(d1);
        const { bookingId } = BookingIdBody.parse(ctx.input);
        await confirmBooking(d1, bookingId);
        return { ok: true };
      },
    },
    cancel: {
      input: BookingIdBody,
      handler: async (ctx) => {
        const d1 = db();
        await ensureSchema(d1);
        const { bookingId } = BookingIdBody.parse(ctx.input);
        await cancelBooking(d1, bookingId);
        return { ok: true };
      },
    },
  },
  });
}

export default createPlugin;
