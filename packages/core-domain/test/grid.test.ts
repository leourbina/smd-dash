import { describe, it, expect } from "vitest";
import { occupiedCellStarts, requiredCells } from "../src/grid";

describe("requiredCells", () => {
  it("ceils total span over grid size", () => {
    expect(requiredCells(30, 0, 0, 15)).toBe(2);
    expect(requiredCells(30, 10, 5, 15)).toBe(3); // 45min -> 3 cells
  });
});

describe("occupiedCellStarts", () => {
  it("returns aligned, contiguous UTC cell starts incl. buffers", () => {
    const cells = occupiedCellStarts("2026-03-08T13:00:00.000Z", 30, 0, 0, 15);
    expect(cells).toEqual([
      "2026-03-08T13:00:00.000Z",
      "2026-03-08T13:15:00.000Z",
    ]);
  });

  it("aligns a buffer-shifted window down to the grid", () => {
    // start 13:10, 30min duration, 10min before-buffer, grid 15
    // window = [13:00, 13:40) -> cells 13:00,13:15,13:30
    const cells = occupiedCellStarts("2026-03-08T13:10:00.000Z", 30, 10, 0, 15);
    expect(cells).toEqual([
      "2026-03-08T13:00:00.000Z",
      "2026-03-08T13:15:00.000Z",
      "2026-03-08T13:30:00.000Z",
    ]);
  });
});
