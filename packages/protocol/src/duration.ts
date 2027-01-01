/**
 * Human-friendly duration parsing for DX-first SDK ergonomics.
 * Supports:
 * - numbers (interpreted as seconds, e.g. `30` -> 30,000 ms)
 * - duration strings: `"500ms"`, `"25s"`, `"2m"`, `"24h"`, `"3d"`, `"1w"` (also compound `"1h30m"`)
 * - `Date` or ISO-8601 timestamp string (for `delay` / `runAt`, resolved relative to `nowMs`)
 */
const UNIT_TO_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
};

export type DurationInput = number | string;
export type DelayInput = number | string | Date;

function checkedMs(value: number): number {
  const ms = Math.round(value);
  if (!Number.isSafeInteger(ms) || value < 0) {
    throw new RangeError("Duration must be a finite, nonnegative number of safe milliseconds");
  }
  return ms;
}

export function parseDurationMs(input: DurationInput): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) {
      throw new Error(`Invalid numeric duration (seconds): ${input}`);
    }
    return checkedMs(input * 1_000);
  }

  const trimmed = input.trim().toLowerCase();
  if (!trimmed) throw new Error("Empty duration string");

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return checkedMs(Number(trimmed) * 1_000);
  }

  // Sticky matching requires the entire string to consist of adjacent duration tokens.
  const tokenRe = /(\d+(?:\.\d+)?)\s*(ms|secs?|mins?|hrs?|days?|s|m|h|d|w)\s*/y;
  let totalMs = 0;
  while (tokenRe.lastIndex < trimmed.length) {
    const match = tokenRe.exec(trimmed);
    if (!match) throw new Error(`Invalid duration string: "${input}"`);
    const val = Number(match[1]);
    const unit = match[2]!;
    const mult = UNIT_TO_MS[unit];
    if (!mult) throw new Error(`Unsupported duration unit "${unit}" in "${input}"`);
    totalMs += val * mult;
  }

  return checkedMs(totalMs);
}

export function parseDurationSec(input: DurationInput): number {
  return Math.max(1, Math.ceil(parseDurationMs(input) / 1_000));
}

/**
 * Resolves a trigger `delay` input into an absolute epoch millisecond timestamp (`scheduledForMs`),
 * supporting relative durations (`"25s"`, `"24h"`, `"3d"`, `60`) as well as absolute `Date` / ISO strings.
 */
export function resolveDelayToEpochMs(delay: DelayInput, nowMs = Date.now()): number {
  if (delay instanceof Date) {
    const ts = delay.getTime();
    if (!Number.isFinite(ts)) throw new Error("Invalid Date passed to delay");
    return ts;
  }
  const trimmed = typeof delay === "string" ? delay.trim() : delay;
  // Detect ISO-8601 date strings (e.g., "2027-01-05T09:00:00.000Z")
  if (typeof trimmed === "string" && /^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed)) throw new Error(`Invalid ISO timestamp for delay: "${delay}"`);
    return parsed;
  }
  const timestamp = nowMs + parseDurationMs(trimmed);
  if (!Number.isFinite(new Date(timestamp).getTime())) {
    throw new RangeError("Delay exceeds the supported date range");
  }
  return timestamp;
}
