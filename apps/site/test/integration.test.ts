/**
 * End-to-end integration test — the capstone proof that the whole stack
 * composes on real (miniflare) D1:
 *
 *   core-domain availability  ->  scheduling hold/confirm  ->  sweep expiry
 *
 * It calls the libraries directly against `env.DB` rather than booting EmDash:
 * the plugin's routes are thin adapters that are already typechecked, and the
 * booking/sweep logic is already unit-tested. What THIS test proves is that the
 * pieces COMPOSE — the same availability slot the planner emits is bookable,
 * the same cell rejects a concurrent hold, and the cron body (runSweep) expires
 * a stale hold with zero request traffic.
 *
 * DST note: US daylight saving begins Sun 2026-03-08, so 2026-03-09 is already
 * EDT (UTC-4). 09:00 EDT therefore resolves to 13:00:00Z — the value that ties
 * the availability layer to the booking layer below.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { ensureSchema } from "@smb/db";
import { freeSlotStarts, occupiedCellStarts, requiredCells } from "@smb/core-domain";
import { hold, confirmBooking, getBooking, SlotTakenError } from "@smb/scheduling";
import { runSweep } from "@smb/sweep";

beforeAll(async () => {
	await ensureSchema(env.DB);
});

const TZ = "America/New_York";

describe("scheduling integration (end-to-end on real D1)", () => {
	it("books a DST-correct slot end-to-end and confirms it", async () => {
		const cells1 = requiredCells(30, 0, 0, 30);
		const slots = freeSlotStarts({
			timezone: TZ,
			localDate: "2026-03-09",
			windowStart: "09:00",
			windowEnd: "10:00",
			gridMinutes: 30,
			serviceCells: cells1,
			occupied: new Set<string>(),
		});
		const slot = slots[0]!;
		expect(slot).toBe("2026-03-09T13:00:00.000Z"); // 09:00 EDT

		const cellStarts = occupiedCellStarts(slot, 30, 0, 0, 30);
		const { id } = await hold(env.DB, {
			tenantId: "t1",
			resourceId: "ri",
			serviceId: "s1",
			customerRef: "c1",
			startUtc: slot,
			endUtc: "2026-03-09T13:30:00.000Z",
			cellStarts,
			createdVia: "web",
			idemKey: "int-1",
			nowMs: Date.parse("2026-03-09T12:00:00.000Z"),
			holdTtlSeconds: 600,
		});
		await confirmBooking(env.DB, id);
		expect((await getBooking(env.DB, id))?.status).toBe("confirmed");
	});

	it("rejects a concurrent hold on a just-booked cell", async () => {
		// @cloudflare/vitest-pool-workers gives each `it` ISOLATED per-test
		// storage (README: "Implements isolated per-test storage"), so this case
		// must seed its own occupant rather than rely on the prior test's booking.
		// The first hold takes the cell; the second is a GENUINE slot conflict —
		// SAME (resource, cell) but a DIFFERENT idemKey, so it's a real
		// SlotTakenError, not an idempotent replay (which would resolve to the
		// existing id). This is the same conflict the partial unique index
		// `sched_one_active_per_cell` enforces (proven in packages/db).
		const cell = "2026-03-09T13:00:00.000Z";
		await hold(env.DB, {
			tenantId: "t1",
			resourceId: "ri",
			serviceId: "s1",
			customerRef: "c1",
			startUtc: cell,
			endUtc: "2026-03-09T13:30:00.000Z",
			cellStarts: [cell],
			createdVia: "web",
			idemKey: "int-2a",
			nowMs: Date.parse("2026-03-09T12:00:00.000Z"),
			holdTtlSeconds: 600,
		});
		await expect(
			hold(env.DB, {
				tenantId: "t1",
				resourceId: "ri",
				serviceId: "s1",
				customerRef: "c2",
				startUtc: cell,
				endUtc: "2026-03-09T13:30:00.000Z",
				cellStarts: [cell],
				createdVia: "voice",
				idemKey: "int-2b",
				nowMs: Date.parse("2026-03-09T12:00:00.000Z"),
				holdTtlSeconds: 600,
			}),
		).rejects.toBeInstanceOf(SlotTakenError);
	});

	it("the cron sweep expires a stale hold with no request traffic", async () => {
		const future = "2026-06-01T10:00:00.000Z";
		await hold(env.DB, {
			tenantId: "t1",
			resourceId: "rj",
			serviceId: "s1",
			customerRef: "c3",
			startUtc: future,
			endUtc: "2026-06-01T10:30:00.000Z",
			cellStarts: [future],
			createdVia: "web",
			idemKey: "int-3",
			nowMs: Date.parse("2026-06-01T09:00:00.000Z"),
			holdTtlSeconds: 600,
		});
		// 20 min later the hold (TTL 10 min) is stale.
		const { expired } = await runSweep(env.DB, Date.parse("2026-06-01T09:20:00.000Z"));
		expect(expired).toBeGreaterThanOrEqual(1);
	});
});
