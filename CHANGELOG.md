# Changelog

## 0.4.0 · 2027-01-02

- **Cloudflare Dual-Engine (`runtime: "auto"` / `"worker"`)**: Per-task `esbuild` subgraph static analysis automatically routes pure I/O tasks (≤15m, fetch/API/AI/webhooks) into a native Companion Cloudflare Worker (`{worker}-exec`) over private bidirectional Service Bindings (`WORKER_EXECUTOR` ↔ `CONTROL_PLANE`) with `$0` wall-clock I/O wait, while automatically routing native addons (`sharp`, `.node`), `node:child_process`, heavy compute, or `>15m` tasks to Cloudflare Containers (`containerRuntime: "node24-slim"`). Includes automatic Container fallback for pinned older releases and fail-fast checks for explicit `runtime: "worker"`.
- **Native Worker V8 Isolate Executor (`createWorkerExecutorHandler`)**: Full feature parity for Worker-routed tasks including `FLARETASK_WORKER_SHA256` verification, `AsyncLocalStorage`-scoped per-run `process.env` secret isolation, R2 NDJSON logs, `>128 KiB` R2 Claim-Check outputs, heartbeats/cancel, lifecycle hooks, and durable `workflow()` execution.
- **Cost & Stability Controls**:
  - **Adaptive Idle Sleep (`ADAPTIVE_IDLE_SLEEP_SEC=10`)**: Idle Containers sleep after 10 seconds when no backlog is queued and stay warm for 60 seconds under continuous traffic.
  - **`lite` machine tier**: Lightweight `1/16 vCPU, 256 MiB` container profile for small Node.js/native jobs.
  - **`ctx.continueAsNew(nextInput, { delay? })`**: Atomic workflow run chaining across both Worker and Container engines so long-running loops stay fast and bounded in history.
  - **Schedule Circuit Breaker & `environments` filter**: Auto-pause schedules after `circuitBreaker.maxConsecutiveFailures` (`POST /v1/schedules/:id/resume` to re-enable) and activate schedules only in matching `environments`.
- **Guided Cloud Deploy & Cleanup Hardening**: Guided deploy preserves `runtime: "auto"`/`"worker"` while using managed Node.js 24 as `containerRuntime`; added propagation retry to `/healthz` checks on brand-new `workers.dev` routes and `?force=true` circular Service Binding teardown on `npm run remove`.
- **Updated Website & Bilingual Docs**: Documented Dual-Engine routing, Adaptive Idle Sleep, `lite` tier, `ctx.continueAsNew()`, and Schedule Circuit Breaker across the homepage, 5-Min Guide, and English/Chinese documentation.

## 0.3.2 · 2027-01-02

- **Clean npm-first scaffolding by default**: `npm create flaretask@latest my-jobs` now generates a standard npm project (`@flaretask/sdk`, `@flaretask/cli`, `@flaretask/local`, `zod`) with your chosen directory name in `package.json` instead of vendoring `packages/*/dist` directories. Use `--vendored` only if you want self-contained local packages like the offline Starter ZIP.
- **Fixed npm starter local dev & trigger**: `flaretask deploy` persists `.flaretask/local-release.json` during local sessions, and `@flaretask/cli/example` exports `runExample` so `npm run dev`, `npm run demo`, `npm run tour`, and `npm run trigger` work seamlessly with friendly pre-deploy guidance.
- **Zero-config CLI target discovery & readable logs**: `flaretask runs list`, `flaretask logs`, and `flaretask trigger` automatically detect active local `npx flaretask dev` sessions (including non-default ports) and project `.env.local` / `.env` files. `flaretask logs` unwraps nested structured JSON logs automatically, and interactive terminals display clean tables/lines (`--json` for raw JSON).
- **Updated Next.js & CLI guides**: Explicitly list `zod` in existing-project install commands for pnpm/Yarn PnP compatibility and document the `ws` `overrides` note for `npm audit`.

## 0.3.1 · 2027-01-02

