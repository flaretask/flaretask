# FlareTask documentation

FlareTask runs TypeScript tasks, retries failed work and resumes workflows after a timer, approval or child task. [Run the starter locally](./quickstart) with Node.js and npm. You can later [deploy to Cloudflare](./deployment) or [connect your own servers](./runners) for execution.

## Start with a report

Use Node.js 24 (minimum 22.19.0) and npm. Choose the default `tour` template when prompted.

```sh
npm create flaretask@latest my-jobs
cd my-jobs
npm run dev
```

Open the Dashboard link in the terminal. The [quickstart](./quickstart) shows how to change the input to `report.summary` and watch the result update. You can also [run a live task in the browser](https://flaretask.dev/#playground). Use sample data only in that shared environment.

## Trigger a task from an existing app

Install the [SDK](https://www.npmjs.com/package/@flaretask/sdk) in your server project.

```sh
npm install @flaretask/sdk
```

[Publish the task](./deployment) and [configure the SDK](./trigger) with your control plane URL and project key. If the starter published it, set `TASK_PLATFORM_RELEASE_ID` to the remote release ID in `.flaretask/release.json`.

```ts
import { tasks } from "@flaretask/sdk"

const run = await tasks.trigger("report.summary", { rows: [2, 3] })
console.log(run.runId, run.releaseId)
```

The call returns when FlareTask accepts the request. Open the run in the [dashboard](./dashboard) or [read its status and output](./runs) from your application. For these two rows, the completed task returns a count of 2 and a mean of `"2.50"`.

## Choose your path

| Goal | Where to go |
| --- | --- |
| Understand how a run reaches a worker and what happens on failure | [Core concepts](./concepts) and [Retries and lifecycle hooks](./runtime) |
| Move slow work out of a Next.js request | [Next.js Server Actions](./nextjs) and [Trigger options](./trigger) |
| Port an existing job and verify behavior before cutover | [Migrate from Trigger.dev](./trigger-dev) |
| Control when and how much work can run | [Queues and idempotency](./queues) and [Cron schedules](./schedules) |
| Pause for approvals, timers, webhooks or child tasks | [Durable workflows and steps](./workflows) |
| Connect a service written in another language | [HTTP API](./http) and [Run endpoints](./http-runs) |
| Find a failed run or check a deployment | [Dashboard](./dashboard) and [Troubleshooting](./troubleshooting) |

## Ship and operate tasks

Use the [CLI reference](./cli) and [project configuration guide](./config) to inspect task discovery and bundle contents. Review [deployments and rollbacks](./deployment) before changing a shared environment's default release.

For private network access, set up a [self-hosted runner](./runners) and restrict [runtime secrets](./secrets) to its pool. If you are implementing your own executor, start with the [runner protocol](./protocol).
