/**
 * First runtime coverage of the hold/confirm/cancel ROUTE HANDLERS (previously
 * typecheck-only). We drive the handlers directly:
 *
 *   const plugin = createPlugin();              // ResolvedPlugin
 *   await plugin.routes.hold.handler(ctx);      // PluginRoute.handler(ctx)
 *
 * `ResolvedPlugin.routes` is `Record<string, PluginRoute>` and `definePlugin`
 * passes `routes` through unchanged (reference define-plugin.ts l.194), so the
 * handlers are reachable as `plugin.routes.<name>.handler`.
 *
 * ENV SEAM. The handler reads its D1 + tenant id from the `cloudflare:workers`
 * `env`. Under `@cloudflare/vitest-pool-workers` that `env` is `undefined`
 * (verified empirically: `import { env } from "cloudflare:workers"` is
 * undefined inside the pool; the pool injects bindings via `cloudflare:test`'s
 * `env` instead). So we feed the test's `cloudflare:test` env into the plugin's
 * test seam (`__setTestEnv`). That env carries both `DB` and `TENANT_ID`
 * (TENANT_ID comes from the miniflare `bindings` in vitest.config.ts). In
 * production the seam is never set and the handler falls through to the real
 * `cloudflare:workers` binding — exactly how EmDash's own D1 adapter reaches it.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { RouteContext } from "emdash";
import { env } from "cloudflare:test";
import { ensureSchema } from "@smb/db";
import { getBooking } from "../src/booking";
import { createPlugin, __setTestEnv } from "../src/plugin";

const plugin = createPlugin();

/** `ResolvedPlugin.routes` is `Record<string, PluginRoute>`; assert presence. */
function route(name: "hold" | "confirm" | "cancel") {
  const r = plugin.routes[name];
  if (!r) throw new Error(`missing route: ${name}`);
  return r;
}

/** Minimal RouteContext stub: handlers read ctx.input, ctx.log, ctx.plugin. */
function makeCtx(input: unknown) {
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  // The handler only touches input/log/plugin; cast through unknown for the rest.
  return {
    ctx: {
      input,
      log,
      plugin: { id: "scheduling", version: "0.1.0" },
    } as unknown as RouteContext,
    log,
  };
}

const baseHold = {
  resourceId: "rh",
  serviceId: "s1",
  customerRef: "c1",
  startUtc: "2026-05-01T13:00:00.000Z",
  durationMinutes: 30,
  bufferBeforeMin: 0,
  bufferAfterMin: 0,
  gridMinutes: 15 as const,
  holdTtlSeconds: 600,
  idemKey: "p-k1",
};

async function callHold(input: unknown) {
  const { ctx, log } = makeCtx(input);
  const res = (await route("hold").handler(ctx)) as Record<string, unknown>;
  return { res, log };
}

async function countCells(resourceId: string, cellStart: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM sched_cell WHERE resource_id=? AND cell_start=? AND status IN ('held','pending_payment','confirmed')",
  )
    .bind(resourceId, cellStart)
    .first();
  return (row as { n: number }).n;
}

beforeAll(async () => {
  __setTestEnv({ DB: env.DB, TENANT_ID: env.TENANT_ID });
  await ensureSchema(env.DB);
});

afterAll(() => {
  __setTestEnv(undefined);
});

