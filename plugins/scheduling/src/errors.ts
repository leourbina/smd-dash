export class SlotTakenError extends Error {
  constructor() {
    super("SLOT_TAKEN");
    this.name = "SlotTakenError";
  }
}

export class DuplicateIdemError extends Error {
  readonly existingId: string;
  constructor(existingId: string) {
    super("DUPLICATE_IDEM");
    this.name = "DuplicateIdemError";
    this.existingId = existingId;
  }
}