- Guided `npm run deploy` provisions a complete, Docker-free Cloudflare deployment using managed Node.js 24 containers (4 parallel container slots by default, configurable via `--cap`), verifies execution with a harmless cloud calculation, and activates your tasks.
- Add `npx flaretask link` for zero-downtime deployment recovery on new laptops without rotating `JWT_SIGNING_SECRET`, plus `--env <name>` multi-environment isolation and `--shared` multi-project control-plane sharing, and independent `VAULT_ENCRYPTION_SECRET` with `POST /v1/secrets/reencrypt`.
- Add `npm run dashboard`, `npm run env` (`--write .env.local`), and `npm run remove` (cleaning up verified release bundles, run logs, large payloads and artifacts across paginated R2 buckets). CLI commands (`trigger`, `runs`, `logs`, `secrets`) automatically discover guided deployments and local dev sessions.
- Embedded `npx flaretask dev` (`--write-env .env.local`, persistent local dev key, hot-reload without auto-triggering) now works directly inside any existing Next.js, Hono or Express repo without `trigger.ts`; added `runs.retrieveOutput()` for automatic `>128 KiB` R2 output hydration and `create-flaretask --use-npm`.
- Standard POSIX `.tar.gz` + GNU `@LongLink` archives, `tsconfig extends`/`paths` & monorepo workspace discovery, `esbuild` `metafile` ground-truth hashing, pnpm `.pnpm` transitive dependency tracing, automatic `.node` addon detection with cross-OS Linux caching (`.flaretask/cache/linux-deps`), and 512 MiB R2 Multipart Uploads.
- Dual-track execution with `machine: "io"` / `pool: "worker"` (16 concurrent I/O jobs per container), event-driven fair capacity wakeup in `ManagedCapacityDO`, cross-platform process-tree kill, LRU bundle cache pruning, hardened Docker sandbox mode in `flaretask-agent`, and RFC 6455 `Sec-WebSocket-Protocol` runner authentication.
- Control-plane scalability & observability: indexed throttled D1 archive retention GC (`0003_arch_upgrades.sql`), single-RPC event-driven `/wait`, 2,500-chunk parallel paginated logs with `?cursor=` delta streaming, Day 8–30 archived `output` preservation, multi-shard Cron/idempotency consistency, HMAC-SHA256 signed DLQ alert webhooks (`/v1/webhooks`), and a unified strictly typed compiled `attempt-bootstrap` executor.
- Project-wide execution defaults in `task.config.ts` (`runtime`, `machine`, `pool`, `maxDuration`, `retries`), `requiredCaps` runner filtering, `catchError({ retryAt })`, automatic `myTask.trigger()` `concurrency.key` derivation, live log streaming with timeout/cancel preservation, >128 KiB `ctx.step.run()` R2 offloading, and `@flaretask/sdk` / `@flaretask/protocol` Node.js 20+ compatibility.

## 0.2.1 · 2027-01-01

- The project generator, CLI and local launcher now check Node.js before creating files or starting Miniflare. Unsupported versions show the current version and how to switch to Node.js 24. The minimum remains 22.19.0.
- New projects include an `.nvmrc` for Node.js 24. If you already created a project with 0.2.0, switch to Node.js 24 in that directory and run `npm run dev` again. Keep your existing files.

## [0.2.0 · Developer Preview](https://github.com/flaretask/flaretask/releases/tag/v0.2.0) · 2027-01-01

- Run a complete local project with a Worker, scheduler, Dashboard, emulated storage and a Node executor. The website download and project generator share one template.
- Discover typed tasks and durable workflows in the packaged SDK. The tour covers concurrent jobs, retries, cancellation and event-driven approval.
- Replay a run using the original input and release, or supply changes. Follow the link back to the source run and inspect execution attempts.
- Plan an isolated Cloudflare deployment, check readiness, manage credentials and review upgrades and destruction. Live provisioning is still a preview.
- Publish all seven packages on npm. Start a project with `npm create flaretask@latest my-jobs` or add the [SDK](https://www.npmjs.com/package/@flaretask/sdk) and [CLI](https://www.npmjs.com/package/@flaretask/cli) to an existing project.
- Include English and Chinese guides, a Trigger.dev migration walkthrough and offline integration examples.

### Upgrade notes

The production template disables development helpers. Use explicit remote connection settings. The self-hosted agent command is now `flaretask-agent start` or `node apps/self-hosted-agent/dist/cli.js`. Importing the library no longer starts a runner. The SQL scheduler adds a nullable replay source field for existing runs. Read [managed scheduling](docs/managed-containers.md) before migrating an older Container application.
