import { z } from "zod";

export const ReminderSchema = z.object({
  offsetMinutes: z.number().int().positive(),
  channel: z.array(z.enum(["email", "whatsapp"])).min(1),
});

export const SchedulingConfigSchema = z.object({
  enabled: z.boolean(),
  gridMinutes: z.union([z.literal(15), z.literal(30)]),
  holdTtlSeconds: z.number().int().min(60),
  reminders: z.array(ReminderSchema),
  noShowGraceMinutes: z.number().int().nonnegative(),
});

export const ClientConfigSchema = z.object({
  tenantId: z.string().min(1),
  displayName: z.string().min(1),
  locale: z.string().min(2),
  defaultTimezone: z.string().min(1),
  cloudflare: z.object({ accountId: z.string(), zoneId: z.string().optional() }),
  plugins: z.object({ scheduling: SchedulingConfigSchema.optional() }),
  expectedSecrets: z.array(z.string()),
});

export type ClientConfig = z.infer<typeof ClientConfigSchema>;

/** durationMinutes + buffers must be whole multiples of the grid (spec §7). */
export function assertGridMultiples(
  gridMinutes: number,
  services: { durationMinutes: number; bufferBeforeMin: number; bufferAfterMin: number }[],
): void {
  for (const s of services) {
    for (const v of [s.durationMinutes, s.bufferBeforeMin, s.bufferAfterMin]) {
      if (v % gridMinutes !== 0) {
        throw new Error(`Value ${v} is not a multiple of gridMinutes ${gridMinutes}`);
      }
    }
  }
}

export function parseClientConfig(input: unknown): ClientConfig {
  return ClientConfigSchema.parse(input);
}
