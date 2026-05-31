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
});
