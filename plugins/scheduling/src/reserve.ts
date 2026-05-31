import type { D1Database } from "@cloudflare/workers-types/experimental";
import type { CreatedVia } from "@smb/core-domain";
import { SlotTakenError, DuplicateIdemError } from "./errors";

export interface ReserveInput {
  bookingId: string;
  tenantId: string;
  resourceId: string;
  serviceId: string;
  customerRef: string;
  startUtc: string;
  endUtc: string;
  cellStarts: string[];
  idemKey: string;
  createdVia: CreatedVia;
  status: "held" | "confirmed";
  expiresAtIso: string | null;
}

/**
 * Walk the error chain (error.cause, recursively) and concatenate every
 * message we find. D1/SQLite surfaces the actual constraint text on a nested
 * cause, so a shallow `String(error)` is not enough to classify the failure.
 */
function deepErrorMessage(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  const seen = new Set<unknown>();
  while (cur != null && !seen.has(cur)) {
    seen.add(cur);
    if (cur instanceof Error) {
      if (cur.message) parts.push(cur.message);
      cur = (cur as { cause?: unknown }).cause;
    } else if (typeof cur === "object") {
      const o = cur as { message?: unknown; cause?: unknown };
      if (typeof o.message === "string") parts.push(o.message);
      cur = o.cause;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  return parts.join(" | ");
}

const HEADER_SQL =
  "INSERT INTO sched_booking " +
  "(id, tenant_id, resource_id, service_id, customer_ref, start_utc, end_utc, status, created_via, idem_key, expires_at) " +
  "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

const CELL_SQL =
  "INSERT INTO sched_cell " +
  "(booking_id, tenant_id, resource_id, cell_start, status) " +
  "VALUES (?, ?, ?, ?, ?)";

export async function reserve(
  d1: D1Database,
  i: ReserveInput
): Promise<{ id: string }> {
  const header = d1
    .prepare(HEADER_SQL)
    .bind(
      i.bookingId,
      i.tenantId,
      i.resourceId,
      i.serviceId,
      i.customerRef,
      i.startUtc,
      i.endUtc,
      i.status,
      i.createdVia,
      i.idemKey,
      i.expiresAtIso
    );

  const cells = i.cellStarts.map((cellStart) =>
    d1
      .prepare(CELL_SQL)
      .bind(i.bookingId, i.tenantId, i.resourceId, cellStart, i.status)
  );

  try {
    // D1 has NO interactive transactions. d1.batch([...]) is the only
    // all-or-nothing primitive: every statement runs in a single implicit
    // transaction and any failure rolls the whole batch back. This is what
    // prevents double-books under concurrency.
    await d1.batch([header, ...cells]);
    return { id: i.bookingId };
  } catch (err) {
    const msg = deepErrorMessage(err);
    const isUnique = /UNIQUE constraint failed/i.test(msg);
    if (!isUnique) throw err;

    // Idempotency-key collision: the same idemKey already produced a booking.
    // SQLite reports the offending column (`sched_booking.idem_key`), so
    // `idem_key` is the live match here. `sched_idem` is a forward-compat
    // guard in case a future driver surfaces the index name instead.
    if (/idem_key/i.test(msg) || /sched_idem/i.test(msg)) {
      const existing = await d1
        .prepare("SELECT id FROM sched_booking WHERE idem_key = ?")
        .bind(i.idemKey)
        .first<{ id: string }>();
      throw new DuplicateIdemError(existing?.id ?? i.bookingId);
    }

    // Otherwise the partial unique index on (resource_id, cell_start) fired:
    // the slot is already actively held/pending/confirmed.
    throw new SlotTakenError();
  }
}
