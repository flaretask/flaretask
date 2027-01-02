# Welcome to FlareTask

When someone clicks **Generate report**, **Summarize with AI** or **Send emails** in your app, doing that work inside a normal web request makes the page hang—or fail when your serverless route hits a 10–60 second timeout.

FlareTask lets your website hand that work off in milliseconds and respond right away. Cloudflare schedules your TypeScript tasks, runs them in parallel inside isolated containers, retries failures automatically, and gives you a built-in Dashboard to watch progress and logs. **No servers to manage.**

## How it works in 3 steps

| Step | What you do | What FlareTask handles |
| --- | --- | --- |
| **1. Write a task** | Export an async TypeScript function in `workers/` | Bundles your code, dependencies and Zod input checks |
| **2. Deploy once** | Run `npm run deploy` and approve in your browser | Sets up Workers, Containers, queues and storage on your Cloudflare account |
| **3. Call from your app** | Call `tasks.trigger(...)` from Next.js, Hono, Express or any Node.js server | Runs jobs in the background, retries transient errors and streams logs to your Dashboard |

## Try it on your computer in 60 seconds

You don't need a Cloudflare account, credit card or Docker to see FlareTask work. With [Node.js 24](https://nodejs.org/en/download) installed, run one line at a time (press Enter to accept defaults):

```sh
npm create flaretask@latest my-jobs
cd my-jobs
npm run dev
```

When you see **2.50** in the terminal, you just ran a real background task (`report.summary`) that averaged `2` and `3`. Open the Dashboard link in your terminal to inspect the input, output and logs, then press **Ctrl+C** when you're ready to stop.

> [!TIP]
> Want to try without installing anything first? Run live tasks right in your browser in the [interactive playground](/#playground).

## Choose how to organize your project

As soon as you're ready to connect FlareTask to your own website, you can pick either project layout:

| Layout | Best for | How it works |
| --- | --- | --- |
| **Separate `my-jobs` folder** *(easiest first step)* | Adding background jobs to an existing app in any framework | Keep tasks in `my-jobs` and deploy from there. Your website only installs `@flaretask/sdk` and triggers tasks by ID ([Call from your app](./connect)) |
| **Inside your app repo** *(shared TypeScript types)* | Next.js or full-stack TypeScript monorepos | Put a `workers/` folder right inside your Next.js repo and add `@flaretask/cli` so Server Actions and tasks share types in one repository ([Next.js guide](./nextjs)) |

## Where to go next

Follow the step-by-step path below, read the complete [Deploy guide & troubleshooting FAQ](./deploy-guide), jump straight to recipes like [calling external APIs with secrets](./secrets) and [scheduled Cron jobs](./schedules), or see how to [migrate an existing job from Trigger.dev](./trigger-dev).
