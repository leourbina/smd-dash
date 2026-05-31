/**
 * Migration registry for `@smb/db`.
 *
 * We run our OWN Kysely Migrator (with our own `_smb_migrations` /
 * `_smb_migrations_lock` tables) rather than registering with EmDash's static
 * migration map, which we can't extend. Migrations are forward-only.
 *
 * House rules (mirroring EmDash's database conventions):
 *   - Tables via the Kysely schema builder.
 *   - Raw SQL only via the `sql` tagged template; never string-interpolate.
 *   - Identifiers via `sql.ref()` so a rename can't silently break a query.
 */

import { type Kysely, type Migration, sql } from "kysely";

const m0001_scheduling: Migration = {
	async up(db: Kysely<unknown>): Promise<void> {
		await db.schema
			.createTable("sched_booking")
			.ifNotExists()
			.addColumn("id", "text", (c) => c.primaryKey())
			.addColumn("tenant_id", "text", (c) => c.notNull())
			.addColumn("resource_id", "text", (c) => c.notNull())
			.addColumn("service_id", "text", (c) => c.notNull())
			.addColumn("customer_ref", "text", (c) => c.notNull())
			.addColumn("start_utc", "text", (c) => c.notNull())
			.addColumn("end_utc", "text", (c) => c.notNull())
			.addColumn("status", "text", (c) => c.notNull())
			.addColumn("expires_at", "text")
			.addColumn("idem_key", "text", (c) => c.notNull())
			.addColumn("created_via", "text", (c) => c.notNull())
			.execute();

		await db.schema
			.createTable("sched_cell")
			.ifNotExists()
			.addColumn("booking_id", "text", (c) => c.notNull())
			.addColumn("tenant_id", "text", (c) => c.notNull())
			.addColumn("resource_id", "text", (c) => c.notNull())
			.addColumn("cell_start", "text", (c) => c.notNull())
			.addColumn("status", "text", (c) => c.notNull())
			.execute();

		// The heart of the engine: at most one ACTIVE row per (resource, cell).
		// Cancelled / no_show rows fall outside the partial index, so a cell can
		// be re-booked once its prior holder is released. `completed` is excluded
		// because a completed cell is necessarily in the past; the lifecycle must
		// never write `completed` to a future cell. The status list is a fixed,
		// code-controlled literal predicate (no user input) — matching EmDash's
		// partial-index style (e.g. `WHERE user_id IS NOT NULL`).
		await sql`
			CREATE UNIQUE INDEX IF NOT EXISTS ${sql.ref("sched_one_active_per_cell")}
			ON ${sql.ref("sched_cell")} (resource_id, cell_start)
			WHERE status IN ('held', 'pending_payment', 'confirmed')
		`.execute(db);

		await sql`
			CREATE UNIQUE INDEX IF NOT EXISTS ${sql.ref("sched_idem")}
			ON ${sql.ref("sched_booking")} (idem_key)
		`.execute(db);

		await sql`
			CREATE INDEX IF NOT EXISTS ${sql.ref("sched_booking_expiry")}
			ON ${sql.ref("sched_booking")} (status, expires_at)
		`.execute(db);

		await sql`
			CREATE INDEX IF NOT EXISTS ${sql.ref("sched_cell_booking")}
			ON ${sql.ref("sched_cell")} (booking_id)
		`.execute(db);
	},
};

/** All migrations this build knows about, keyed by ordered migration name. */
export const SMB_MIGRATIONS: Record<string, Migration> = {
	"0001_scheduling": m0001_scheduling,
};
