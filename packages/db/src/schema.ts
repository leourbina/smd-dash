/**
 * Kysely `Database` interface for the `@smb/db` scheduling schema.
 *
 * These types describe the tables created by migration `0001_scheduling`
 * (see `./migrations.ts`). Times are stored as ISO-8601 UTC strings; status
 * columns hold the booking lifecycle states (`held`, `pending_payment`,
 * `confirmed`, `cancelled`, `no_show`, ...).
 */

/** A booking — the unit a customer reserves against a resource/service. */
export interface SchedBookingTable {
	id: string;
	tenant_id: string;
	resource_id: string;
	service_id: string;
	customer_ref: string;
	start_utc: string;
	end_utc: string;
	status: string;
	expires_at: string | null;
	idem_key: string;
	created_via: string;
}

/**
 * A cell — one quantized time slot occupied by a booking. The partial unique
 * index `sched_one_active_per_cell` on `(resource_id, cell_start)` (filtered to
 * ACTIVE statuses) is what makes double-booking impossible at the DB level.
 */
export interface SchedCellTable {
	booking_id: string;
	tenant_id: string;
	resource_id: string;
	cell_start: string;
	status: string;
}

export interface Database {
	sched_booking: SchedBookingTable;
	sched_cell: SchedCellTable;
}
