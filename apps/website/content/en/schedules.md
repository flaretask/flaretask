# Schedules and time zones

Use `schedules.task` for recurring work. Define the Cron expression and time zone with the task. FlareTask synchronizes schedules when the default release changes. The scheduler uses [Durable Object alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) to wake up for scheduled work.

## Run at 9 AM on weekdays

Export this task from `workers/digest.ts`. It uses the scheduled time to calculate the date in Shanghai, keeping a delayed run on the correct business date.

```ts
import { queue, schedules } from "@flaretask/sdk"

export const digest = schedules.task({
  id: "digest.weekday",
  cron: { pattern: "0 9 * * 1-5", timezone: "Asia/Shanghai" },
  queue: queue({ name: "digests", concurrencyLimit: 1 }),
  async run({ timestamp, timezone, scheduledAt, scheduleId }, ctx) {
    const day = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      dateStyle: "short",
    }).format(timestamp)
    ctx.logger.info("Preparing digest", { scheduleId, scheduledAt, day })
    return { day }
  },
})
```

`1-5` means Monday through Friday. Handle public holidays in your application. For UTC, you can use the shorthand `cron: "0 1 * * 1-5"`. A top-level `timezone` field also works. The time zone inside the Cron object takes precedence.

## Read the scheduled time

| Input field | Meaning |
| --- | --- |
| `scheduledAt` | Scheduled instant as a UTC ISO string |
| `timestamp` | `Date` created by the SDK from `scheduledAt` |
| `timezone` | IANA time zone name, default `UTC` |
| `scheduleId` | Optional schedule identifier. The CLI uses `sched_` followed by the task ID |

Calculate business dates from `timestamp` and `timezone`. The runner's current time, `Date.now()`, can differ because of queuing or retries.

## Write a five-field Cron expression

The fields from left to right are minute, hour, day of month, month, and day of week. The respective ranges are 0–59, 0–23, 1–31, 1–12, and 0–7. Both 0 and 7 represent Sunday. You can use asterisks, numbers, ranges, comma-separated lists, and steps. Use numeric months and weekdays.

| Expression | Scheduled times |
| --- | --- |
| `*/5 * * * *` | Every five minutes |
| `15 8,18 * * *` | Every day at 08:15 and 18:15 |
| `0 9-17 * * 1-5` | Every hour from 09:00 through 17:00 on weekdays |
| `0 0 1 * *` | Midnight on the first day of each month |

When both day fields are restricted, both conditions must match. The scheduler searches up to 366 days ahead for a matching minute. For expressions that include February 29 the window extends to eight years to handle non-leap centuries. Avoid expressions with no match in that window. Local times can repeat or disappear across daylight saving transitions. Use UTC for schedules that require uniform intervals.

## Deploy, inspect, and change a schedule

These steps use the [full workspace CLI](./cli). The downloadable starter leaves the default release unchanged, so its `npm run deploy` command alone does not activate new schedules.

1. Run `flaretask build` and check the schedule, time zone, and task ID in the manifest.
2. Run `flaretask deploy` and confirm that the release is now the default for the target environment. A default release change or rollback recalculates the next firing time and disables schedules missing from the new manifest.
3. Inspect schedules in the console or request `GET /v1/schedules` with a project key. Search for existing runs by the `schedule` or `schedule:<scheduleId>` tag.

```ts
import { runs } from "@flaretask/sdk"

for await (const run of runs.list({ tag: "schedule:sched_digest.weekday", limit: 10 })) {
  console.log(run.id, run.status, run.createdAt.toISOString())
}
```

Each occurrence uses `cron:<scheduleId>:<epochSeconds>` as its idempotency key. After missing multiple intervals, the scheduler processes the recorded due time and calculates the next occurrence after the current time. Track processed time windows in your application if you need to backfill every missed interval. For a single future run, use [a delayed trigger](./queues).
