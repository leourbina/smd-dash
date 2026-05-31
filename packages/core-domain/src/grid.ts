/**
 * Number of whole grid cells a service needs, assuming a grid-aligned start
 * (capacity sizing in whole cells).
 */
export function requiredCells(
  durationMinutes: number, bufferBeforeMin: number,
  bufferAfterMin: number, gridMinutes: number,
): number {
  const total = bufferBeforeMin + durationMinutes + bufferAfterMin;
  return Math.ceil(total / gridMinutes);
}

/**
 * UTC cell-start ISO strings the appointment occupies, buffers included.
 *
 * The [windowStart, windowEnd) span is snapped DOWN to the grid, so a
 * non-grid-aligned start can spill across an extra cell — meaning the count
 * here can exceed requiredCells() (which sizes capacity in whole cells from a
 * grid-aligned start). These two functions measure different things and are
 * only guaranteed to agree when apptStartUtc is grid-aligned. The system only
 * ever books grid-aligned starts (availability emits aligned slots), so callers
 * outside that path must align the start themselves before comparing counts.
 */
export function occupiedCellStarts(
  apptStartUtc: string, durationMinutes: number,
  bufferBeforeMin: number, bufferAfterMin: number, gridMinutes: number,
): string[] {
  const step = gridMinutes * 60_000;
  const apptStart = Date.parse(apptStartUtc);
  const windowStart = apptStart - bufferBeforeMin * 60_000;
  const windowEnd = apptStart + (durationMinutes + bufferAfterMin) * 60_000;
  const firstCellStartMs = Math.floor(windowStart / step) * step;
  const out: string[] = [];
  for (let t = firstCellStartMs; t < windowEnd; t += step) {
    out.push(new Date(t).toISOString());
  }
  return out;
}
