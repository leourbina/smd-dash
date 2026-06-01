/**
 * D1-compatible SQLite introspector for `@smb/db`.
 *
 * Ported from `@emdash-cms/cloudflare` (`packages/cloudflare/src/db/d1-introspector.ts`).
 * `@smb/db` is deliberately independent of `@emdash-cms/cloudflare`, so this is a
 * self-contained copy rather than a dependency.
 *
 * WHY this exists: Kysely's default `SqliteIntrospector` (which `kysely-d1`'s
 * stock `D1Dialect` returns from `createIntrospector`) implements `getTables()`
 * with a correlated cross-join: `FROM table_list tl, pragma_table_info(tl.name)`.
 * Real Cloudflare D1 REJECTS that cross-join. `Migrator.migrateToLatest()` calls
 * `getTables()` to check whether the migration table exists, so on a fresh
 * production D1 the very first `ensureSchema` would throw before any `sched_*`
 * table is created. This introspector reads `sqlite_master` only and then queries
 * each table's columns individually via `pragma_table_info('<name>')` — the
 * D1-safe path. (miniflare's SQLite happens to accept the cross-join, so the
 * production-only failure of the old code cannot be reproduced under miniflare;
 * the tests here prove this replacement is correct/functional, and a real-D1
 * deploy smoke test must confirm the production regression is gone.)
 */

import type {
	DatabaseMetadata,
	DatabaseMetadataOptions,
	DatabaseIntrospector,
	SchemaMetadata,
	TableMetadata,
} from "kysely";
import { Kysely, sql } from "kysely";

// Kysely's default migration table names.
const DEFAULT_MIGRATION_TABLE = "kysely_migration";
const DEFAULT_MIGRATION_LOCK_TABLE = "kysely_migration_lock";

// Regex patterns for parsing CREATE TABLE statements.
const SPLIT_PARENS_PATTERN = /[(),]/;
const WHITESPACE_PATTERN = /\s+/;
const QUOTES_PATTERN = /["`]/g;

export class D1Introspector implements DatabaseIntrospector {
	readonly #db: Kysely<any>;

	constructor(db: Kysely<any>) {
		this.#db = db;
	}

	async getSchemas(): Promise<SchemaMetadata[]> {
		// SQLite (and therefore D1) has no concept of schemas.
		return [];
	}

	// Deprecated in Kysely but still part of the DatabaseIntrospector interface;
	// the stock SqliteIntrospector implements it as a thin wrapper over getTables.
	async getMetadata(
		options?: DatabaseMetadataOptions,
	): Promise<DatabaseMetadata> {
		return { tables: await this.getTables(options) };
	}

	async getTables(
		options: DatabaseMetadataOptions = { withInternalKyselyTables: false },
	): Promise<TableMetadata[]> {
		// Get table names from sqlite_master.
		let query = (this.#db as Kysely<any>)
			.selectFrom("sqlite_master")
			.where("type", "in", ["table", "view"])
			.where("name", "not like", "sqlite_%")
			.where("name", "not like", "_cf_%") // Skip Cloudflare internal tables.
			.select(["name", "sql", "type"])
			.orderBy("name");

		if (!options.withInternalKyselyTables) {
			query = query
				.where("name", "!=", DEFAULT_MIGRATION_TABLE)
				.where("name", "!=", DEFAULT_MIGRATION_LOCK_TABLE);
		}

		const tables = await query.execute();

		// Query each table's columns individually (avoiding the problematic
		// cross-join that real D1 rejects).
		const result: TableMetadata[] = [];

		for (const table of tables) {
			const tableName = table.name as string;
			const tableType = table.type as string;
			const tableSql = table.sql as string | null;

			// Get columns for this specific table. Use sql.raw() to insert the table
			// name directly into the query string: D1 doesn't allow parameterized
			// table names in pragma_table_info(). The name comes from sqlite_master,
			// so it's a real existing identifier (not user input).
			const columns = await sql<{
				cid: number;
				name: string;
				type: string;
				notnull: number;
				dflt_value: string | null;
				pk: number;
			}>`SELECT * FROM pragma_table_info('${sql.raw(tableName)}')`.execute(this.#db);

			// Try to find the autoincrement column from the CREATE TABLE statement.
			let autoIncrementCol = tableSql
				?.split(SPLIT_PARENS_PATTERN)
				?.find((it) => it.toLowerCase().includes("autoincrement"))
				?.trimStart()
				?.split(WHITESPACE_PATTERN)?.[0]
				?.replace(QUOTES_PATTERN, "");

			// Otherwise, check for INTEGER PRIMARY KEY (implicit autoincrement).
			if (!autoIncrementCol) {
				const pkCols = columns.rows.filter((r) => r.pk > 0);
				if (pkCols.length === 1 && pkCols[0]!.type.toLowerCase() === "integer") {
					autoIncrementCol = pkCols[0]!.name;
				}
			}

			result.push({
				name: tableName,
				isView: tableType === "view",
				columns: columns.rows.map((col) => ({
					name: col.name,
					dataType: col.type,
					isNullable: !col.notnull,
					isAutoIncrementing: col.name === autoIncrementCol,
					hasDefaultValue: col.dflt_value != null,
					comment: undefined,
				})),
			});
		}

		return result;
	}
}
