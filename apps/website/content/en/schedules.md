# Scheduled jobs (Cron)

Need a task to run automatically every morning at 9:00 AM, every 5 minutes, or on the 1st of every month? Use `schedules.task()` with a Cron expression and your time zone—no external Cron service required.

> [!TIP] Only need a one-time delay (like "send 24 hours after signup")?
> You don't need a Cron schedule for that! Trigger any normal task with `{ delay: "24h" }` instead—see [Concurrency & delays](./queues).

## 1. Write a scheduled task

Create `workers/digest.ts` and export a `schedules.task`:

```ts
import { schedules } from "@flaretask/sdk"

export const weekdayDigest = schedules.task({
  id: "digest.weekday",
  cron: {
    pattern: "0 9 * * 1-5",
    timezone: "America/New_York",
    environments: ["production"], // Optional: auto-disabled in staging/preview deploys
  },
  circuitBreaker: {
    maxConsecutiveFailures: 5, // Optional: auto-pause if broken 5 times in a row
  },
  async run({ timestamp, timezone }, ctx) {
    const localDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      dateStyle: "short",
    }).format(timestamp)

    ctx.logger.info("Running morning digest", { localDate, timezone })
    // Fetch stats, send your Slack/email summary, etc.
    return { sentForDate: localDate }
  },
})
```

- `0 9 * * 1-5` means **9:00 AM, Monday through Friday** (`1-5`).
- Set `timezone` to any standard IANA time zone (such as `"Asia/Shanghai"`, `"America/New_York"`, `"Europe/London"`, or `"UTC"`). If you only need UTC, you can write the shorthand `cron: "0 9 * * 1-5"`.

## 2. Test it immediately on your computer (don’t wait until 9 AM!)

During `npm run dev`, you don’t have to wait for the clock to hit 9:00 AM to test your code! You can trigger a scheduled task manually at any time:

- **From the local Dashboard**: Open the Dashboard URL printed by `npm run dev`, click **Trigger / New run**, enter task ID `digest.weekday` with input `{"scheduledAt":"2027-01-04T14:00:00Z","timezone":"America/New_York"}`, and click **Submit**.
- **Or from `trigger.ts` while editing**:

```ts
import { tasks } from "@flaretask/sdk"

await tasks.trigger("digest.weekday", {
  scheduledAt: new Date().toISOString(),
  timezone: "America/New_York",
})
```

Every time you save `workers/digest.ts`, `npm run dev` re-runs it right away so you can check the output and logs.

## 3. Deploy, verify and turn off schedules

When you’re happy with your task, stop `npm run dev` and deploy:

```sh
npm run deploy
```

1. **Review the schedule prompt**: In the terminal confirmation summary, FlareTask explicitly lists every Cron schedule that will become active (or be removed). Type `y` to confirm.
2. **Check the next run time**: Run `npm run dashboard` and open the **Schedules** tab to see `digest.weekday`, its Cron expression, and the exact next firing timestamp.
3. **Update or stop a schedule**: Change the `cron` expression (or delete `workers/digest.ts`) and run `npm run deploy` again—FlareTask automatically updates active schedules and disables any schedule you removed from code!

## 4. Common Cron patterns

A 5-field Cron expression reads from left to right: **`minute` (0–59) · `hour` (0–23) · `day of month` (1–31) · `month` (1–12) · `day of week` (0–7, where 0 and 7 are Sunday)**.

| Cron expression | When it runs |
| --- | --- |
| `*/5 * * * *` | Every 5 minutes |
| `0 * * * *` | At the top of every hour |
| `0 9 * * *` | Every day at 9:00 AM |
| `0 9 * * 1-5` | Monday through Friday at 9:00 AM |
| `15 8,18 * * *` | Every day at 8:15 AM and 6:15 PM |
| `0 0 1 * *` | Midnight on the 1st day of every month |

## 5. What your handler receives

| Payload field | What it gives you |
| --- | --- |
| `timestamp` | A JavaScript `Date` object representing the exact scheduled firing time |
| `scheduledAt` | That same scheduled time as a UTC ISO string |
| `timezone` | Your configured IANA time zone string (defaults to `"UTC"`) |
| `scheduleId` | Schedule identifier (`sched_<taskId>`) |

> [!TIP] Prefer `timestamp` over `new Date()` for daily reports
> If a container takes a few seconds to cold-start at `23:59:58`, `new Date()` might cross midnight, whereas `timestamp` always reflects the exact scheduled slot!

> [!DETAILS] Under the hood: missed intervals, circuit breakers, Daylight Saving Time & tags
> - **Automatic deduplication**: FlareTask powers schedules with Cloudflare Durable Object Alarms and gives each slot a deterministic idempotency key (`cron:<scheduleId>:<epochSeconds>`), so one scheduled slot won't fire twice.
> - **Circuit breaker protection (`circuitBreaker`)**: When `maxConsecutiveFailures` is set and a schedule fails that many consecutive runs (after retries exhaust), FlareTask automatically pauses the schedule (`paused_reason: "CIRCUIT_OPEN"`) so a broken upstream API never silently wastes cloud compute. Fix the issue and call `POST /v1/schedules/<scheduleId>/resume` (or redeploy) to resume.
> - **Environment filtering (`environments`)**: Pass `environments: ["production"]` (case-insensitive) inside `cron` or top-level `schedules.task` options to keep production-only Crons automatically disabled in `staging` or preview environments.
> - **Finding scheduled runs**: Every Cron-triggered run is automatically tagged with `schedule` and `schedule:sched_<taskId>`, making it easy to filter in the Dashboard or via `runs.list({ tag: "schedule" })`.
> - **Daylight Saving Time**: Local wall-clock times can skip or repeat an hour during DST shifts. For strict fixed-interval polling (like every 15 minutes), use `"UTC"`.
