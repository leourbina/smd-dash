import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { ensureSchema } from "@smb/db";
import { hold, confirmBooking, cancelBooking, getBooking } from "../src/booking";

beforeAll(async () => {
  await ensureSchema(env.DB);
});

const baseHold = {
  tenantId: "t1",
  resourceId: "rh",
  serviceId: "s1",
  customerRef: "c1",
  startUtc: "2026-04-01T13:00:00.000Z",
  endUtc: "2026-04-01T13:30:00.000Z",
  cellStarts: ["2026-04-01T13:00:00.000Z"],
  createdVia: "voice" as const,
  nowMs: Date.parse("2026-04-01T12:00:00.000Z"),
  holdTtlSeconds: 600,
};

describe("booking lifecycle", () => {
  it("hold -> confirm transitions header + cells to confirmed", async () => {
    const { id } = await hold(env.DB, { ...baseHold, idemKey: "k1" });
    await confirmBooking(env.DB, id);
    const b = await getBooking(env.DB, id);
    expect(b?.status).toBe("confirmed");
    const c = await env.DB.prepare(
      "SELECT status FROM sched_cell WHERE booking_id=?"
    )
      .bind(id)
      .first();
    expect((c as { status: string }).status).toBe("confirmed");
  });

  it("a replayed hold with the same idemKey returns the original id", async () => {
    const a = await hold(env.DB, {
      ...baseHold,
      customerRef: "c2",
      cellStarts: ["2026-04-01T14:00:00.000Z"],
      idemKey: "k2",
    });
    const b = await hold(env.DB, {
      ...baseHold,
      customerRef: "c2",
      cellStarts: ["2026-04-01T14:00:00.000Z"],
      idemKey: "k2",
    });
    expect(b.id).toBe(a.id); // idempotent, not a double-book
  });

  it("cancel frees the cell for a new active booking", async () => {
    const { id } = await hold(env.DB, {
      ...baseHold,
      cellStarts: ["2026-04-01T15:00:00.000Z"],
      idemKey: "k3",
    });
    await cancelBooking(env.DB, id);
    const again = await hold(env.DB, {
      ...baseHold,
      cellStarts: ["2026-04-01T15:00:00.000Z"],
      idemKey: "k4",
    });
    expect(again.id).toBeDefined();
  });

  it("re-confirming a cancelled booking cannot resurrect a re-booked cell", async () => {
    const cell = ["2026-04-01T16:00:00.000Z"];
    const first = await hold(env.DB, {
      ...baseHold,
      cellStarts: cell,
      idemKey: "rc1",
    });
    await cancelBooking(env.DB, first.id);
    // someone else takes the freed cell
    const second = await hold(env.DB, {
      ...baseHold,
      customerRef: "c9",
      cellStarts: cell,
      idemKey: "rc2",
    });
    // try to resurrect the first booking — must NOT create a 2nd active row
    await confirmBooking(env.DB, first.id);
    const active = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM sched_cell WHERE resource_id=? AND cell_start=? AND status IN ('held','pending_payment','confirmed')"
    )
      .bind(baseHold.resourceId, cell[0])
      .first();
    expect((active as { n: number }).n).toBe(1);
    // and the first booking stayed terminal
    const b = await getBooking(env.DB, first.id);
    expect(b?.status).toBe("cancelled");
    // sanity: the second booking is the live one
    expect(second.id).toBeDefined();
  });

  it("a multi-cell hold writes and flips all its cells together", async () => {
    const cells = [
      "2026-04-01T17:00:00.000Z",
      "2026-04-01T17:15:00.000Z",
      "2026-04-01T17:30:00.000Z",
    ];
    const { id } = await hold(env.DB, {
      ...baseHold,
      cellStarts: cells,
      idemKey: "mc1",
    });
    const before = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM sched_cell WHERE booking_id=?"
    )
      .bind(id)
      .first();
    expect((before as { n: number }).n).toBe(3);
    await confirmBooking(env.DB, id);
    const confirmed = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM sched_cell WHERE booking_id=? AND status='confirmed'"
    )
      .bind(id)
      .first();
    expect((confirmed as { n: number }).n).toBe(3);
  });
});
