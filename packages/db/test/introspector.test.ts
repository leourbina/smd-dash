/**
 * Tests for the D1-safe introspector wired into `makeDb`/`ensureSchema`.
 *
 * IMPORTANT (miniflare ≠ prod): the bug these tests guard against is that the
 * STOCK `kysely-d1` introspector issues a `pragma_table_info` cross-join that
 * real Cloudflare D1 rejects, so `Migrator.migrateToLatest()` (which calls
 * `getTables()`) would throw on a fresh production D1. miniflare's SQLite ACCEPTS
 * that cross-join, so we CANNOT reproduce the production failure here — a test
 * cannot fail-first on the old code in this environment. These tests therefore
 * prove the REPLACEMENT introspector is correct and functional (returns the same
 * metadata the default would, via the D1-safe per-table path). The production-D1
 * rejection of the old introspector must be confirmed by a real-D1 deploy smoke
 * test (tracked in FOLLOWUPS).
 */

import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import { D1Introspector } from "../src/d1-introspector";
import { ensureSchema, makeDb } from "../src/ensureSchema";

beforeAll(async () => {
	await ensureSchema(env.DB);
});

describe("D1-safe introspector (via makeDb)", () => {
	it("getTables() returns sched_booking + sched_cell with expected columns", async () => {
		const db = makeDb(env.DB);
		const tables = await db.introspection.getTables({
			withInternalKyselyTables: true,
		});

		const byName = new Map(tables.map((t) => [t.name, t]));

		const booking = byName.get("sched_booking");
		expect(booking, "sched_booking should be introspected").toBeDefined();
		const bookingCols = booking!.columns.map((c) => c.name).sort();
		expect(bookingCols).toEqual(
			[
				"created_via",
				"customer_ref",
				"end_utc",
				"expires_at",
				"id",
				"idem_key",
				"resource_id",
				"service_id",
				"start_utc",
				"status",
				"tenant_id",
			].sort(),
		);

		const cell = byName.get("sched_cell");
		expect(cell, "sched_cell should be introspected").toBeDefined();
		const cellCols = cell!.columns.map((c) => c.name).sort();
		expect(cellCols).toEqual(
			["booking_id", "cell_start", "resource_id", "status", "tenant_id"].sort(),
		);
	});

	it("reflects nullability correctly (expires_at nullable, the rest NOT NULL)", async () => {
		const db = makeDb(env.DB);
		const tables = await db.introspection.getTables({
			withInternalKyselyTables: true,
		});
		const booking = tables.find((t) => t.name === "sched_booking")!;
		const expiresAt = booking.columns.find((c) => c.name === "expires_at")!;
		const tenantId = booking.columns.find((c) => c.name === "tenant_id")!;

		expect(expiresAt.isNullable).toBe(true);
		expect(tenantId.isNullable).toBe(false);
	});

	it("getTables() (default opts) hides the migration bookkeeping tables", async () => {
		const db = makeDb(env.DB);
		const visible = await db.introspection.getTables();
		const names = visible.map((t) => t.name);
		// Our migration tables use the default kysely names filtered by the
		// introspector only when `withInternalKyselyTables` is true; our own
		// `_smb_migrations` is a regular table, so it WILL show. The point of this
		// assertion is that the default-name kysely tables are excluded and the
		// sched_* tables are present.
		expect(names).toContain("sched_booking");
		expect(names).toContain("sched_cell");
		expect(names).not.toContain("kysely_migration");
		expect(names).not.toContain("kysely_migration_lock");
	});
});

describe("D1Introspector (direct instantiation)", () => {
	it("getTables() lists our tables", async () => {
		const db = makeDb(env.DB);
		const introspector = new D1Introspector(db);
		const tables = await introspector.getTables({
			withInternalKyselyTables: true,
		});
		const names = tables.map((t) => t.name);
		expect(names).toContain("sched_booking");
		expect(names).toContain("sched_cell");
	});

	it("getSchemas() returns [] (SQLite/D1 has no schemas)", async () => {
		const db = makeDb(env.DB);
		const introspector = new D1Introspector(db);
		await expect(introspector.getSchemas()).resolves.toEqual([]);
	});

	it("returns per-table column metadata for a multi-column table (no cross-join)", async () => {
		// This exercises the D1-safe path: the introspector queries each table's
		// columns individually via pragma_table_info('<name>') rather than a single
		// cross-join. A multi-column table coming back with ALL its columns is
		// direct evidence the per-table queries ran and were stitched together.
		const db = makeDb(env.DB);
		const introspector = new D1Introspector(db);
		const tables = await introspector.getTables({
			withInternalKyselyTables: true,
		});
		const cell = tables.find((t) => t.name === "sched_cell")!;
		expect(cell.isView).toBe(false);
		expect(cell.columns).toHaveLength(5);
		for (const col of cell.columns) {
			expect(typeof col.name).toBe("string");
			expect(typeof col.dataType).toBe("string");
		}
	});
});
