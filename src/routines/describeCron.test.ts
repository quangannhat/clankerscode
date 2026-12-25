import { describe, expect, it } from "vitest";
import { describeCron, formatTimeUntil } from "./describeCron.ts";

describe("describeCron", () => {
  it("formats common 5-field cron expressions into human-readable text", () => {
    expect(describeCron("* * * * *")).toBe("Every minute");
    expect(describeCron("*/15 * * * *")).toBe("Every 15 minutes");
    expect(describeCron("0 * * * *")).toBe("Every hour");
    expect(describeCron("30 * * * *")).toBe("Hourly at :30");
    expect(describeCron("0 */2 * * *")).toBe("Every 2 hours");
    expect(describeCron("0 9 * * *")).toBe("Daily at 09:00");
    expect(describeCron("30 8 * * 1-5")).toBe("Weekdays at 08:30");
    expect(describeCron("0 10 * * 0,6")).toBe("Weekends at 10:00");
    expect(describeCron("0 17 * * 5")).toBe("Every Friday at 17:00");
    expect(describeCron("0 9 * * 1,3,5")).toBe("Mon, Wed, Fri at 09:00");
    expect(describeCron("0 9 1 * *")).toBe("Monthly on the 1st at 09:00");
    expect(describeCron("0 9 15 * *")).toBe("Monthly on the 15th at 09:00");
    expect(describeCron("0 9 1 1 *")).toBe("Yearly on Jan 1 at 09:00");
  });

  it("falls back to the raw expression for complex patterns", () => {
    expect(describeCron("5,35 9-17 * * 1-5")).toBe("5,35 9-17 * * 1-5");
  });
});

describe("formatTimeUntil", () => {
  const now = 1_700_000_000_000;

  it("formats relative countdowns cleanly", () => {
    expect(formatTimeUntil(now + 20_000, now)).toBe("in <1m");
    expect(formatTimeUntil(now + 32 * 60_000, now)).toBe("in 32m");
    expect(formatTimeUntil(now + (2 * 60 + 15) * 60_000, now)).toBe("in 2h 15m");
    expect(formatTimeUntil(now + 3 * 60 * 60_000, now)).toBe("in 3h");
    expect(formatTimeUntil(now + (6 * 24 + 4) * 60 * 60_000, now)).toBe("in 6d 4h");
    expect(formatTimeUntil(now + 2 * 24 * 60 * 60_000, now)).toBe("in 2d");
  });
});
