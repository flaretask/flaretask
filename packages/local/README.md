# FlareTask local runtime

The [starter](https://flaretask.dev/docs/quickstart) includes the local runtime. Use Node.js 24 (minimum 22.19.0) on a platform supported by Miniflare.

```sh
npm create flaretask@latest my-jobs
cd my-jobs
npm run dev
```

This starts a local Worker, scheduler, catalog, R2 emulator, queue, Node supervisor and Dashboard. Stop with Ctrl+C. Run `npm run demo` to execute once, or `npm run tour` to try approval, retries and cancellation in the default template.

If startup fails in `undici` at `createZstdDecompress.bind`, check `node -v`. With nvm, run `nvm install 24`, then `nvm use 24` and `npm run dev` in the same project. To try Node.js 24 for one session in an installed starter, run `npx node@24 packages/local/dist/index.mjs dev`.

The standalone `@flaretask/local` command expects the starter's `workers/`, `trigger.ts` and `task.config.ts`. The starter and source repository pin `ws` to 8.23.4. To test the standalone runtime elsewhere, add `"overrides": { "ws": "8.23.4" }` to the project's root `package.json` before installing `@flaretask/local`. This replaces the older version pinned by Miniflare. Check the dependency tree with `npm ls ws`.

Local history is stored in .flaretask/local. Reset archives it without deleting any cloud resource. Dashboard links are private to your current session. Use only trusted code. Tasks can contact external services and run with your local user permissions.
