import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { ensureSchema } from "@smb/db";
import { runSweep } from "../src/sweep";

beforeAll(async () => { await ensureSchema(env.DB); });

async function seedHold(id: string, expiresAt: string) {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO sched_booking (id,tenant_id,resource_id,service_id,customer_ref,start_utc,end_utc,status,expires_at,idem_key,created_via) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
    ).bind(id,"t1","rs","s1","c1","2026-05-01T10:00:00.000Z","2026-05-01T10:30:00.000Z","held",expiresAt,`idem-${id}`,"web"),
    env.DB.prepare(
      "INSERT INTO sched_cell (booking_id,tenant_id,resource_id,cell_start,status) VALUES (?,?,?,?,?)"
    ).bind(id,"t1","rs",`cell-${id}`,"held"),
  ]);
}

describe("runSweep", () => {
  it("expires holds past expires_at and frees their cells", async () => {
    const now = Date.parse("2026-05-01T09:30:00.000Z");
    await seedHold("expired", "2026-05-01T09:00:00.000Z"); // past
    await seedHold("fresh", "2026-05-01T10:00:00.000Z");   // future

    const { expired } = await runSweep(env.DB, now);
    expect(expired).toBe(1);

    const e = await env.DB.prepare("SELECT status FROM sched_booking WHERE id='expired'").first();
    const f = await env.DB.prepare("SELECT status FROM sched_booking WHERE id='fresh'").first();
    expect((e as { status: string }).status).toBe("cancelled");
    expect((f as { status: string }).status).toBe("held");

    const ec = await env.DB.prepare("SELECT status FROM sched_cell WHERE booking_id='expired'").first();
    expect((ec as { status: string }).status).toBe("cancelled"); // cell freed too
  });

  it("is a no-op when nothing is expired", async () => {
    const { expired } = await runSweep(env.DB, Date.parse("2026-05-01T08:00:00.000Z"));
    expect(expired).toBe(0);
  });

  it("expires multiple holds in a single sweep", async () => {
    await seedHold("multi-a", "2026-05-02T08:00:00.000Z");
    await seedHold("multi-b", "2026-05-02T08:15:00.000Z");
    await seedHold("multi-c", "2026-05-02T08:30:00.000Z");
    await seedHold("multi-fresh", "2026-05-02T12:00:00.000Z");
    const { expired } = await runSweep(env.DB, Date.parse("2026-05-02T09:00:00.000Z"));
    expect(expired).toBe(3);
    for (const id of ["multi-a","multi-b","multi-c"]) {
      const b = await env.DB.prepare("SELECT status FROM sched_booking WHERE id=?").bind(id).first();
      expect((b as { status: string }).status).toBe("cancelled");
      const c = await env.DB.prepare("SELECT status FROM sched_cell WHERE booking_id=?").bind(id).first();
      expect((c as { status: string }).status).toBe("cancelled");
    }
    const fresh = await env.DB.prepare("SELECT status FROM sched_booking WHERE id='multi-fresh'").first();
    expect((fresh as { status: string }).status).toBe("held");
  });

  // C2 (Critical TOCTOU): runSweep is SELECT-then-UPDATE across two D1 round-trips.
  // If a held booking is confirmed in the SELECT->UPDATE gap, its id is already in
  // the `ids` list. An UNGUARDED UPDATE (no `status='held'` filter) would then cancel
  // a now-confirmed (paid) booking and free its cell for resale. We can't pause inside
  // runSweep, so we replicate its two phases here with a confirm interleaved between
  // them, and assert the confirmed booking survives and is NOT counted as expired.
  it("does NOT cancel a booking confirmed in the SELECT->UPDATE gap", async () => {
    await seedHold("gap-victim", "2026-05-04T09:00:00.000Z"); // past -> selected
    const nowMs = Date.parse("2026-05-04T09:30:00.000Z");
    const nowIso = new Date(nowMs).toISOString();

    // Phase 1: SELECT (same query runSweep uses) — captures the still-held id.
    const due = await env.DB.prepare(
      "SELECT id FROM sched_booking WHERE status='held' AND expires_at IS NOT NULL AND expires_at < ?"
    ).bind(nowIso).all();
    const ids = ((due.results ?? []) as { id: string }[]).map((r) => r.id);
    expect(ids).toContain("gap-victim");

    // GAP: the customer confirms in the window between SELECT and UPDATE.
    await env.DB.batch([
      env.DB.prepare("UPDATE sched_booking SET status='confirmed' WHERE id='gap-victim'"),
      env.DB.prepare("UPDATE sched_cell SET status='confirmed' WHERE booking_id='gap-victim'"),
    ]);

    // Phase 2: runSweep's guarded batch UPDATE. With `AND status='held'` the
    // now-confirmed row is skipped; meta.changes reports the honest count.
    const placeholders = ids.map(() => "?").join(",");
    const [, bookingUpdate] = await env.DB.batch([
      env.DB.prepare(`UPDATE sched_cell SET status='cancelled' WHERE booking_id IN (${placeholders}) AND status='held'`).bind(...ids),
      env.DB.prepare(`UPDATE sched_booking SET status='cancelled' WHERE id IN (${placeholders}) AND status='held'`).bind(...ids),
    ]);

    // The confirmed booking and its cell survive — no double-book.
    const b = await env.DB.prepare("SELECT status FROM sched_booking WHERE id='gap-victim'").first();
    expect((b as { status: string }).status).toBe("confirmed");
    const c = await env.DB.prepare("SELECT status FROM sched_cell WHERE booking_id='gap-victim'").first();
    expect((c as { status: string }).status).toBe("confirmed");
    // Honest expired count: rows the header UPDATE actually changed (0 here).
    expect(bookingUpdate?.meta.changes).toBe(0);
  });

  it("does NOT sweep a confirmed booking even with a stale expires_at", async () => {
    // confirmed-stale: paid booking with a past expires_at — must NOT be swept
    await env.DB.batch([
      env.DB.prepare("INSERT INTO sched_booking (id,tenant_id,resource_id,service_id,customer_ref,start_utc,end_utc,status,expires_at,idem_key,created_via) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
        .bind("confirmed-stale","t1","rs","s1","c1","2026-05-03T11:00:00.000Z","2026-05-03T11:30:00.000Z","confirmed","2026-05-03T09:00:00.000Z","idem-confirmed-stale","web"),
      env.DB.prepare("INSERT INTO sched_cell (booking_id,tenant_id,resource_id,cell_start,status) VALUES (?,?,?,?,?)")
        .bind("confirmed-stale","t1","rs","cell-confirmed-stale","confirmed"),
    ]);
    // a held control that SHOULD be swept at the same nowMs, proving the sweep ran
    await seedHold("held-control", "2026-05-03T09:00:00.000Z");
    const { expired } = await runSweep(env.DB, Date.parse("2026-05-03T09:30:00.000Z"));
    expect(expired).toBe(1); // only held-control
    const c = await env.DB.prepare("SELECT status FROM sched_booking WHERE id='confirmed-stale'").first();
    expect((c as { status: string }).status).toBe("confirmed"); // untouched
    const h = await env.DB.prepare("SELECT status FROM sched_booking WHERE id='held-control'").first();
    expect((h as { status: string }).status).toBe("cancelled");
  });
});
