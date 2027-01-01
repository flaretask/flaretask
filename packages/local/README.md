# FlareTask local runtime

In a generated starter, run `npm run dev` to start a local Worker, scheduler, catalog, R2 emulator, queue, Node supervisor and Dashboard. Run `npm run demo` to execute once, or `npm run tour` to try approval, retries and cancellation. Requires Node 22.19+ and a platform supported by Miniflare.

The starter and source repository pin `ws` to 8.23.4. When testing the standalone local runtime tarball in another npm project, add `"overrides": { "ws": "8.23.4" }` to that project's root `package.json` before installing. This replaces the older version pinned by Miniflare. Check the resulting dependency tree with `npm ls ws`.

Local history is stored in .flaretask/local. Reset archives it without deleting any cloud resource. Dashboard links are private to your current session. Use only trusted code. Tasks can contact external services and run with your local user permissions.
