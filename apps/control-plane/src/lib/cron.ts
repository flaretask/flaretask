import type { ReleaseManifest } from "@flaretask/protocol";

/**
 * Lightweight, zero-dependency 5-field standard Cron expression evaluator
 * (`minute hour dayOfMonth month dayOfWeek`) with full IANA timezone support
 * (e.g. `"UTC"`, `"Asia/Shanghai"`, `"America/New_York"`) via `Intl.DateTimeFormat`.
 *
 * Supports `*`, `*\/step`, single values, ranges `a-b`, comma lists `a,b,c`,
 * and Sunday as either `0` or `7`.
 */

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getTimezoneFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    // Throws RangeError immediately on invalid IANA timezone names
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      weekday: "short",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
    });
    formatterCache.set(timezone, fmt);
  }
  return fmt;
}

interface LocalDateParts {
  month: number;
  day: number;
  weekday: number;
  hour: number;
  minute: number;
}

function getDatePartsInTimezone(ms: number, timezone: string): LocalDateParts {
  if (timezone === "UTC" || timezone === "Etc/UTC" || timezone === "GMT") {
    const d = new Date(ms);
    return {
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      weekday: d.getUTCDay(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
    };
  }

  const fmt = getTimezoneFormatter(timezone);
  const parts = fmt.formatToParts(new Date(ms));
  let month = 1;
  let day = 1;
  let weekday = 0;
  let hour = 0;
  let minute = 0;

  for (const p of parts) {
    switch (p.type) {
      case "month":
        month = Number.parseInt(p.value, 10);
        break;
      case "day":
        day = Number.parseInt(p.value, 10);
        break;
      case "weekday":
        weekday = WEEKDAY_MAP[p.value] ?? 0;
        break;
      case "hour":
        // Some ICU versions emit "24" for midnight even under h23
        hour = Number.parseInt(p.value, 10) % 24;
        break;
      case "minute":
        minute = Number.parseInt(p.value, 10);
        break;
    }
  }
  return { month, day, weekday, hour, minute };
}

/** Validate the whole manifest before changing the default release or any schedule. */
export function validateSchedules(manifest: ReleaseManifest, now = Date.now()): Map<string, number> {
  const tasks = new Set(manifest.tasks.map(task => task.id));
  const times = new Map<string, number>();
  for (const schedule of manifest.schedules) {
    if (!tasks.has(schedule.taskId)) throw new Error("Unknown schedule task: " + schedule.taskId);
    if (times.has(schedule.id)) throw new Error("Duplicate schedule: " + schedule.id);
    times.set(schedule.id, computeNextCronFireMs(schedule.cron, now, schedule.timezone));
  }
  return times;
}

export function computeNextCronFireMs(
  expr: string,
  afterMs: number,
  timezone = "UTC"
): number {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Invalid 5-field cron expression: "${expr}"`);
  }

  const tz = timezone.trim() || "UTC";
  if (tz !== "UTC" && tz !== "Etc/UTC" && tz !== "GMT") {
    // Validate IANA timezone upfront
    getTimezoneFormatter(tz);
  }

  const minutes = parseField(parts[0]!, 0, 59);
  const hours = parseField(parts[1]!, 0, 23);
  const days = parseField(parts[2]!, 1, 31);
  const months = parseField(parts[3]!, 1, 12);
  const rawWeekdays = parseField(parts[4]!, 0, 7);
  const weekdays = new Set<number>();
  for (const w of rawWeekdays) {
    weekdays.add(w === 7 ? 0 : w);
  }

  // Start searching from the next whole minute strictly after `afterMs`
  let candidateMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  // A leap-day schedule may wait eight years across a non-leap century.
  const years = months.has(2) && days.has(29) ? 8 : 1;
  const maxCandidateMs = candidateMs + years * 366 * 24 * 60 * 60_000;

  while (candidateMs <= maxCandidateMs) {
    const p = getDatePartsInTimezone(candidateMs, tz);

    if (!months.has(p.month) || !days.has(p.day) || !weekdays.has(p.weekday)) {
      // Safe DST-aware skip toward next day: leave a 2-hour margin before midnight
      // so DST transitions (even +/- 1 hour) never overshoot a matching day start.
      if (p.hour < 21) {
        const jumpMin = (21 - p.hour) * 60 - p.minute;
        candidateMs += Math.max(1, jumpMin) * 60_000;
      } else {
        candidateMs += Math.max(1, 60 - p.minute) * 60_000;
      }
      continue;
    }

    if (!hours.has(p.hour)) {
      candidateMs += Math.max(1, 60 - p.minute) * 60_000;
      continue;
    }

    if (!minutes.has(p.minute)) {
      candidateMs += 60_000;
      continue;
    }

    return candidateMs;
  }

  throw new Error(
    `Could not find next fire time within ${years} year(s) for cron "${expr}" in timezone "${tz}"`
  );
}

function parseField(field: string, min: number, max: number): Set<number> {
  const result = new Set<number>();
  for (const part of field.split(",")) {
    if (!/^(?:\*|\d+(?:-\d+)?)(?:\/\d+)?$/.test(part)) {
      throw new Error("Invalid cron segment: " + part);
    }
    const [rangePart, stepStr] = part.split("/");
    const step = stepStr ? Number.parseInt(stepStr, 10) : 1;
    if (!Number.isSafeInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step "${part}"`);
    }

    let start = min;
    let end = max;
    if (rangePart && rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [a, b] = rangePart.split("-");
        start = Number.parseInt(a!, 10);
        end = Number.parseInt(b!, 10);
      } else {
        start = Number.parseInt(rangePart, 10);
        end = start;
      }
    }

    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < min ||
      end > max ||
      start > end
    ) {
      throw new Error(`Out-of-range cron segment "${part}" (expected ${min}-${max})`);
    }
    for (let v = start; v <= end; v += step) {
      result.add(v);
    }
  }
  return result;
}
