# FlareTask CLI

Use Node.js 24 (minimum 22.19.0) and npm. To try the local Dashboard in a new project, run `npm create flaretask@latest my-jobs`, change into `my-jobs` and run `npm run dev`. The [starter](https://flaretask.dev/docs/quickstart) includes a smaller CLI.

For the full command line in an existing project, install the SDK and CLI locally.

```sh
npm install @flaretask/sdk
npm install --save-dev @flaretask/cli
npm exec -- flaretask help
```

After exporting a [task](https://flaretask.dev/docs/tasks), run `npm exec -- flaretask doctor`, `npm exec -- flaretask scan` and `npm exec -- flaretask build` to check it before deployment. You can also create a separate starter with `npm exec -- flaretask init my-jobs`.

Set `TASK_PLATFORM_API_URL`, `TASK_PLATFORM_PROJECT_ID`, `TASK_PLATFORM_ENV` and `TASK_PLATFORM_API_KEY` in your server environment before a remote deployment. The [CLI reference](https://flaretask.dev/docs/cli) covers releases, runs, logs and secrets. Provisioning the Cloudflare control plane requires a [source checkout](https://github.com/flaretask/flaretask/blob/main/docs/cloud-deployment.md).
