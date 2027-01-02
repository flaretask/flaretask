# Project configuration (`task.config.ts`)

Most projects don’t need a config file at all—by default, FlareTask automatically discovers every task exported inside `workers/` (or `src/trigger/` if `workers/` doesn’t exist).

Add an optional **`task.config.ts`** at your project root whenever you want to:
- Store tasks in custom folders (like `./src/jobs` inside a Next.js app),
- Set **project-wide defaults** for `maxDuration`, `retries`, `machine` or `pool` across all tasks, or
- Bundle extra template/font files (`includeFiles`) and native Node.js packages (`external`, like `sharp`).

## 1. Example `task.config.ts`

```ts
import { defineConfig } from "@flaretask/sdk"

export default defineConfig({
  // Where to scan for task(), schemaTask(), workflow() and schedules.task()
  dirs: ["./src/jobs", "./src/schedules"],

  // Project-wide defaults applied to any task that doesn't override them
  runtime: "auto", // I/O tasks -> Cloudflare Workers ($0 I/O wait); native/heavy -> Containers
  containerRuntime: "node24-slim",
  maxDuration: "10m",
  machine: "basic",
  retries: {
    default: {
      maxAttempts: 3,
      initialDelayMs: 2000,
    },
  },

  // Optional: only needed if tasks read static local files or native C++ add-ons
  build: {
    includeFiles: ["templates/invoice.html"],
    external: ["sharp"],
  },
})
```

*(Omit `build` entirely if your tasks use pure JavaScript/TypeScript npm packages—esbuild bundles those automatically!)*

## 2. All configuration fields & precedence

Individual settings written directly on a [`task({ ... })`](./tasks) always win over `task.config.ts` defaults:

| Field | Default & behavior |
| --- | --- |
| `dirs` | Array of folders relative to your project root. When omitted, FlareTask checks `./workers`, then `./src/trigger` |
| `maxDuration` | Project-wide default attempt timeout (e.g. `"5m"`, `"15m"`). Overridden by `maxDuration` on an individual task |
| `retries.default` | Project-wide default retry policy (`maxAttempts`, `backoff`, `initialDelayMs`, `factor`, `maxDelayMs`, `randomize`) |
| `machine` | Default memory/concurrency tier (`"io"` for 16x I/O multiplexing per container, `"lite"`, `"basic"` *(default)*, or `"standard-1"`..`"standard-4"`), configuring worker V8 heap limits |
| `pool` | Default execution pool (`"cloudflare"` by default, or `"self-hosted:<name>"`) |
| `runtime` | Default execution engine: `"auto"` *(automatically routes pure I/O tasks to Cloudflare Workers and native/heavy/`>15m` tasks to Containers)*, `"worker"` *(force Cloudflare Workers V8 Isolate)*, or `"node24-slim"` / `"node22-slim"` *(Cloudflare Containers)* |
| `containerRuntime` | Container runtime used when `runtime: "auto"` routes a heavy or native task to a Container (defaults to `"node24-slim"`) |
| `project` | Optional project ID label in `manifest.json` (`TASK_PLATFORM_PROJECT_ID` overrides when set) |
| `build.includeFiles` | Exact relative file paths copied alongside your bundled code (globs are not expanded; missing paths are skipped) |
| `build.external` | Packages kept unbundled and copied into `node_modules` inside the dependency archive at runtime |

## 3. How task discovery works

When you run `npm run deploy` (or `npx flaretask scan`), the scanner walks `.ts`, `.tsx`, `.mts`, `.js` and `.mjs` files inside your configured `dirs` (automatically skipping `node_modules`, `__tests__`, `*.test.*`, `*.spec.*` and `*.d.ts`) and resolves TypeScript `tsconfig.json` `extends`, `baseUrl`, `paths` aliases, and monorepo workspace packages automatically.

Keep three simple rules in mind so every task is discovered cleanly:
1. **Export tasks directly at the top level** (`export const sendMail = task({ id: "mail.send", ... })`) using a plain string literal `id`.
2. **Don’t import Next.js request-only modules** (`next/headers`, `next/cookies`, `next/navigation`, `next/cache`) inside task files or shared helpers imported by tasks—the scanner catches these early and tells you which import to decouple.
3. **Keep top-level module code side-effect-free.** Both `task.config.ts` and your bundled task entry point are imported in a child process during `flaretask build` to verify metadata (without running `run()`). Put database queries and network calls inside `run()`.

## 4. Native packages (`build.external`) & previewing builds

Pure JS/TS packages (like `zod`, `openai`, `resend`, `drizzle-orm`) need zero configuration—esbuild bundles them right into your code archive.

Only list a package in `build.external` when it loads **native binaries or dynamic runtime files** (such as `sharp` or `@resvg/resvg-js`). You can inspect the exact output archives anytime before deploying:

```sh
npx flaretask scan
npx flaretask build --out ./build-preview
```

> [!NOTE] Native packages, pnpm & cross-OS Linux builds
> Cloudflare Containers run on **Linux (`linux/amd64`)**. FlareTask automatically detects `.node` native addons, traces transitive packages across both npm and **pnpm `.pnpm` stores**, and hashes exact esbuild `metafile` inputs so edits in shared monorepo libraries always trigger a fresh release. When deploying from Windows or macOS with packages like `sharp`, FlareTask automatically stages and caches the matching Linux optional dependency packages into `.flaretask/cache/linux-deps` before uploading standard POSIX `.tar.gz` archives (automatically switching to R2 Multipart Upload for bundles above `16 MiB`, up to `512 MiB`).
