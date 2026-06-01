import { describe, expect, it } from "vitest";
import { assertGridMultiples, parseClientConfig } from "../src/index";

const validConfig = {
  tenantId: "acme",
  displayName: "Acme Salon",
  locale: "en",
  defaultTimezone: "America/New_York",
  cloudflare: { accountId: "acc_123" },
  plugins: {
    scheduling: {
      enabled: true,
      gridMinutes: 15,
      holdTtlSeconds: 300,
      reminders: [{ offsetMinutes: 60, channel: ["email"] }],
      noShowGraceMinutes: 10,
    },
  },
  expectedSecrets: ["RESEND_API_KEY"],
};

describe("parseClientConfig", () => {
  it("parses a valid config", () => {
    const cfg = parseClientConfig(validConfig);
    expect(cfg.tenantId).toBe("acme");
    expect(cfg.plugins.scheduling?.gridMinutes).toBe(15);
  });

  it("rejects an invalid gridMinutes", () => {
    const bad = {
      ...validConfig,
      plugins: {
        scheduling: { ...validConfig.plugins.scheduling, gridMinutes: 20 },
      },
    };
    expect(() => parseClientConfig(bad)).toThrow();
  });
});

describe("assertGridMultiples", () => {
  it("throws when a value is not a whole grid multiple, passes when all are", () => {
    // duration=20 is not a multiple of grid=15 -> throws
    expect(() =>
      assertGridMultiples(15, [
        { durationMinutes: 20, bufferBeforeMin: 0, bufferAfterMin: 0 },
      ]),
    ).toThrow();
    // duration=30, buffers=15 are all multiples of grid=15 -> ok
    expect(() =>
      assertGridMultiples(15, [
        { durationMinutes: 30, bufferBeforeMin: 15, bufferAfterMin: 15 },
      ]),
    ).not.toThrow();
  });
});
