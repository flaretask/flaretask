<p align="center"><img src="docs/assets/flaretask.svg" width="60" height="65" alt="" /></p>
<h1 align="center">FlareTask</h1>
<p align="center">
  <a href="https://github.com/flaretask/flaretask/actions/workflows/ci.yml"><img src="https://github.com/flaretask/flaretask/actions/workflows/ci.yml/badge.svg?branch=main" alt="Test FlareTask" /></a>
  <a href="https://www.npmjs.com/package/create-flaretask"><img src="https://img.shields.io/npm/v/create-flaretask?label=npm" alt="create-flaretask on npm" /></a>
  <a href="https://github.com/flaretask/flaretask/releases/tag/v0.4.0"><img src="https://img.shields.io/badge/Developer_Preview-v0.4.0-ff602c" alt="Developer Preview 0.4.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-347d65" alt="MIT license" /></a>
</p>

**Run TypeScript background jobs on your Cloudflare account.** Hand off slow work like generating reports, let your app respond right away and see the results in a Dashboard.

[Website](https://flaretask.dev) · [Quickstart](https://flaretask.dev/docs/quickstart) · [Deploy to Cloudflare](apps/website/content/en/deploy.md) · [Examples](https://github.com/flaretask/examples) · [Discussions](https://github.com/flaretask/flaretask/discussions) · [中文文档](apps/website/content/zh/overview.md)

## 1. Run a job on your computer

Use [Node.js 24](https://nodejs.org/en/download) (minimum 22.19.0) and npm. Run each line separately. Accept the install prompt. If prompted for a template, press Enter. No Cloudflare account or Docker needed.

```sh
npm create flaretask@latest my-jobs
cd my-jobs
npm run dev
```

Look for **Succeeded** and **2.50**. Your first task averaged 2 and 3. Open **report.summary** through the private Dashboard link in the terminal to see the input and result. Press **Ctrl+C** to stop.

**[Try it in your browser](https://flaretask.dev/#playground)** if you’d prefer to start without installing anything. Use sample data in the [shared playground](apps/playground/README.md).

<details>
<summary>Start from a ZIP or a Git checkout</summary>

[Download the starter ZIP](https://flaretask.dev/flaretask-starter.zip), extract it and open the `flaretask-starter` folder. Run `npm install` and then `npm run dev`.

To try this revision before its npm release, generate a starter from a checkout containing these changes. Create a project next to the checkout.

```sh
git clone https://github.com/flaretask/flaretask.git
cd flaretask
npm ci
npm run create -- ../my-jobs --yes
cd ../my-jobs
npm run dev
```

For a quick check without creating a permanent project, run `npm run demo` in the repository after `npm ci`.

</details>

## 2. Deploy to your Cloudflare account

> **Earlier starters.** Run `npm run` in `my-jobs`. If it lists `dashboard` and `env`, you have the guided flow. Projects created before 0.3.0 require an [existing deployment](docs/cloud-deployment.md) or a fresh starter.

Check [Workers Paid with Containers](https://developers.cloudflare.com/containers/platform/pricing/), [R2](https://developers.cloudflare.com/r2/get-started/) and your [workers.dev address](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/). **Cloudflare charges may apply.** In `my-jobs`, run one command.

```sh
npm run deploy
```

If asked, sign in through the browser. Check the account, tasks and schedules before confirming. FlareTask creates separate resources, runs a harmless cloud check (**21 × 2 = 42**) and activates your tasks. The unchanged sample tour stays local. No Docker or separate server needed.

Wait for **Your tasks are live.** Run the report on Cloudflare and open the Dashboard.

```sh
npm run trigger
npm run dashboard
```

Look for **2.50** again. Use the key copied with your permission to connect to the Dashboard. Keep `.flaretask/` private and backed up. Closing the terminal leaves cloud resources in place. To end a trial, back up your data and run `npm run remove` to review the target before confirming permanent deletion.

[Deployment walkthrough](apps/website/content/en/deploy.md) · [Remove a test deployment](apps/website/content/en/deployment.md#remove-a-test-deployment) · [Troubleshooting](apps/website/content/en/troubleshooting.md)

**Developer Preview.** Use trusted tasks and noncritical data. Before serving customers, review [custom domains and production readiness](apps/website/content/en/deployment.md#before-serving-customers), [security boundaries](SECURITY.md) and [open checks](ROADMAP.md).

## 3. Make it yours

Start `npm run dev` again. In `trigger.ts`, change `[2, 3]` to `[4, 8]` and save. Check the new result of **6.00**. Each save can submit work, so stick to test data. [Add a total to the report](apps/website/content/en/customize.md) or [move a job from Trigger.dev](apps/website/content/en/trigger-dev.md).

For parallel jobs, retries, cancellation and approval, stop dev with Ctrl+C and run `npm run tour`. Try `npm run tour -- --jobs 100` for a larger queue. Stop the tour before running `npm run reset` to archive local history.

![FlareTask Dashboard with seven sample runs and a report waiting for approval](docs/assets/dashboard.png)

## Add FlareTask to an existing app

To call a deployed task from a website, [install the SDK on your server](apps/website/content/en/connect.md) and keep your project key private. Add the [full CLI](https://www.npmjs.com/package/@flaretask/cli) where you define and deploy tasks.

```sh
npm install @flaretask/sdk
npm install --save-dev @flaretask/cli
npm exec -- flaretask help
```

Export a task from `workers/` or `src/trigger/`, then run `npm exec -- flaretask doctor` to check discovery. See [task configuration](https://flaretask.dev/docs/config) and the [CLI reference](https://flaretask.dev/docs/cli). Projects created with `npm create` already include the SDK, local runtime and a smaller CLI for the starter scripts.

## Write a task

Create `workers/greet.ts` in the starter and save this code.

```ts
import { task } from "@flaretask/sdk"

export const greet = task({
  id: "welcome",
  async run({ name }: { name: string }, ctx) {
    ctx.logger.info("Preparing greeting")
    return { message: "Hello, " + name + "!" }
  },
})
```

In `trigger.ts`, replace the `summary` type import and the line that submits the run. Keep the existing client and the JSON output so the launcher can follow the run.

```ts
import type { greet } from "./workers/greet"

const run = await client.trigger<typeof greet>("welcome", { name: "FlareTask" })
```

[Task options](apps/website/content/en/tasks.md) · [Typed triggers](apps/website/content/en/trigger.md) · [Queues](apps/website/content/en/queues.md) · [Durable workflows](apps/website/content/en/workflows.md) · [Dashboard](apps/website/content/en/dashboard.md)

## How a run travels

Your app submits jobs independently. The scheduler can dispatch several at once, up to the queue and runner limits.

```mermaid
flowchart LR
  app["Your website or API"] -->|SDK| api
  subgraph cf["Your Cloudflare account"]
    api["Worker API + Dashboard"] --> scheduler["Scheduler · Durable Objects"]
    subgraph managed["Cloudflare Containers"]
      resize["Resize image"]
      report["Generate report"]
      email["Send email"]
    end
    scheduler --> resize
    scheduler --> report
    scheduler --> email
    scheduler --- storage["D1 · R2 · Queues"]
    scheduler --> pool["Runner pool"]
  end
  pool <-->|outbound WSS| runner["Optional self-hosted agents"]
```

The API runs on [Workers](https://developers.cloudflare.com/workers/). The scheduler uses [Durable Objects](https://developers.cloudflare.com/durable-objects/) to coordinate execution in [Containers](https://developers.cloudflare.com/containers/). [D1](https://developers.cloudflare.com/d1/) indexes runs, [R2](https://developers.cloudflare.com/r2/) stores bundles and artifacts, and [Queues](https://developers.cloudflare.com/queues/) delivers run events.

Deploying task code creates a **release**. Calling `trigger` creates a **run**. The scheduler selects a release and grants an execution **attempt** when capacity is free. Retries belong to the same run. Workflow waits save progress and release capacity. See [one run, step by step](docs/architecture.md).

In the local starter, Miniflare runs the Worker and emulates the Cloudflare bindings. A local Node supervisor executes the task. You can test the scheduling path before provisioning infrastructure. Cloudflare billing, container startup and network latency require separate live tests.

Use Cloudflare Containers for execution, or [connect your own machines](apps/website/content/en/runners.md) for workloads that need a particular browser, GPU or network. The scheduler stays on Cloudflare in both modes.

[Architecture](docs/architecture.md) · [Releases and rollbacks](apps/website/content/en/deployment.md) · [Operator setup and recovery](docs/cloud-deployment.md)

## Explore and contribute

| Start here | What you can try |
| --- | --- |
| [Next.js, Hono and Express](https://github.com/flaretask/examples) | Start a local API, submit a task and retrieve the result through your framework |
| [Screenshot worker](examples/website-screenshot/README.md) | Capture an offline page with Chromium on your own runner and retrieve a PNG artifact |
| [Next.js action](examples/nextjs-invoice/app/actions.ts) | Trigger an invoice using a type-only task import |
| [Integration recipes](examples/integrations/README.md) | Submit webhook jobs, batch email work and review generated drafts |
| [Live tour tasks](packages/local/examples/tour.ts) | Read the exact jobs that run in the starter |
| [Website and docs](apps/website/README.md) | Run `npm run site:dev` to view the English and Chinese guides |
| [Contributing](CONTRIBUTING.md) | Build, test and prepare a change |

[MIT license](LICENSE) · [Changelog](CHANGELOG.md) · [Roadmap](ROADMAP.md) · [Release checklist](docs/releasing.md) · [Preview verification](docs/preview-checks.md)
