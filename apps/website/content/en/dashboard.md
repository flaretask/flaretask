# Using the Dashboard

Every FlareTask project comes with a visual **Dashboard** in your browser—both locally on your laptop and on your Cloudflare deployment—so you can watch tasks run in real time, read logs, test JSON inputs, manage API keys and rerun failed jobs without touching `curl`.

## 1. Open the Dashboard

### On your computer (local dev)

When you run `npm run dev` (or `npm run tour` to explore parallel jobs, retries and approvals), click the **Dashboard** URL printed in your terminal. It signs you in automatically on `127.0.0.1` and opens your latest run.

### On Cloudflare (after deployment)

Inside your project folder, run:

```sh
npm run dashboard
```

*(Or `npx flaretask dashboard` in an existing app with `@flaretask/cli`.)*

Press Enter when the terminal offers to copy your `TASK_PLATFORM_API_KEY`, paste it into **Project API key** in the browser tab, and click **Connect**.

> [!TIP] On a shared or public computer?
> Leave **Remember key** unchecked and click **Disconnect** when you finish inspecting runs.

## 2. Read status, live logs and files

Search for an exact `runId` (like `run_s0_...`), or filter the run list by **Task ID**, **Status** (`running`, `failed`, `waiting`, `succeeded`) or **Tag**. Click any row to inspect four tabs:

| Tab | What you’ll find |
| --- | --- |
| **Overview** | Current status, attempt count (e.g. `Attempt 2 of 3`), execution duration, active release version, and the returned **Output** JSON |
| **Logs** | Console & `ctx.logger` lines streamed live every ~2.5 seconds while your task runs (up to 5,000 lines per attempt) |
| **Error** | Error code, message and stack trace whenever an attempt fails, so you can see right away why it retried or stopped |
| **Artifacts** | One-click download links for any files your task saved with `ctx.artifacts.upload(...)` (such as generated PDFs or CSV exports) |

> [!NOTE] Why does the run list sometimes lag 1–2 seconds behind the detail page?
> Clicking into a specific run reads live state straight from the scheduler, while the searchable list updates asynchronously in the background. If a run just finished, click into it (or hit refresh) to see the latest result immediately.

## 3. Trigger a quick test from the browser

Want to test a task without writing code? Use the **Trigger / Submit run** form in the Dashboard:
1. Enter your task ID (for example `report.summary`).
2. Paste raw task input JSON directly—no wrapper needed:

```json
{ "rows": [2, 3] }
```

3. Click **Submit** to jump straight to the new run and watch `"mean": "2.50"` appear.

## 4. Inspect input, cancel or rerun a failed job

When a job fails in production (for example, an external API was down for 10 minutes or you fixed a bug and deployed a new version):

- **Inspect original input**: Click **Inspect original input** → **Reveal input** to view the exact JSON payload your website sent (kept hidden by default so sensitive customer data isn’t shown on screen until you ask for it).
- **Rerun (or edit & rerun)**:
  - Click **Rerun** to create a fresh run with the same input. You can choose to run against the **current latest release** (great right after you deploy a bug fix!) or keep the original release.
  - Click **Edit for rerun** to tweak a malformed field in the JSON before submitting.
- **Cancel an active run**: Click **Cancel** on a queued or running job to send an abort signal (`ctx.signal`) and stop further retries.

> [!WARNING] Rerunning executes your task function again
> Before clicking **Rerun** on a partially failed job, check whether the earlier attempt already sent an email or charged a customer. Cancel also cannot "unsend" an email that already went out.

## 5. Manage secrets, schedules and approvals

- **Secrets**: Add or remove runtime environment variables (like `OPENAI_API_KEY` or `RESEND_API_KEY`) for your tasks without redeploying—see [API keys & secrets](./secrets).
- **Schedules**: Check every active Cron job’s expression, time zone and next scheduled run time—see [Scheduled jobs](./schedules).
- **Workflow approvals**: When a [workflow](./workflows) pauses at `await ctx.waitForApproval("publish")`, open that run in the Dashboard to see **Approve** and **Reject** buttons right on the overview card!
