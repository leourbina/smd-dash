import { describe, it, expect } from "vitest";
import { freeSlotStarts } from "../src/availability";

const base = {
  timezone: "America/New_York",
  windowStart: "09:00", windowEnd: "11:00",
  gridMinutes: 30, serviceCells: 1,
  occupied: new Set<string>(),
};

describe("freeSlotStarts", () => {
  it("maps local working hours to correct UTC before DST (EST, -5)", () => {
    const slots = freeSlotStarts({ ...base, localDate: "2026-03-07" });
    expect(slots[0]).toBe("2026-03-07T14:00:00.000Z"); // 09:00 EST
  });

  it("maps local working hours to correct UTC after DST (EDT, -4)", () => {
    const slots = freeSlotStarts({ ...base, localDate: "2026-03-09" });
    expect(slots[0]).toBe("2026-03-09T13:00:00.000Z"); // 09:00 EDT
  });

  it("excludes a slot whose cell is occupied", () => {
    const occupied = new Set(["2026-03-09T13:00:00.000Z"]);
    const slots = freeSlotStarts({ ...base, localDate: "2026-03-09", occupied });
    expect(slots).not.toContain("2026-03-09T13:00:00.000Z");
    expect(slots).toContain("2026-03-09T13:30:00.000Z");
  });

  it("requires ALL cells of a multi-cell service to be free", () => {
    const occupied = new Set(["2026-03-09T13:30:00.000Z"]);
    const slots = freeSlotStarts({
      ...base, localDate: "2026-03-09", serviceCells: 2, occupied,
    });
    // 13:00 needs cells 13:00+13:30; 13:30 is taken -> 13:00 excluded
    expect(slots).not.toContain("2026-03-09T13:00:00.000Z");
    // 14:00 needs cells 14:00+14:30, both free -> still offered
    expect(slots).toContain("2026-03-09T14:00:00.000Z");
  });
});
