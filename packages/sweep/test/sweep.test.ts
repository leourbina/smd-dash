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

  it("does NOT sweep a confirmed booking even with a stale expires_at", async () => {
    // a paid/confirmed booking must never be auto-cancelled by the sweep
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO sched_booking (id,tenant_id,resource_id,service_id,customer_ref,start_utc,end_utc,status,expires_at,idem_key,created_via) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
      ).bind("confirmed-stale","t1","rs","s1","c1","2026-05-01T11:00:00.000Z","2026-05-01T11:30:00.000Z","confirmed","2026-05-01T09:00:00.000Z","idem-confirmed-stale","web"),
      env.DB.prepare(
        "INSERT INTO sched_cell (booking_id,tenant_id,resource_id,cell_start,status) VALUES (?,?,?,?,?)"
      ).bind("confirmed-stale","t1","rs","cell-confirmed-stale","confirmed"),
    ]);
    const { expired } = await runSweep(env.DB, Date.parse("2026-05-01T09:30:00.000Z"));
    // 'expired' from the first test is already cancelled, so this sweep finds nothing new to expire
    expect(expired).toBe(0);
    const c = await env.DB.prepare("SELECT status FROM sched_booking WHERE id='confirmed-stale'").first();
    expect((c as { status: string }).status).toBe("confirmed"); // untouched
  });
});
