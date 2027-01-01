# Create FlareTask

Create a local TypeScript project with the SDK, a scheduler and a Dashboard. Use Node.js 24 (minimum 22.19.0) and npm. No Cloudflare account or Docker required.

```sh
npm create flaretask@latest my-jobs
cd my-jobs
npm run dev
```

Accept the default **tour** template for guided tasks and workflows. Open the printed Dashboard link and find the mean of `2.50`. Change the numbers in `trigger.ts` to `[4, 8]` and save. The next run should return `6.00`.

For a single TypeScript job, use `npm create flaretask@latest my-job -- --template basic`. Pass generator options after `--`. Use `--yes` to accept defaults and `--no-install` to install later. Existing directories are never overwritten.

[Quickstart](https://flaretask.dev/docs/quickstart) · [SDK](https://www.npmjs.com/package/@flaretask/sdk) · [Full CLI](https://www.npmjs.com/package/@flaretask/cli)
