# FlareTask dashboard

Use the dashboard to submit a task, follow a run and inspect its output, errors or uploaded files. The console is served by your control plane at `/console`.

## Connect to an environment

With the [starter](./quickstart), run `npm run dev` or `npm run tour` and use the private Dashboard link printed in the terminal. It opens the submitted run on a loopback port and includes a temporary credential. Keep the link private. One-shot commands such as `npm run demo` exit after printing the result.

For a separate control plane, open `/console` at its origin. Verify the remote HTTPS host before entering a project API key. The full source workspace's `npm run start:local` prints its own URL and environment keys.

A single-run read token cannot open the dashboard. The secret name field in the secrets view creates a runtime environment variable. Use the connection form for your project API key. On shared machines, leave the option to remember the key off and disconnect when finished.

## Submit a test run

1. Check that the default release includes the [summary task](./tasks).
2. Start a run with the exact task ID `report.summary` and paste the JSON below into the input field.
3. Submit and keep the full run ID. Open the run to follow its status.

```json
{ "rows": [2, 3] }
```

For a successful run, the output contains the following values.

```json
{ "count": 2, "mean": "2.50" }
```

The form accepts input JSON directly, without a surrounding HTTP request object. An idempotency key lets you repeat the same submission within its active window. A reused key can reopen an existing run. Use a fresh key for a deliberately separate test.

## Find and inspect a run

Search by full run ID for a specific request. To investigate a group, enter an exact task ID, select a status or filter by an exact tag. Clear existing filters and confirm the environment if a run is missing. Page counts describe the displayed page. Use pagination for older entries.

| Detail | What to check |
| --- | --- |
| Overview | Release, execution pool, attempt count, timing, parent run and output |
| Logs | Filter messages for a relevant event. Buffered logs may appear only when an attempt ends |
| Error | Read the code and message, then compare the attempt count with the retry policy |
| Artifacts | Download files uploaded by the task. Refresh to obtain a new signed link if one expires |

The summary example returns JSON only. To test file downloads, use the [report publishing workflow](./workflows). Refresh the detail view when the list and detail disagree. The search index updates asynchronously.

For the starter’s local `report.summary` run, **How this ran locally** follows the rows from `trigger.ts` to the Scheduler Durable Object and a local Node.js process. A managed deployment runs the task in Cloudflare Containers.

## Inspect saved input

Choose **Inspect original input** in the overview or rerun dialog. The dashboard waits for **Reveal input** before requesting the unmasked JSON. It may contain secrets or personal data. Use a private screen and close the dialog when finished. Revealing input requires `runs:input:read` or `*` in addition to dashboard access.

**Edit for rerun** copies the JSON into the replacement field. Change the rows and review the entire input before submitting. Closing the editor clears the draft.

## Review a waiting workflow

Open a run marked **Workflow waiting**. Its overview shows a wake time, a link to a child run or the event name and any deadline. A suspended workflow frees its execution slot. For an ordinary event, send the expected JSON from your [application server](./runs).

To try manual review, deploy [`report.publish`](./workflows) with `report.summary` and submit `report.publish` using the same rows as above.

1. Open the parent run. Wait for **Approval requested** and check the request name `publish`, project, environment and deadline.
2. Choose **Approve** or **Reject** and confirm the run ID. These controls appear only for `ctx.waitForApproval`. Recording a decision requires `runs:write`. You cannot change a recorded decision.
3. Refresh the same run. Approval lets the example save `report.json`. Rejection returns `published: false`. If the request has closed, check for another reviewer's decision or an expired deadline.

## Cancel or rerun

Before cancelling, verify the run ID and environment. An active run may pass through `cancelling` before reaching `cancelled`. Refresh its details to confirm the final state. Completed external operations remain in effect.

**Rerun** starts a new run using the original input and release by default. With `runs:write` you can reuse saved input without revealing it, replace it with new JSON or choose the current default release. Each rerun can repeat side effects. Check [dead-letter recovery](./troubleshooting) and the [replay API](./http-runs) before retrying.

## Common operations

- Check the default release and its task IDs after deployment. Changing the default to a ready release also syncs that release's schedules. See [rollbacks](./deployment).
- Review the Cron expression and next execution time in the schedules view. Change the task definition and publish to update the schedule.
- Review secret names and allowed pools without exposing values. For a new secret that requires a restricted pool, use [CLI secret sync](./secrets) with `--pools`.
- For a failed run, keep its run ID, release ID and error code. Redact sensitive fields and signed download URLs before sharing a diagnostic report.
