export type ISODateTime = string; // UTC, e.g. "2026-03-08T13:00:00.000Z"
export type TenantId = string;    // == client slug

export interface Resource {
  id: string; tenantId: TenantId; displayName: string;
  timezone: string;        // IANA
  serviceIds: string[];
  gridMinutes: number;     // cell size, e.g. 15 or 30
}

export interface Service {
  id: string; tenantId: TenantId; name: string;
  durationMinutes: number;
  bufferBeforeMin: number;
  bufferAfterMin: number;
  currency?: string;
  paymentPolicy: "none" | "on_site" | "deposit" | "full";
  priceMinorUnits?: number;
  depositMinorUnits?: number;
}

export type AppointmentStatus =
  | "held" | "pending_payment" | "confirmed"
  | "cancelled" | "no_show" | "completed";

export type CreatedVia = "web" | "voice" | "whatsapp" | "admin";

export interface Appointment {
  id: string; tenantId: TenantId; resourceId: string; serviceId: string;
  customerRef: string;
  start: ISODateTime; end: ISODateTime;
  status: AppointmentStatus;
  idempotencyKey: string;
  createdVia: CreatedVia;
}
