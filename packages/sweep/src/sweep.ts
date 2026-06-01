import type { D1Database } from "@cloudflare/workers-types/experimental";

export interface SweepResult { expired: number }

/**
 * Expire holds whose expires_at is in the past, freeing their cells. Returns
 * the number of bookings expired. Idempotent and safe to call on any cadence
 * (driven by a Workers Cron Trigger so it runs even at zero request traffic).
 *
 * Only status='held' rows are swept — a 'confirmed' (paid/locked-in) booking
 * is never auto-cancelled even if its expires_at is stale. ISO-8601 UTC strings
 * in the fixed `.000Z` format sort lexicographically === chronologically, so the
 * string comparison `expires_at < nowIso` is a correct time comparison.
 *
 * Targets only status='held'. When the payments phase adds a held->pending_payment
 * transition, decide whether stale pending_payment rows must also expire (and
 * whether they carry expires_at) — this sweep does NOT cover them.
 */
export async function runSweep(
  d1: D1Database, nowMs: number = Date.now(),
): Promise<SweepResult> {
  const nowIso = new Date(nowMs).toISOString();
  const due = await d1.prepare(
    "SELECT id FROM sched_booking WHERE status='held' AND expires_at IS NOT NULL AND expires_at < ?"
  ).bind(nowIso).all();

  const ids = ((due.results ?? []) as { id: string }[]).map((r) => r.id);
  if (ids.length === 0) return { expired: 0 };

  // SMB sweeps expire a handful at a time, so we don't chunk for SQLite's
  // bound-parameter limit (~100). Revisit if a tenant ever holds at scale.
  //
  // SELECT and UPDATE are separate D1 round-trips, so a booking selected while
  // 'held' may be confirmed (paid) in the gap before this UPDATE lands. The
  // `AND status='held'` guard makes the cancel TOCTOU-safe and idempotent: any
  // row that left 'held' between SELECT and UPDATE is skipped, never cancelled.
  const placeholders = ids.map(() => "?").join(",");
  const [, bookingUpdate] = await d1.batch([
    d1.prepare(`UPDATE sched_cell SET status='cancelled' WHERE booking_id IN (${placeholders}) AND status='held'`).bind(...ids),
    d1.prepare(`UPDATE sched_booking SET status='cancelled' WHERE id IN (${placeholders}) AND status='held'`).bind(...ids),
  ]);
  // Honest count: bookings ACTUALLY cancelled (header UPDATE's modified rows),
  // not rows selected — these differ when a hold was confirmed in the gap.
  return { expired: bookingUpdate?.meta.changes ?? 0 };
}
