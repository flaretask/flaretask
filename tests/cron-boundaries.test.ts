import { expect, it } from "vitest";
import { computeNextCronFireMs, validateSchedules } from "../apps/control-plane/src/lib/cron.js";
import type { ReleaseManifest } from "@flaretask/protocol";

const next = (cron: string, start: string, tz = "UTC") =>
  new Date(computeNextCronFireMs(cron, Date.parse(start), tz)).toISOString();

it.each(["", " ", "5,", ",5", "1,,2", "a", "2x", "*/", "/5", "*/2x", "*/2/3", "1-3-5", "-1", "60", "*/0", "5.2"])(
  "rejects malformed minute field %j instead of widening the schedule",
  field => expect(() => computeNextCronFireMs(field + " * * * *", 0)).toThrow()
);

it("handles year rollover, weekday aliases and exact minute boundaries", () => {
  expect(next("0 0 1 1 *", "2026-12-31T23:59:59.999Z")).toBe("2027-01-01T00:00:00.000Z");
  expect(next("*/15 * * * *", "2026-01-01T12:15Z")).toBe("2026-01-01T12:30:00.000Z");
  for (const day of ["0", "7"]) {
    expect(next("0 0 * * " + day, "2027-01-02T23:59Z")).toBe("2027-01-03T00:00:00.000Z");
  }
});

it("can reschedule a leap day after firing, including across the non-leap year 2100", () => {
  expect(next("0 0 29 2 *", "2024-02-29T00:00Z")).toBe("2028-02-29T00:00:00.000Z");
  expect(next("0 0 29 2 *", "2096-02-29T00:00Z")).toBe("2104-02-29T00:00:00.000Z");
  expect(() => computeNextCronFireMs("0 0 31 2 *", 0)).toThrow();
});

it("skips a missing local hour, fires both repeated hours and supports 45-minute offsets", () => {
  expect(next("30 2 * * *", "2026-03-08T06:59Z", "America/New_York")).toBe("2026-03-09T06:30:00.000Z");
  const first = next("30 1 * * *", "2026-11-01T04:00Z", "America/New_York");
  expect(first).toBe("2026-11-01T05:30:00.000Z");
  expect(next("30 1 * * *", first, "America/New_York")).toBe("2026-11-01T06:30:00.000Z");
  expect(next("0 0 * * *", "2026-01-01T18:14Z", "Asia/Kathmandu")).toBe("2026-01-01T18:15:00.000Z");
});

it("rejects missing tasks, duplicate IDs, invalid times and timezones before syncing schedules", () => {
  const schedule = { id: "job", taskId: "run", cron: "* * * * *", timezone: "UTC", enabled: true };
  const check = (...schedules: typeof schedule[]) => validateSchedules(
    { tasks: [{ id: "run" }], schedules } as ReleaseManifest
  );
  expect(() => check(schedule)).not.toThrow();
  expect(() => check(schedule, schedule)).toThrow();
  expect(() => check({ ...schedule, taskId: "absent" })).toThrow();
  expect(() => check({ ...schedule, timezone: "Invalid/Zone" })).toThrow();
  expect(() => check({ ...schedule, cron: "3, * * * *" })).toThrow();
});
