import { describe, expect, it } from "vitest";
import { formatDuration, formatWhen } from "../src/panel/sessions";

describe("formatWhen", () => {
  const now = new Date(2026, 11, 22, 15, 0).getTime();
  it("says today and yesterday", () => {
    expect(formatWhen(new Date(2026, 11, 22, 9, 5).getTime(), now)).toBe("Today 09:05");
    expect(formatWhen(new Date(2026, 11, 21, 23, 59).getTime(), now)).toBe("Yesterday 23:59");
  });
  it("gives the date further back, and the year only if it's a different one", () => {
    expect(formatWhen(new Date(2026, 11, 14, 14, 35).getTime(), now)).toBe("Mon 14 Dec 14:35");
    expect(formatWhen(new Date(2025, 0, 3, 8, 0).getTime(), now)).toBe("Fri 3 Jan 2025 08:00");
  });
});

describe("formatDuration", () => {
  it("rounds to minutes", () => {
    expect(formatDuration(20_000)).toBe("under a minute");
    expect(formatDuration(12 * 60_000)).toBe("12 min");
    expect(formatDuration(65 * 60_000)).toBe("1 h 5 min");
    expect(formatDuration(120 * 60_000)).toBe("2 h");
  });
});
