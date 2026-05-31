import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { ensureSchema } from "@smb/db";
import { reserve, SlotTakenError, DuplicateIdemError } from "../src/index";

let counter = 0;
function uid(prefix: string): string {
  return `${prefix}-${Date.now()}-${counter++}`;
}

describe("reserve (atomic batch, no double-book)", () => {
  beforeAll(async () => {
    await ensureSchema(env.DB);
  });

  it("only ONE of 5 concurrent reserves for the same cell wins", async () => {
    const resourceId = uid("res");
    const cellA = "2026-06-01T09:00:00.000Z";
    const cellB = "2026-06-01T09:30:00.000Z";

    const attempts = Array.from({ length: 5 }, () =>
      reserve(env.DB, {
        bookingId: uid("bk"),
        tenantId: "t1",
        resourceId,
        serviceId: "svc1",
        customerRef: "cust1",
        startUtc: cellA,
        endUtc: cellB,
        cellStarts: [cellA, cellB],
        idemKey: uid("idem"),
        createdVia: "web",
        status: "held",
        expiresAtIso: null,
      })
    );

    const results = await Promise.allSettled(attempts);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(4);
    for (const r of rejected) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(
        SlotTakenError
      );
    }
  });

  it("writes one header + all cell rows on success", async () => {
    const resourceId = uid("res");
    const cellA = "2026-06-02T09:00:00.000Z";
    const cellB = "2026-06-02T09:30:00.000Z";

    const { id } = await reserve(env.DB, {
      bookingId: uid("bk"),
      tenantId: "t1",
      resourceId,
      serviceId: "svc1",
      customerRef: "cust1",
      startUtc: cellA,
      endUtc: cellB,
      cellStarts: [cellA, cellB],
      idemKey: uid("idem"),
      createdVia: "web",
      status: "held",
      expiresAtIso: null,
    });

    const cells = await env.DB.prepare(
      "SELECT * FROM sched_cell WHERE booking_id = ?"
    )
      .bind(id)
      .all();
    expect(cells.results).toHaveLength(2);

    const headers = await env.DB.prepare(
      "SELECT * FROM sched_booking WHERE id = ?"
    )
      .bind(id)
      .all();
    expect(headers.results).toHaveLength(1);
  });

  it("rolls back the header if any cell collides", async () => {
    const resourceId = uid("res");
    const cellA = "2026-06-03T09:00:00.000Z";
    const cellB = "2026-06-03T09:30:00.000Z";

    // Pre-occupy cellA with a first booking.
    await reserve(env.DB, {
      bookingId: uid("bk"),
      tenantId: "t1",
      resourceId,
      serviceId: "svc1",
      customerRef: "cust1",
      startUtc: cellA,
      endUtc: cellA,
      cellStarts: [cellA],
      idemKey: uid("idem"),
      createdVia: "web",
      status: "held",
      expiresAtIso: null,
    });

    // Now book cellA + cellB; cellA collides, so the whole batch must roll
    // back, including the header row.
    const bookingId = uid("bk");
    await expect(
      reserve(env.DB, {
        bookingId,
        tenantId: "t1",
        resourceId,
        serviceId: "svc1",
        customerRef: "cust1",
        startUtc: cellA,
        endUtc: cellB,
        cellStarts: [cellA, cellB],
        idemKey: uid("idem"),
        createdVia: "web",
        status: "held",
        expiresAtIso: null,
      })
    ).rejects.toBeInstanceOf(SlotTakenError);

    const headers = await env.DB.prepare(
      "SELECT * FROM sched_booking WHERE id = ?"
    )
      .bind(bookingId)
      .all();
    expect(headers.results).toHaveLength(0);
  });

  it("a replayed idemKey rejects with DuplicateIdemError carrying the original id", async () => {
    const resourceId = uid("res");
    const cellA = "2026-06-04T09:00:00.000Z";
    const idemKey = uid("idem");
    const firstId = uid("bk");
    await reserve(env.DB, {
      bookingId: firstId,
      tenantId: "t1",
      resourceId,
      serviceId: "svc1",
      customerRef: "cust1",
      startUtc: cellA,
      endUtc: cellA,
      cellStarts: [cellA],
      idemKey,
      createdVia: "web",
      status: "held",
      expiresAtIso: null,
    });

    // Replay SAME idemKey but DIFFERENT cell, so the idem index (not the cell
    // index) is what fires — proves the idem branch + that the header insert
    // (first batch statement) aborts first.
    const cellB = "2026-06-04T10:00:00.000Z";
    let caught: unknown;
    try {
      await reserve(env.DB, {
        bookingId: uid("bk"),
        tenantId: "t1",
        resourceId,
        serviceId: "svc1",
        customerRef: "cust1",
        startUtc: cellB,
        endUtc: cellB,
        cellStarts: [cellB],
        idemKey,
        createdVia: "web",
        status: "held",
        expiresAtIso: null,
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DuplicateIdemError);
    expect((caught as DuplicateIdemError).existingId).toBe(firstId);
  });
});
