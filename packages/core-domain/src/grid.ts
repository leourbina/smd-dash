export function requiredCells(
  durationMinutes: number, bufferBeforeMin: number,
  bufferAfterMin: number, gridMinutes: number,
): number {
  const total = bufferBeforeMin + durationMinutes + bufferAfterMin;
  return Math.ceil(total / gridMinutes);
}

/** UTC cell-start ISO strings the appointment occupies, buffers included. */
export function occupiedCellStarts(
  apptStartUtc: string, durationMinutes: number,
  bufferBeforeMin: number, bufferAfterMin: number, gridMinutes: number,
): string[] {
  const step = gridMinutes * 60_000;
  const apptStart = Date.parse(apptStartUtc);
  const windowStart = apptStart - bufferBeforeMin * 60_000;
  const windowEnd = apptStart + (durationMinutes + bufferAfterMin) * 60_000;
  const firstCell = Math.floor(windowStart / step) * step;
  const out: string[] = [];
  for (let t = firstCell; t < windowEnd; t += step) {
    out.push(new Date(t).toISOString());
  }
  return out;
}
