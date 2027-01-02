# FlareTask CLI

Use Node.js 24 (minimum 22.19.0) and npm. To try the local Dashboard in a new project, run `npm create flaretask@latest my-jobs`, change into `my-jobs` and run `npm run dev`. The [starter](https://flaretask.dev/docs/quickstart) includes a smaller CLI.

For the full command line in an existing project, install the SDK and CLI locally.

```sh
npm install @flaretask/sdk
npm install --save-dev @flaretask/cli
npm exec -- flaretask help
```

After exporting a [task](https://flaretask.dev/docs/tasks), run `npm exec -- flaretask dev --write-env .env.local` to start an embedded local control plane + Dashboard inside your existing app (with hot-reload on save and no Cloudflare account required), or run `npm exec -- flaretask doctor`, `scan` and `build` to inspect task discovery. You can also create a separate starter with `npm exec -- flaretask init my-jobs`.

## Run on Cloudflare

Preview your tasks with `npm exec -- flaretask deploy --dry-run`. Then run `npm exec -- flaretask deploy` (or add `--env staging` / `--shared` to share one Cloudflare control plane across environments or repos). Sign in if asked. Check the account, tasks and schedules before confirming. FlareTask uses your Cloudflare Workers Paid plan, Containers, R2 and workers.dev address. Usage can incur charges. You need neither a source checkout nor Docker.

After setup, `npm exec -- flaretask dashboard` opens the Dashboard. If you switch laptops or lose `.flaretask/.local-data/`, run `npm exec -- flaretask link` to auto-discover your existing Cloudflare deployment and issue a fresh API key without rotating signing secrets or breaking live keys.

To end a trial, stop sending work, wait for jobs to finish and back up any data you need. Run `npm exec -- flaretask remove` to review the account and confirm permanent deletion of this deployment.

For an existing environment or CI, set `TASK_PLATFORM_API_URL`, `TASK_PLATFORM_PROJECT_ID`, `TASK_PLATFORM_ENV` and `TASK_PLATFORM_API_KEY` on the server. This bypasses guided setup and confirmation. A newly created release becomes the default immediately. The [CLI reference](https://flaretask.dev/docs/cli) covers releases, runs, logs and secrets.
