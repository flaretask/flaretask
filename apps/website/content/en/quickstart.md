# Run your first task

Run a TypeScript task on your computer and inspect its result in the Dashboard. The starter includes the SDK, a local scheduler and a Node.js executor. You can run it without a Cloudflare account, a project key or Docker.

## Start the local project

Use **Node.js 24** (minimum 22.19.0) and npm. Run these commands from the parent directory of your new project. Accept the prompt to install [create-flaretask](https://www.npmjs.com/package/create-flaretask) and press Enter to use the default `tour` template.

```sh
npm create flaretask@latest my-jobs
cd my-jobs
npm run dev
```

The generator creates `my-jobs` and installs dependencies. If the folder already exists, choose a new name in both commands. The first run starts a local Worker with Miniflare, builds and submits the task, then executes it in Node.js. Keep the terminal open. To skip opening a browser, use `npm run dev -- --no-open`.

## Check the result

Use the private Dashboard link in the terminal. It includes a local session credential, so keep it out of screenshots and shared logs. Find `report.summary` by its run ID and open its output. The input `{ "rows": [2, 3] }` produces this result.

```json
{ "count": 2, "mean": "2.50" }
```

In `trigger.ts`, change `rows: [2, 3]` to `rows: [4, 8]` and save. A new run should return `"6.00"`. The launcher watches `workers/`, `trigger.ts` and `task.config.ts`. Each save can submit work, so use test data and avoid live side effects. Restore the example input and press Ctrl+C when done.

## Explore the tour

Run one command at a time from the starter directory.

| Command | What it does |
| --- | --- |
| `npm run tour` | Run the examples in `workers/tour.ts` and keep the Dashboard open |
| `npm run dev -- --no-watch` | Run your task once and leave the Dashboard open without watching for edits |
| `npm run demo` | Run the report, print its result and exit. Useful for a smoke test |
| `npm run tour -- --once` | Run the tour and exit |
| `npm run reset` | Archive the local run history after stopping the launcher. Your remote release selection stays intact |

The tour submits eight thumbnail calculations by default, retries a failed task once, calls the daily handler directly and cancels a running job. When `tour.review` pauses, approve or reject the draft in the Dashboard or answer the terminal prompt. In one-shot mode, the tour sends a sample approval. Try `npm run tour -- --jobs 20` to submit a larger batch. See [the Dashboard guide](./dashboard).

The [live playground](https://flaretask.dev/#playground) runs three fixed examples on a shared Cloudflare deployment. Use sample numbers only. The tasks you launch with `npm run dev` run on your computer.

## Read the task

Open `workers/report.ts`. The schema accepts one or more numbers and sets the default precision to two decimal places.

```ts
import { schemaTask } from "@flaretask/sdk"
import { z } from "zod"

export const summary = schemaTask({
  id: "report.summary",
  schema: z.object({
    rows: z.array(z.number().finite()).min(1),
    decimals: z.number().int().min(0).max(4).default(2),
  }),
  async run({ rows, decimals }) {
    const sum = rows.reduce((total, n) => total + n, 0)
    return { count: rows.length, mean: (sum / rows.length).toFixed(decimals) }
  },
})
```

## Other ways to start

For just the report task, run `npm create flaretask@latest my-report -- --template basic`. This template omits `workers/tour.ts` and the `tour` command.

### Download a ZIP

[Download the TypeScript starter](/flaretask-starter.zip) and extract it. The archive includes the FlareTask workspaces. You still need network access to install third-party dependencies. From the parent directory, run these commands.

```sh
cd flaretask-starter
npm install
npm run dev
```

### Create a project from source

If you already have the full FlareTask source, you can generate the same starter in a new sibling directory. Run these commands at the repository root. The generator builds the local packages, creates the directory and installs its dependencies.

```sh
npm ci
npm run create -- ../my-flaretask --template tour
cd ../my-flaretask
npm run dev
```

## Inspect the bundle

```sh
npm run typecheck
npm run scan
npm run build
```

The scanner lists `report.summary` and any tour tasks. The build checks task exports and writes a manifest and separate code and dependency archives to `.flaretask/build/`. Use [the architecture guide](./concepts) to follow the run from submission through execution.

## Connect a remote environment

Only continue if you have an existing [control plane and execution environment](./deployment). Review the files in `workers/` before publishing. Move `workers/tour.ts` outside that folder to exclude the examples and their sample schedule.

Set `TASK_PLATFORM_API_URL` to the HTTPS origin of the control plane, `TASK_PLATFORM_PROJECT_ID` and `TASK_PLATFORM_ENV` to the intended target, and `TASK_PLATFORM_API_KEY` to a matching server credential. The starter reads the process environment. Keep keys out of source files and browser code. It does not automatically load a `.env` file.

```sh
npm run deploy
npm run trigger
```

The starter keeps the remote default release unchanged. It writes the release ID to `.flaretask/release.json` and triggers exactly that version. The local launcher uses `.flaretask/local-release.json` separately. Open `/console` on your remote control plane to view the returned `runId`. After changing the code or target, deploy again before triggering.

Next, [call the task from a server](./trigger), [migrate a Trigger.dev job](./trigger-dev) or [debug a failed run](./troubleshooting).
