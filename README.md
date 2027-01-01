<p align="center"><img src="docs/assets/flaretask.svg" width="60" height="65" alt="" /></p>
<h1 align="center">FlareTask</h1>
<p align="center">
  <a href="https://github.com/flaretask/flaretask/actions/workflows/ci.yml"><img src="https://github.com/flaretask/flaretask/actions/workflows/ci.yml/badge.svg?branch=main" alt="Test FlareTask" /></a>
  <a href="https://www.npmjs.com/package/create-flaretask"><img src="https://img.shields.io/npm/v/create-flaretask?label=npm" alt="create-flaretask on npm" /></a>
  <a href="https://github.com/flaretask/flaretask/releases/tag/v0.2.0"><img src="https://img.shields.io/badge/Developer_Preview-v0.2.0-ff602c" alt="Developer Preview 0.2.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-347d65" alt="MIT license" /></a>
</p>

**Run TypeScript background jobs and durable workflows on your own Cloudflare account.** Your app submits a job and gets a run ID. FlareTask schedules the work, handles retries and shows the result in a live Dashboard.

Use Cloudflare Containers for execution, or connect your own machines for workloads that need a particular browser, GPU or network. The scheduler stays on Cloudflare in both modes.

[Website](https://flaretask.dev) · [Quickstart](https://flaretask.dev/docs/quickstart) · [Examples](https://github.com/flaretask/examples) · [Discussions](https://github.com/flaretask/flaretask/discussions) · [Architecture](docs/architecture.md) · [Deploy to Cloudflare](docs/cloud-deployment.md) · [Move from Trigger.dev](apps/website/content/en/trigger-dev.md) · [中文文档](apps/website/content/zh/overview.md)

## Run your first job

Use **Node.js 24** (minimum 22.19.0) and npm. Accept the default **tour** template to try the local Dashboard, jobs and workflows. No Cloudflare account, API key or Docker required.

```sh
npm create flaretask@latest my-jobs
cd my-jobs
npm run dev
```

The [project generator](https://www.npmjs.com/package/create-flaretask) creates a new folder and installs its dependencies. Your terminal prints a private Dashboard link. Open **report.summary** and look for `{"count":2,"mean":"2.50"}`.

**[Try a live task in your browser](https://flaretask.dev/#playground)** to run a report, schedule a delayed job or watch a retry without installing anything. Use sample data only in this [shared Cloudflare playground](apps/playground/README.md).

<details>
<summary>Start from a ZIP or a Git checkout</summary>

[Download the starter ZIP](https://flaretask.dev/flaretask-starter.zip), extract it and open the `flaretask-starter` folder. Run `npm install` and then `npm run dev`.

Alternatively, build the starter from source and create a project next to the checkout.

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

### Check your result

1. In `trigger.ts`, change `[2, 3]` to `[4, 8]` and save. Watch the new run return `6.00`. Watch mode republishes and submits on save, so use test inputs and only run code you trust.
2. Open the original run and choose **Rerun**. It creates a separate run with the original input. Edit the JSON to try different numbers. A rerun can repeat external effects.
3. Press Ctrl+C and try `npm run tour`. Follow parallel jobs, recovery after a failed attempt, cancellation, and an approval that frees its execution slot while it waits.

For a bigger queue, try `npm run tour -- --jobs 100`. The jobs calculate thumbnail dimensions with a concurrency limit of four. `npm run reset` archives local history under `.flaretask/`. It leaves the remote deployment alone.

![FlareTask Dashboard with seven sample runs and a report waiting for approval](docs/assets/dashboard.png)

*Dashboard with sample data. The run list and approval drawer are shown side by side.*

## Add FlareTask to an existing app

Install the [SDK](https://www.npmjs.com/package/@flaretask/sdk) in the server project that submits jobs. Add the [full CLI](https://www.npmjs.com/package/@flaretask/cli) where you build and deploy tasks.

```sh
npm install @flaretask/sdk
npm install --save-dev @flaretask/cli
npm exec -- flaretask help
```

Export a task from `workers/` or `src/trigger/`, then run `npm exec -- flaretask doctor` to check discovery. See [task configuration](https://flaretask.dev/docs/config) and the [CLI reference](https://flaretask.dev/docs/cli). Projects created with `npm create` already include the SDK, local runtime and a smaller CLI for the starter scripts.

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

## Write a task

Add `workers/greet.ts` in the starter:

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

## Deploy on Cloudflare

Infrastructure setup runs from the [source checkout](https://github.com/flaretask/flaretask), separate from the generated task project. Start with a read-only preview in the repository root.

```sh
npm ci
npm run build
npm run cloud -- plan --name my-jobs
npm run cloud -- doctor --name my-jobs
```

[Follow the setup guide](docs/cloud-deployment.md) to pin an account, save the plan, provision resources, run a managed smoke test and rotate credentials. Cloud changes require explicit confirmation and may incur charges. Retain the deployment record for upgrades and cleanup.

When the control plane is ready, supply the four `TASK_PLATFORM_*` values from its project credentials in your server environment. Remove the tour examples before publishing real work. In the starter, `npm run deploy` saves a release ID and `npm run trigger` pins the run to that release. The environment default stays in place. The full CLI sets a new release as the default when it creates one. See [deployment and rollback](apps/website/content/en/deployment.md).

**Deployment scope** · Developer preview for one trusted team per installation. Child processes can access host resources. Keep untrusted workloads separate. Read [security boundaries](SECURITY.md) and [release readiness](ROADMAP.md) before production use.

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
