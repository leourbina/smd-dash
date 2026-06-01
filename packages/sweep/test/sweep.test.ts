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