describe("scheduling plugin route handlers", () => {
  it("env reachability: the test pool exposes DB + TENANT_ID via cloudflare:test", () => {
    // Documents the env gap: cloudflare:test's env carries the bindings the
    // handler needs; cloudflare:workers' env is undefined under this pool.
    expect(env.DB).toBeDefined();
    expect(env.TENANT_ID).toBe("default");
  });

  it("(1) hold with a free slot returns {ok,id,cells} and lands a row in D1", async () => {
    const { res } = await callHold({ ...baseHold, idemKey: "p-free" });
    expect(res.ok).toBe(true);
    expect(typeof res.id).toBe("string");
    expect(res.cells).toBe(2); // 30min @ 15min grid = 2 cells
    const b = await getBooking(env.DB, res.id as string);
    expect(b).not.toBeNull();
    expect(b?.status).toBe("held");
    // tenant_id came from env, not the (now-absent) request body.
    const row = await env.DB.prepare(
      "SELECT tenant_id FROM sched_booking WHERE id=?",
    )
      .bind(res.id as string)
      .first();
    expect((row as { tenant_id: string }).tenant_id).toBe("default");
  });

  it("(2) hold on an already-held cell returns SLOT_TAKEN (no throw)", async () => {
    const cellSlot = {
      ...baseHold,
      startUtc: "2026-05-02T13:00:00.000Z",
      durationMinutes: 15,
    };
    const first = await callHold({ ...cellSlot, customerRef: "a", idemKey: "p-st-1" });
    expect(first.res.ok).toBe(true);
    const second = await callHold({ ...cellSlot, customerRef: "b", idemKey: "p-st-2" });
    expect(second.res).toEqual({ ok: false, error: "SLOT_TAKEN" });
  });

  it("(3) hold exceeding the cell-count cap returns BOOKING_TOO_LARGE and writes no row", async () => {
    // 1440min (24h, the schema max) @ 15min grid = 96 cells == MAX_CELLS, which
    // is allowed; push one cell over with a buffer so cells = 97 > 96.
    const start = "2026-05-03T00:00:00.000Z";
    const { res } = await callHold({
      ...baseHold,
      startUtc: start,
      durationMinutes: 1440,
      bufferAfterMin: 15,
      idemKey: "p-big",
    });
    expect(res).toEqual({ ok: false, error: "BOOKING_TOO_LARGE" });
    // The bound fires BEFORE reserve, so nothing was written.
    const b = await getBooking(env.DB, "bk_p-big");
    expect(b).toBeNull();
    expect(await countCells(baseHold.resourceId, start)).toBe(0);
  });

  it("(4) hold with garbage startUtc is wrapped as INTERNAL, leaking no schema text", async () => {
    // Directly invoking the handler bypasses EmDash's dispatcher pre-validation
    // (which would 400 before the handler in production). So the handler's own
    // `HoldBody.parse` throws a ZodError, caught by runHandler -> INTERNAL.
    const { res, log } = await callHold({ ...baseHold, startUtc: "not-a-date", idemKey: "p-bad" });
    expect(res).toEqual({ ok: false, error: "INTERNAL" });
    // Generic error only — no raw message/SQL/schema text in the response.
    expect(Object.keys(res)).toEqual(["ok", "error"]);
    // The unexpected throw was logged internally (with class name, not message).
    expect(log.error).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(log.error.mock.calls[0]);
    expect(logged).not.toMatch(/sched_/);
    expect(logged).not.toMatch(/not-a-date/);
  });

  it("(5) confirm flips status; cancel frees the cell for a fresh booking", async () => {
    const start = "2026-05-04T13:00:00.000Z";
    const held = await callHold({
      ...baseHold,
      startUtc: start,
      durationMinutes: 15,
      idemKey: "p-cc-1",
    });
    expect(held.res.ok).toBe(true);
    const id = held.res.id as string;

    // confirm
    const { ctx: cCtx } = makeCtx({ bookingId: id });
    const cRes = await route("confirm").handler(cCtx);
    expect(cRes).toEqual({ ok: true });
    expect((await getBooking(env.DB, id))?.status).toBe("confirmed");
    expect(await countCells(baseHold.resourceId, start)).toBe(1);

    // cancel
    const { ctx: xCtx } = makeCtx({ bookingId: id });
    const xRes = await route("cancel").handler(xCtx);
    expect(xRes).toEqual({ ok: true });
    expect((await getBooking(env.DB, id))?.status).toBe("cancelled");
    expect(await countCells(baseHold.resourceId, start)).toBe(0);

    // freed cell is bookable again
    const rebook = await callHold({
      ...baseHold,
      startUtc: start,
      durationMinutes: 15,
      customerRef: "c-new",
      idemKey: "p-cc-2",
    });
    expect(rebook.res.ok).toBe(true);
    expect(await countCells(baseHold.resourceId, start)).toBe(1);
  });
});
