import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import { ensureSchema } from "../src/ensureSchema";

beforeAll(async () => {
	await ensureSchema(env.DB);
});

describe("0001 schema + partial unique index", () => {
	it("is idempotent — calling ensureSchema twice is safe", async () => {
		// beforeAll already ran it once; a second call must be a no-op, not throw.
		await ensureSchema(env.DB);
		await expect(ensureSchema(env.DB)).resolves.toBeUndefined();
	});

	it("creates the booking + cell tables", async () => {
		const r = await env.DB.prepare(
			"SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sched_booking','sched_cell')",
		).all();
		expect(r.results).toHaveLength(2);
	});

	it("rejects a second ACTIVE row for the same (resource, cell)", async () => {
		const ins = (bookingId: string, status: string) =>
			env.DB.prepare(
				"INSERT INTO sched_cell (booking_id,tenant_id,resource_id,cell_start,status) VALUES (?,?,?,?,?)",
			).bind(bookingId, "t1", "r1", "2026-03-09T13:00:00.000Z", status);

		await ins("b1", "held").run();
		await expect(ins("b2", "confirmed").run()).rejects.toThrow(
			/UNIQUE constraint failed/,
		);
	});

	it("allows re-booking a cell once the prior row is cancelled (partial index)", async () => {
		await env.DB.prepare(
			"INSERT INTO sched_cell (booking_id,tenant_id,resource_id,cell_start,status) VALUES (?,?,?,?,?)",
		)
			.bind("b3", "t1", "r2", "2026-03-09T15:00:00.000Z", "cancelled")
			.run();
		await env.DB.prepare(
			"INSERT INTO sched_cell (booking_id,tenant_id,resource_id,cell_start,status) VALUES (?,?,?,?,?)",
		)
			.bind("b4", "t1", "r2", "2026-03-09T15:00:00.000Z", "held")
			.run();
		const r = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM sched_cell WHERE resource_id='r2' AND cell_start='2026-03-09T15:00:00.000Z'",
		).first();
		expect((r as { n: number }).n).toBe(2);
	});
});
