# Project configuration and bundling

Use `task.config.ts` in your project root to declare task directories, additional files and external dependencies. Check the generated manifest before deploying to verify the actual execution settings.

## Minimal configuration

```ts
import { defineConfig } from "@flaretask/sdk"

export default defineConfig({
  dirs: ["./src/jobs", "./src/schedules"],
  build: {
    includeFiles: ["templates/receipt.html"],
    external: ["sharp"],
  },
})
```

This example assumes both directories and the template exist and that the build machine has `sharp` installed. Omit `build` if your project needs neither native modules nor extra files.

The CLI looks for `task.config.ts`, `.mts`, `.mjs`, `.js` and `.json` in that order and uses the first matching file. For scripts, it first looks for the default export and then a named `config` export. Loading a script runs its top-level code. Keep network requests and database operations out of that code.

## Fields and precedence

| Field | Behavior |
| --- | --- |
| `project` | Project ID in the manifest. `TASK_PLATFORM_PROJECT_ID` takes precedence |
| `dirs` | Task directories relative to the project root. Discovery prefers `workers`, then `src/trigger` |
| `build.includeFiles` | Explicit project files to copy with their relative paths intact. Globs are currently unsupported and missing files are skipped |
| `build.external` | Packages to import at runtime. The builder copies installed packages and resolvable dependencies into the dependency bundle |
| `runtime`, `machine`, `pool` | The builder prefers task metadata. SDK task definitions usually populate these fields even when you omit them |
| `maxDuration`, `retries.default`, `retries.enabledInDev` | The config loader accepts these fields, but the current builder does not apply them across all tasks |

Set the pool, timeout and retry policy directly on the [task definition](./tasks). Supported runtime labels are `node22-slim`, `node22-media` and `node22-browser`. Machine labels are `lite`, `basic` and `standard-1` through `standard-4`. The labels alone do not install browsers or media tools or resize your containers.

```ts
import { task } from "@flaretask/sdk"

export const renderReceipt = task({
  id: "receipt.render",
  pool: "self-hosted:render",
  maxDuration: "10m",
  retry: { maxAttempts: 2, initialDelayMs: 2000 },
  async run(input: { orderId: string }) {
    return { orderId: input.orderId }
  },
})
```

## Task discovery

The scanner walks `.ts`, `.tsx`, `.mts`, `.js` and `.mjs` files. It skips `node_modules`, `__tests__`, `.d.ts`, test files and spec files. Export the result of `task()`, `schemaTask()`, [`workflow()`](./workflows) or `schedules.task()` directly and use unique string literal IDs. Dynamically composed IDs and renamed factory functions may escape static discovery.

The scan follows local imports through relative paths and `paths` in `tsconfig.json`. Avoid `next/headers`, `next/cookies`, `next/navigation` and `next/cache` in task code. Extract the required data from the web request and pass it as task input.

## Inspect the build

```sh
flaretask scan
flaretask build --out ./build-preview
```

- `manifest.json` lists tasks, queues, timeouts, retries, schedules and bundle digests. Check each task's `pool`, `timeoutSec` and `retry`.
- `code-stage/entry.mjs` is the Node.js 22 ESM entry point. Extra files appear alongside it at their original relative paths.
- `deps-stage/node_modules` contains external dependencies. Check `deps-meta.json` for copied packages, including optional dependencies.
- `code-*.tar.gz` and `deps-*.tar.gz` use FlareTask's gzip-compressed archive format. Inspect the staging directories to see individual files.

Use a fresh output directory for each build to keep stale files out of the archives. A child process imports the entry point and reads task metadata with a 30-second timeout. The check does not execute task bodies.

## Cache keys and native dependencies

`codeHash` covers discovered source, configuration and existing extra files. `depsHash` uses the Node.js major version and the first matching file in the project root, in order of precedence from `pnpm-lock.yaml` to `package-lock.json`, `yarn.lock`, `bun.lockb` and `package.json`. The two hashes form `taskContentHash`. When the workspace lockfile lives outside the task project, check that dependency changes affect the hash.

The current builder puts the same dependency archive in the `linux/amd64` and `linux/arm64` entries. For native modules such as `sharp`, install and build on a machine matching the target CPU, OS and libc, then exercise the module on the target runner. If each architecture needs a different binary, build separately and restrict the execution pools. The two manifest entries alone provide no compatibility guarantee.
