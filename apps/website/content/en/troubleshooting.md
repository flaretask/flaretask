# Troubleshooting & FAQ

Stuck during setup, local dev or your first cloud deployment? Start with the matching symptom below.

## 1. "`npm create` or `npm run dev` says my Node.js version is too old" (or fails in `undici`)

Check your active Node.js version in the same terminal window:

```sh
node -v
```

- **Local FlareTask runner & CLI (`npm run dev`, `npm run deploy`)**: Requires **Node.js 24** (minimum `22.19.0`), because Cloudflare’s local Miniflare simulator uses modern Node APIs.
- **Your own website backend (`@flaretask/sdk` only)**: Works on **Node.js 20, 22 and 24**, so you don’t have to upgrade an existing Node 20 Next.js server just to trigger jobs!

If you use `nvm` (or `fnm`), switch your task project terminal to Node 24 without rebuilding your project:

```sh
nvm install 24
nvm use 24
npm run dev
```

*(Don't use `nvm`? You can also run a one-off session with `npx node@24 packages/local/dist/index.mjs dev` inside `my-jobs`.)*

## 2. "`npm run deploy` stopped halfway through setup"

For a complete step-by-step walkthrough of every Cloudflare prerequisite and deployment error message, see the dedicated **[Deploy guide & FAQ](./deploy-guide)**. First check these three common causes—and keep `.flaretask/` intact so FlareTask knows which cloud resources were already created:

1. **Cloudflare account prerequisites**: Open the [Cloudflare dashboard](https://dash.cloudflare.com/) and verify that **Workers Paid** is active, **Workers & Pages** has a `workers.dev` subdomain initialized once, and **R2** is enabled.
2. **Browser didn’t open for sign-in**: Run `npm run deploy` in a regular terminal on a machine with a browser, click **Allow** on the Wrangler authorization page, and return to the terminal.
3. **Transient network hiccup on first container boot**: Simply run `npm run deploy` again from the **exact same folder**—it safely resumes from the saved state in `.flaretask/`.

## 3. "`process.env.MY_API_KEY` is missing inside my task!"

Variables inside your Next.js `.env.local` stay on your Next.js server—they are **not** uploaded to Cloudflare Containers.

- **In the cloud**: Run `npm run dashboard`, open the **Secrets** tab, and add `MY_API_KEY` there (or use `npx flaretask secrets sync`—see [API keys & secrets](./secrets)).
- **Locally in `npm run dev`**: Cloud secrets are never downloaded to dev machines. Pass a test key locally with `NODE_OPTIONS="--env-file=.env.dev" npm run dev`.

## 4. "`404 TASK_NOT_IN_RELEASE` when triggering from my website"

Your cloud deployment doesn’t have a task with that ID yet. Check three quick things:
1. **Did you deploy your latest changes?** Adding or renaming a task locally only takes effect in the cloud after you run `npm run deploy` (or `npx flaretask deploy`).
2. **Is the task exported directly from `workers/`?** Make sure your file inside `workers/` exports the task (`export const myTask = task({ id: "my.task", ... })`) using a plain string literal `id`. Run `npm run scan` (or `npx flaretask scan`) to verify FlareTask discovers it.
3. **Do your website’s environment variables match this project?** Run `npm run env` in your task folder and make sure your website’s `TASK_PLATFORM_API_URL` and `TASK_PLATFORM_API_KEY` match.

## 5. "`flaretask: command not found` in my terminal"

FlareTask isn’t installed globally on your system—and doesn’t need to be!
- **Inside a `create-flaretask` starter (`my-jobs`)**: Use `npm run dev`, `npm run deploy`, `npm run trigger`, `npm run dashboard`, `npm run env` and `npm run remove`, or prefix direct CLI commands with `npx flaretask ...` (for example `npx flaretask runs list`).
- **Inside an existing Next.js / Node.js project**: Install `@flaretask/cli` (`npm install --save-dev @flaretask/cli`) and run commands with `npx flaretask ...` (such as `npx flaretask scan` or `npx flaretask logs <runId> --follow`).

## 6. "My run stayed in `queued` or `leased` for several seconds"

- **First run after idle (cold start)**: When no tasks have run recently, Cloudflare boots a fresh Container instance, which takes a few seconds before entering `running`. Subsequent back-to-back runs reuse the warm container in milliseconds.
- **Many jobs running at once**: Guided deployments default to **4 concurrent container instances** (`--cap 4`). For high-concurrency lightweight I/O tasks (LLM API calls, emails, webhooks), set `machine: "io"` (or `pool: "worker"`) to multiplex up to **16 concurrent runs per container**! For heavy CPU/memory jobs, scale container capacity with `npm run deploy -- --cap 8`.
- **Custom queue limit**: Check whether your task sets a `queue({ concurrencyLimit: 1 })` or `concurrency: { limit: 1 }` per customer—see [Concurrency & delays](./queues).

## 7. Quick error code guide

Open any failed run in `npm run dashboard` (or run `npx flaretask runs inspect <runId>` and `npx flaretask logs <runId>`) and match the error code below:

| Error code / HTTP status | Plain-English cause & how to fix it |
| --- | --- |
| `SCHEMA_VALIDATION_ERROR` | The JSON passed to `tasks.trigger(...)` didn't match your task's Zod `schema`. Fix the caller's input (validation errors never auto-retry) |
| `ABORT_TASK_RUN` | Your task threw `AbortTaskRunError` intentionally to stop without retrying. Read `error.message` in the Dashboard |
| `401` or `403` | `TASK_PLATFORM_API_KEY` is missing, copied with extra spaces/quotes, or belongs to a different environment |
| `409 IDEMPOTENCY_CONFLICT` | You reused the same `idempotencyKey` with a **different** task ID or different JSON input. Use a unique key per distinct business event (e.g. `order:${orderId}:v${revision}`) |
| `WORKFLOW_BLOCKING_WAIT` | Inside a `workflow()`, replace `childTask.triggerAndWait(...)` with `await ctx.run(childTask, input)` so waiting frees the container slot |
| `WORKFLOW_REPLAY_ERROR` | A workflow changed step order on resume, used `Promise.all` across waits, or forgot `await` on a `ctx.*` call—see [Workflow rules](./workflows) |
| `ACK_TIMEOUT` / `LEASE_EXPIRED` | The container or self-hosted runner disconnected or ran out of memory mid-run. FlareTask automatically retries if attempts remain; check logs or raise `machine` / `maxDuration` |

> [!DETAILS] System limits reference
> | Setting | Default & allowed range |
> | --- | --- |
> | Task `maxDuration` | Default `5m` (300s), configurable from `1s` up to `7d` (604,800s) |
> | Task `retry.maxAttempts` | Default `3` attempts (initial run + 2 retries), configurable `1–20` |
> | Input, output & bundle size | Inputs/outputs over `128 KiB` offload to R2 (archived outputs remain downloadable for `30 days`); single PUT uploads cap at `64 MiB` and R2 Multipart Uploads support up to `512 MiB` |
> | Streamed logs per attempt | Flushed live every `2.5s`, up to `5,000` log lines per attempt (API paginates up to `2,500` R2 chunks with `?cursor=` delta polling) |
> | `tags` per run | Up to `16` tags, `1–64` characters each |
> | `idempotencyKey` | `1–256` characters, remembered for `7 days` by default (up to `365d`) |
