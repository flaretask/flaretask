<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/flaretask-logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/flaretask-logo-light.svg" />
    <img src="docs/assets/flaretask-logo-light.svg" width="268" height="64" alt="FlareTask" />
  </picture>
</p>
<p align="center">
  <a href="https://github.com/flaretask/flaretask/actions/workflows/ci.yml"><img src="https://github.com/flaretask/flaretask/actions/workflows/ci.yml/badge.svg?branch=main" alt="Test FlareTask" /></a>
  <a href="https://www.npmjs.com/package/create-flaretask"><img src="https://img.shields.io/npm/v/create-flaretask?label=npm" alt="create-flaretask on npm" /></a>
  <a href="https://github.com/flaretask/flaretask/releases/tag/v0.4.0"><img src="https://img.shields.io/badge/Developer_Preview-v0.4.0-ff602c" alt="Developer Preview 0.4.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-347d65" alt="MIT license" /></a>
</p>

**You write the tasks. Cloudflare runs them.** Open-source TypeScript background jobs and durable workflows on your own Cloudflare account—Workers schedule and run I/O tasks ($0 wait), Containers run heavy & native Node.js jobs, and **no servers to manage**.

[Website](https://flaretask.dev) · [Quickstart](https://flaretask.dev/docs/quickstart) · [5-Min Guide](https://flaretask.dev/guide) · [Deploy to Cloudflare](apps/website/content/en/deploy.md) · [Examples](https://github.com/flaretask/examples) · [Discussions](https://github.com/flaretask/flaretask/discussions) · [中文文档](apps/website/content/zh/overview.md)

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

To call a deployed task from a Next.js, Hono, or Express app, [install the SDK on your server](apps/website/content/en/connect.md) (works on Node.js 20+ and Edge) and keep your project key private. Add the [full CLI](https://www.npmjs.com/package/@flaretask/cli) where you define and deploy tasks.

```sh
npm install @flaretask/sdk zod
npm install --save-dev @flaretask/cli
npx flaretask dev --write-env .env.local
```

Export tasks from `workers/` or `src/trigger/`, then run `npx flaretask deploy` to provision Cloudflare resources, `npx flaretask secrets sync --env-file .env.prod --pools cloudflare` to encrypt and upload runtime secrets, or `npx flaretask link` to reconnect an existing Cloudflare deployment from a new machine. See [task configuration](https://flaretask.dev/docs/config) and the [CLI reference](https://flaretask.dev/docs/cli).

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

## How a run travels (Dual-Engine)

Your app submits jobs independently. The scheduler coordinates queues, cron schedules (with optional circuit breakers and per-environment filters), retries, and durable workflows (`ctx.step`, `waitForApproval`, `ctx.continueAsNew`).

```mermaid
flowchart LR
  app["Your website or API"] -->|SDK| api
  subgraph cf["Your Cloudflare account"]
    api["Worker API + Dashboard"] --> scheduler["Scheduler · Durable Objects"]
    scheduler -->|"runtime: worker / auto (I/O)"| workerExec["Companion Worker · $0 I/O wait"]
    subgraph managed["Cloudflare Containers (Node.js 24)"]
      resize["Native addons (sharp)"]
      report["Heavy compute / >15m"]
    end
    scheduler -->|"lite / basic / io / standard"| resize
    scheduler --> report
    scheduler --- storage["D1 · R2 · Queues"]
    scheduler --> pool["Runner pool"]
  end
  pool <-->|outbound WSS| runner["Optional self-hosted agents"]
```

- **Cloudflare Dual-Engine (`runtime: "auto"`)**: Pure I/O tasks (≤15m, API/AI/webhooks) run directly inside a Companion [Cloudflare Worker](https://developers.cloudflare.com/workers/) over private Service Bindings with **$0 wall-clock I/O wait**, while native addons (`sharp`, `.node`), `child_process`, or long-running jobs run in [Cloudflare Containers](https://developers.cloudflare.com/containers/) (`lite` 1/16 vCPU up to `standard-4`, with **10s adaptive idle sleep**).
- **Unified Control Plane**: [Durable Objects](https://developers.cloudflare.com/durable-objects/) coordinate scheduling, retries, and workflow checkpoints; [D1](https://developers.cloudflare.com/d1/) indexes runs and stores AES-256-GCM encrypted runtime secrets; [R2](https://developers.cloudflare.com/r2/) stores bundles, logs, and >128 KB payloads; [Queues](https://developers.cloudflare.com/queues/) deliver status events.
- **Hybrid escape hatch**: [Connect your own servers](apps/website/content/en/runners.md) over outbound WSS (zero inbound ports) for GPUs, headless browsers, or private VPC databases—the Cloudflare scheduler and Dashboard stay unified.

### Limits & guarantees

| Dimension | Default / Limit | Behavior |
| --- | --- | --- |
| Delivery | At-least-once + `idempotencyKey` | Exponential backoff retries; deduplicate double-clicks or webhook replays |
| Inline input / output | 128 KB | Larger payloads auto-offload to R2 (Claim-Check); `runs.retrieveOutput()` hydrates transparently |
| Code + native deps bundle | 512 MiB | >16 MiB streams via R2 Multipart Upload; auto-fetches Linux prebuilts on macOS/Windows |
| Managed containers & sleep | 4 slots (`--cap N`) · 10s idle | `lite` (256 MiB) & `io` (16 concurrent jobs) tiers; idle VMs sleep to $0 compute |
| Retention & logs | 7d hot / 30d archive · 2,500 chunks | Full DO hot state for 7d, D1 archive days 8–30; `?cursor=` incremental log streaming |
| Node.js compatibility | SDK ≥ 20 / CLI ≥ 22.19 | Call tasks from Node 20/22/24 or Edge; local dev & CLI recommend Node 24 |

[Architecture](docs/architecture.md) · [How it works](apps/website/content/en/concepts.md) · [Releases and rollbacks](apps/website/content/en/deployment.md) · [Operator setup and recovery](docs/cloud-deployment.md)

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
