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
 * Concurrent-migration safety mirrors EmDash's migration runner
 * (`reference/emdash/.../migrations/runner.ts`): Kysely's `acquireMigrationLock`
 * is a no-op for SQLite/D1, so two isolates can both try to
 * `INSERT INTO _smb_migrations` for the same migration name. The loser surfaces
 * a `UNIQUE constraint failed: _smb_migrations` error, which is benign —
 * another isolate is applying the same schema. We wait for it to finish
 * (verifying the applied-migration count), and only treat the run as ready if
 * the wait CONFIRMS the schema is fully migrated; on an unconfirmed timeout we
 * rethrow rather than latch a false "ready".
 */

import {
	type DatabaseIntrospector,
	Kysely,
	type Migration,
	Migrator,
	type MigrationProvider,
	sql,
} from "kysely";
import { D1Dialect } from "kysely-d1";

import { D1Introspector } from "./d1-introspector";
import { SMB_MIGRATIONS } from "./migrations";
import type { Database } from "./schema";

/**
 * D1 dialect that swaps in our D1-safe introspector.
 *
 * The stock `kysely-d1` `D1Dialect` returns Kysely's default
 * `SqliteIntrospector`, whose `getTables()` issues a `pragma_table_info`
 * cross-join that real Cloudflare D1 rejects. `Migrator.migrateToLatest()` calls
 * `getTables()`, so on a fresh production D1 the first migration would throw
 * before any `sched_*` table is created. See `./d1-introspector.ts` for the full
 * rationale (and why this can't be reproduced under miniflare).
 */
class SmbD1Dialect extends D1Dialect {
	override createIntrospector(db: Kysely<any>): DatabaseIntrospector {
		return new D1Introspector(db);
	}
}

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

/**
 * Detects "migration table does not exist yet" — the normal state on a fresh
 * database before the first migration runs. Phrasing varies by driver
 * (`no such table: _smb_migrations` for sqlite/D1, `... does not exist` for
 * Postgres). We only swallow THIS class of error in `appliedCount`; everything
 * else is rethrown so real DB faults aren't masked behind a 10s busy-wait.
 */
const MISSING_TABLE_RE = /no such table|does not exist/i;

/** How long to wait for a concurrent migrator before giving up. */
const RACE_WAIT_MS = 10_000;
/** Poll interval while waiting for a concurrent migrator. */
const RACE_POLL_MS = 100;

export function makeDb(d1: D1Database): Kysely<Database> {
	return new Kysely<Database>({ dialect: new SmbD1Dialect({ database: d1 }) });
}

class SmbProvider implements MigrationProvider {
	async getMigrations(): Promise<Record<string, Migration>> {
		return SMB_MIGRATIONS;
	}
}

/**
 * Extract the deepest error message available, walking `error.cause`. Kysely
 * frequently leaves the top-level message empty and puts the real driver text
 * (e.g. `UNIQUE constraint failed: _smb_migrations.name`) in `cause`. Mirrors
 * EmDash's `deepErrorMessage`.
 */
function deepErrorMessage(error: unknown): string {
	if (error instanceof Error) {
		const own = error.message ?? "";
		if (error.cause) {
			const causeMsg = deepErrorMessage(error.cause);
			return own ? `${own}: ${causeMsg}` : causeMsg;
		}
		return own;
	}
	if (typeof error === "string") return error;
	try {
		return JSON.stringify(error);
	} catch {
		return String(error);
	}
}

/**
 * Read the count of applied migrations. Returns `null` ONLY when the migration
 * table does not exist yet (the normal pre-first-migration state). Any other
 * error is rethrown so the race-recovery wait loop doesn't mask connection
 * failures, permission errors, or other driver problems behind a bogus
 * "we're done" verdict — matching EmDash's `getAppliedMigrationCount`.
 */
async function appliedCount(db: Kysely<Database>): Promise<number | null> {
	try {
		const r = await sql<{ n: number }>`
			SELECT COUNT(*) AS n FROM ${sql.ref(MIGRATION_TABLE)}
		`.execute(db);
		const row = r.rows[0];
		return row ? Number(row.n) : 0;
	} catch (error) {
		if (MISSING_TABLE_RE.test(deepErrorMessage(error))) {
			return null; // table doesn't exist yet
		}
		throw error;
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
		const msg = deepErrorMessage(error);
		if (RACE_RE.test(msg)) {
			// Another isolate is applying the same schema. Wait for it to finish,
			// and only proceed if the wait CONFIRMS the schema is fully migrated.
			const deadline = Date.now() + RACE_WAIT_MS;
			let settled = false;
			while (Date.now() < deadline) {
				const n = await appliedCount(db);
				if (n !== null && n >= MIGRATION_COUNT) {
					settled = true;
					break;
				}
				await new Promise((r) => setTimeout(r, RACE_POLL_MS));
			}
			if (!settled) {
				// A winner may have committed during the final poll gap — re-check
				// once. If still unconfirmed, fail loudly rather than latching a
				// false "ready" for a schema that may not exist.
				const n = await appliedCount(db);
				if (n === null || n < MIGRATION_COUNT) throw error;
			}
		} else {
			throw error;
		}
	}

	// Reached only on a confirmed-success path (clean migrate, or a race wait
	// that verified the schema). Latch the per-isolate ready flag.
	(globalThis as Record<symbol, unknown>)[READY] = true;
}
