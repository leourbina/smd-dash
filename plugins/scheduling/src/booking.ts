import type { D1Database } from "@cloudflare/workers-types/experimental";
import type { CreatedVia, AppointmentStatus } from "@smb/core-domain";
import { reserve } from "./reserve";
import { DuplicateIdemError } from "./errors";

/**
 * DEFERRED DECISIONS (recorded intentionally, revisit in later phases):
 *
 * 1. idemKey semantics. `idemKey` is a per-logical-attempt, server-minted
 *    token. The idempotency pre-check in `hold` returns the existing booking
 *    id REGARDLESS of status. A retry that arrives after the logical action was
 *    cancelled is degenerate and returns the terminal (cancelled) booking id —
 *    which is safe now that `confirmBooking` won't resurrect a terminal
 *    booking. A genuinely NEW attempt must mint a NEW idemKey.
 *
 * 2. Idempotency lookup is keyed on `idem_key` ALONE (not `tenant_id`). This is
 *    correct under the platform's current single-tenant-per-deployment model.
 *    Revisit (index + lookup on `(tenant_id, idem_key)`) if/when multi-tenant.
 *
 * 3. Typed error-classification of raw D1_ERRORs for confirm/cancel conflicts
 *    is deferred to the consuming layers (intake-agent / payments phases),
 *    which don't exist yet. With the status guard below, confirm/cancel are
 *    no-ops on terminal bookings rather than error-raising, so there's no raw
 *    error to classify on the normal path.
 */

export interface HoldInput {
  tenantId: string;
  resourceId: string;
  serviceId: string;
  customerRef: string;
  startUtc: string;
  endUtc: string;
  cellStarts: string[];
  createdVia: CreatedVia;
  idemKey: string;
  nowMs: number;
  holdTtlSeconds: number;
}

/**
 * Deterministic id per idemKey. A pre-insert retry (same idemKey) maps to the
 * same header row, so even the PK on `sched_booking.id` would collide on a
 * replay. We do NOT rely on that collision for idempotency (see `hold`); the
 * deterministic id is just a stable, debuggable identifier.
 */
function newId(idem: string): string {
  return `bk_${idem}`;
}

/**
 * Tentatively reserve a slot. Idempotent: a replay with the same `idemKey`
 * returns the original booking id instead of double-booking.
 *
 * Idempotency is resolved in two layers:
 *  1. PRE-CHECK by `idem_key`: if a booking with this idemKey already exists,
 *     return it. This is the common replay path (voice/network retry of an
 *     already-committed "book it"). It is explicit and does NOT depend on which
 *     UNIQUE index happens to fire inside reserve's batch — important because a
 *     same-idem + same-cell replay aborts on the header INSERT, which violates
 *     BOTH `sched_booking.id` (PK) AND `sched_idem`/`idem_key`; reserve only
 *     classifies the latter as DuplicateIdemError, so without this pre-check a
 *     same-cell replay could surface as SlotTakenError.
 *  2. CATCH DuplicateIdemError: the concurrency backstop. Two simultaneous
 *     first-time holds with the same idemKey both pass the pre-check (neither
 *     row exists yet); one wins the insert, the other's reserve batch trips the
 *     `sched_idem` UNIQUE and throws DuplicateIdemError, which we map back to
 *     the winner's id.
 *
 * A genuinely taken slot (different idemKey, same cell) still propagates
 * SlotTakenError — we never swallow that.
 */
export async function hold(
  d1: D1Database,
  i: HoldInput
): Promise<{ id: string }> {
  const existing = await d1
    .prepare("SELECT id FROM sched_booking WHERE idem_key = ?")
    .bind(i.idemKey)
    .first<{ id: string }>();
  if (existing) return { id: existing.id };

  const expiresAtIso = new Date(
    i.nowMs + i.holdTtlSeconds * 1000
  ).toISOString();

  try {
    return await reserve(d1, {
      bookingId: newId(i.idemKey),
      tenantId: i.tenantId,
      resourceId: i.resourceId,
      serviceId: i.serviceId,
      customerRef: i.customerRef,
      startUtc: i.startUtc,
      endUtc: i.endUtc,
      cellStarts: i.cellStarts,
      idemKey: i.idemKey,
      createdVia: i.createdVia,
      status: "held",
      expiresAtIso,
    });
  } catch (e) {
    if (e instanceof DuplicateIdemError) return { id: e.existingId };
    throw e;
  }
}

/**
 * Flip header + cells to the same status in one batch. D1 has NO interactive
 * transactions, so d1.batch([...]) is the only all-or-nothing primitive. A
 * partial flip would corrupt the partial-index invariant (e.g. header
 * cancelled but cells still 'held' keeps the slot blocked).
 *
 * Both UPDATEs are scoped to the ACTIVE statuses ('held','pending_payment',
 * 'confirmed'). This makes the transition a no-op on a terminal booking
 * (cancelled/no_show/completed): confirm cannot resurrect a cancelled booking
 * whose cell was already re-booked by someone else, and cancel of an
 * already-cancelled booking is cleanly idempotent. The partial unique index
 * also enforces no-double-book on UPDATE, but the guard turns the conflict
 * into a silent no-op rather than a rolled-back D1 error.
 */
async function setStatus(
  d1: D1Database,
  bookingId: string,
  status: AppointmentStatus
): Promise<void> {
  await d1.batch([
    d1
      .prepare(
        "UPDATE sched_booking SET status = ? WHERE id = ? AND status IN ('held','pending_payment','confirmed')"
      )
      .bind(status, bookingId),
    d1
      .prepare(
        "UPDATE sched_cell SET status = ? WHERE booking_id = ? AND status IN ('held','pending_payment','confirmed')"
      )
      .bind(status, bookingId),
  ]);
}

export const confirmBooking = (d1: D1Database, id: string): Promise<void> =>
  setStatus(d1, id, "confirmed");

export const cancelBooking = (d1: D1Database, id: string): Promise<void> =>
  setStatus(d1, id, "cancelled");

export interface BookingRow {
  id: string;
  status: string;
  start_utc: string;
  end_utc: string;
  resource_id: string;
  customer_ref: string;
}

export async function getBooking(
  d1: D1Database,
  id: string
): Promise<BookingRow | null> {
  return await d1
    .prepare(
      "SELECT id, status, start_utc, end_utc, resource_id, customer_ref FROM sched_booking WHERE id = ?"
    )
    .bind(id)
    .first<BookingRow>();
}
