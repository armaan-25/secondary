import { describe, expect, it } from "vitest";
import { localTime } from "./routes";

describe("route times", () => {
  it("shows the local time to the minute, not UTC", () => {
    expect(localTime("2026-12-25T18:05:30.000Z", "America/New_York")).toBe("2026-12-25 13:05");
    expect(localTime("2026-07-01T03:00:00.000Z", "America/New_York")).toBe("2026-06-30 23:00");
  });

  it("says never when there's no time, and leaves text it can't read alone", () => {
    expect(localTime(null)).toBe("never");
    expect(localTime("soon")).toBe("soon");
  });
});
