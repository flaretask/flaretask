# Create FlareTask

Create a local TypeScript project with the SDK, a scheduler and a Dashboard. Use Node.js 24 (minimum 22.19.0) and npm. No Cloudflare account or Docker required.

```sh
npm create flaretask@latest my-jobs
cd my-jobs
npm run dev
```

Open the printed Dashboard link and find the mean of `2.50`. Change the numbers in `trigger.ts` to `[4, 8]` and save. The next run should return `6.00`.

## Run on Cloudflare

Press Ctrl+C. In the same folder, run `npm run deploy`. Sign in if asked and check the account, tasks and possible charges before typing **y**. This uses Cloudflare Workers Paid, Containers, R2 and a workers.dev address. You can preview the task list for free with `npm run deploy -- --dry-run`.

Once you see **Your tasks are live**, run `npm run trigger` to see the answer. Use `npm run dashboard` to see the run in your browser. Keep a private backup of `.flaretask/.local-data`. Older starters without the dashboard command need a [guided deployment upgrade](https://flaretask.dev/docs/troubleshooting).

To end a trial, stop sending work, wait for jobs to finish and back up any data you need. Run `npm run remove` in the same folder to review the target and confirm permanent deletion of this cloud deployment.

For a single TypeScript job, use `npm create flaretask@latest my-job -- --template basic`. New projects install `@flaretask/*` cleanly from npm by default; add `--vendored` only if you want self-contained local `packages/` directories like the offline starter ZIP. Pass generator options after `--`. Use `--yes` to accept defaults and `--no-install` to install later. Existing directories are never overwritten.

If `node -v` shows a version below 22.19.0, switch to Node.js 24. With nvm, run `nvm install 24` and `nvm use 24`. For an existing 0.2.0 project, run `npm run dev` in the original folder after switching.

[Quickstart](https://flaretask.dev/docs/quickstart) · [SDK](https://www.npmjs.com/package/@flaretask/sdk) · [Full CLI](https://www.npmjs.com/package/@flaretask/cli)
