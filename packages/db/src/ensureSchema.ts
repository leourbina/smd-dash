/**
 * `makeDb` + `ensureSchema` — the lazy first-touch migration guard for
 * `@smb/db`.
 *
 * `ensureSchema` is safe to call at the top of every entry point (plugin
 * routes, the cron sweep, tests). It runs our Kysely Migrator at most once per
 * isolate (a per-isolate singleton keyed by a `globalThis` Symbol, which
 * survives Vite module duplication), applying migration `0001` to bring the
 * schema up to date.
 *
 * Concurrent-migration safety mirrors EmDash's migration runner: Kysely's
 * `acquireMigrationLock` is a no-op for SQLite/D1, so two isolates can both try
 * to `INSERT INTO _smb_migrations` for the same migration name. The loser
 * surfaces a `UNIQUE constraint failed: _smb_migrations` error, which is
 * benign — another isolate is applying the same schema. We wait for it to
 * finish (verifying the applied-migration count) rather than rethrowing.
 */

import { Kysely, Migrator, type MigrationProvider, sql } from "kysely";
import { D1Dialect } from "kysely-d1";

import { SMB_MIGRATIONS } from "./migrations";
import type { Database } from "./schema";

/** Per-isolate "schema is ready" flag. `Symbol.for` is shared across module
 * duplication (Vite/workerd can load this module more than once). */
const READY = Symbol.for("smb:schema-ready");

/** How many migrations this build knows about (the wait target). */
const MIGRATION_COUNT = Object.keys(SMB_MIGRATIONS).length;

/** Our migration bookkeeping tables (separate from EmDash's). */
const MIGRATION_TABLE = "_smb_migrations";
const MIGRATION_LOCK_TABLE = "_smb_migrations_lock";

/**
 * Detects the concurrent-migration race. We match on the table name (not the
 * full message) because drivers phrase it differently
 * (`UNIQUE constraint failed: _smb_migrations.name` for better-sqlite3,
 * `D1_ERROR: UNIQUE constraint failed: _smb_migrations.name: SQLITE_CONSTRAINT`
 * for D1, etc.).
 */
const RACE_RE = /UNIQUE constraint failed: _smb_migrations/i;

/** How long to wait for a concurrent migrator before giving up. */
const RACE_WAIT_MS = 10_000;
/** Poll interval while waiting for a concurrent migrator. */
const RACE_POLL_MS = 100;

export function makeDb(d1: D1Database): Kysely<Database> {
	return new Kysely<Database>({ dialect: new D1Dialect({ database: d1 }) });
}

class SmbProvider implements MigrationProvider {
	async getMigrations(): Promise<Record<string, import("kysely").Migration>> {
		return SMB_MIGRATIONS;
	}
}

/**
 * Read the count of applied migrations. Returns `null` when the migration
 * table does not exist yet (the normal state before the first migration runs).
 * Any other error is swallowed as `null` here because this is only used by the
 * race-recovery wait loop, where the worst case is a benign extra poll.
 */
async function appliedCount(db: Kysely<Database>): Promise<number | null> {
	try {
		const r = await sql<{ n: number }>`
			SELECT COUNT(*) AS n FROM ${sql.ref(MIGRATION_TABLE)}
		`.execute(db);
		const row = r.rows[0];
		return row ? Number(row.n) : 0;
	} catch {
		return null; // table doesn't exist yet
	}
}

/** Idempotent, at-most-once-per-isolate. Safe to call on every entry point. */
export async function ensureSchema(d1: D1Database): Promise<void> {
	if ((globalThis as Record<symbol, unknown>)[READY]) return;

	const db = makeDb(d1);
	const migrator = new Migrator({
		db,
		provider: new SmbProvider(),
		migrationTableName: MIGRATION_TABLE,
		migrationLockTableName: MIGRATION_LOCK_TABLE,
	});

	const { error } = await migrator.migrateToLatest();
	if (error) {
		const msg = String((error as { message?: string })?.message ?? error);
		if (RACE_RE.test(msg)) {
			// Another isolate is applying the same schema. Wait for it to finish.
			const deadline = Date.now() + RACE_WAIT_MS;
			while (Date.now() < deadline) {
				const n = await appliedCount(db);
				if (n !== null && n >= MIGRATION_COUNT) break;
				await new Promise((r) => setTimeout(r, RACE_POLL_MS));
			}
		} else {
			throw error;
		}
	}

	(globalThis as Record<symbol, unknown>)[READY] = true;
}
