import { DateTime } from "luxon";

export interface AvailabilityQuery {
  timezone: string; // IANA
  localDate: string; // "YYYY-MM-DD" in resource-local time
  windowStart: string; // "HH:mm" local
  windowEnd: string; // "HH:mm" local
  gridMinutes: number;
  serviceCells: number; // from requiredCells()
  occupied: Set<string>; // UTC cell-start ISO strings already taken
}

function toUtcIso(dt: DateTime): string {
  return new Date(dt.toMillis()).toISOString();
}

/** Candidate UTC slot starts where all serviceCells fit in the window and are free. */
export function freeSlotStarts(q: AvailabilityQuery): string[] {
  const zoneOpts = { zone: q.timezone };
  const dayStart = DateTime.fromISO(`${q.localDate}T${q.windowStart}`, zoneOpts);
  const dayEnd = DateTime.fromISO(`${q.localDate}T${q.windowEnd}`, zoneOpts);
  if (!dayStart.isValid || !dayEnd.isValid) {
    throw new Error(`Invalid date/zone: ${q.localDate} ${q.timezone}`);
  }
  const spanMin = q.serviceCells * q.gridMinutes;
  const out: string[] = [];
  for (
    let t = dayStart;
    t.plus({ minutes: spanMin }) <= dayEnd;
    t = t.plus({ minutes: q.gridMinutes })
  ) {
    const cells: string[] = [];
    for (let i = 0; i < q.serviceCells; i++) {
      cells.push(toUtcIso(t.plus({ minutes: i * q.gridMinutes })));
    }
    if (cells.every((c) => !q.occupied.has(c))) out.push(cells[0]!);
  }
  return out;
}
