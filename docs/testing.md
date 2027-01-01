# FlareTask test coverage

Run the following from the repository root with Node.js 24 (minimum 22.19.0). The integration tests execute on the local machine and use temporary storage. The dashboard browser case needs Chrome or Chromium. Set `CHROME_PATH` when it is installed outside the standard locations. A skipped browser test leaves the dashboard flow unverified.

```sh
npm ci
npm run build
npm run typecheck
npm run test:first-run
npm run test:packages
npm test
npm test -- --sequence.shuffle --sequence.seed=27182
npm test -- --sequence.shuffle --sequence.seed=519
```

The suite includes parameterized validation cases. Test counts do not measure line or branch coverage. Many components run in separate workerd instances or child processes.

## What the suite checks

| Area | Automated checks | Test files |
| --- | --- | --- |
| SDK and protocol | Duration parsing, invalid options before submission, abort propagation, deadlines during polling and downloads, typed HTTP errors, run identity, repeated cursors, scanner and manifest invariants | [SDK boundaries](../tests/sdk-boundaries.test.ts), [protocol and scanner](../tests/01-protocol-and-scanner.test.ts) |
| Scheduling and dispatch | Concurrent duplicate triggers, release readiness and failure, mixed ACK and heartbeat timing, retry ceilings, cancellation races, stale results, first-write checkpoints, stale capacity reports and malformed WebSocket frames | [Scheduler boundaries](../tests/scheduler-boundaries.test.ts), [control plane](../tests/03-control-plane-e2e.test.ts) |
| Persistence and delivery | Out-of-order and duplicate messages, equal timestamps, preserved creation time, upgrade of old SQLite tables, 501 waiting runs, retention through a longer idempotency window, outbox replay and cleanup after an injected send failure | [Scheduler storage](../tests/scheduler-storage.test.ts), [schema upgrade](../tests/06-scheduler-upgrade.test.ts), [scheduler boundaries](../tests/scheduler-boundaries.test.ts) |
| Cron | Invalid segments, year changes, Sunday aliases, both sides of daylight saving changes, a 45-minute offset, February 29 across 2100, missing tasks and duplicate schedule IDs | [Cron boundaries](../tests/cron-boundaries.test.ts) |
| Gateway and identity | API key permissions, token expiry and scope, cross-project and cross-environment access, runner revocation, malformed requests, release conflicts, invalid schedule publication, parent and child access, object references | [Gateway](../tests/api-boundaries.test.ts), [runner authentication](../tests/runner-auth.test.ts) |
| Runtime | Process isolation, cancellation before boot, lease loss, forced termination, rejected checkpoints, corrupt cache entries, large outputs, lost completion responses, stream flushing and process exit | [Runtime boundaries](../tests/runtime-boundaries.test.ts), [supervisor](../tests/02-runtime-supervisor.test.ts) |
| Product flows | Managed and self-hosted execution, CLI deployment, schedules, rollback, dead-letter replay, external dependencies, 12-run burst, named queues, nested tasks, secrets and hooks | [Product](../tests/04-full-product-e2e.test.ts), [SDK integration](../tests/05-sdk-dx-and-migration.test.ts) |
| Durable workflows | Typed tasks and approvals, deterministic replay, child failure and cancellation, single-slot queues, cold restart, version pinning, timeout recovery, early and duplicate events, targeted decisions, stale leases, lost callbacks, CLI discovery and runner compatibility | [Workflow SDK](../tests/workflow-sdk.test.ts), [executors](../tests/workflow-executors.test.ts), [workflow integration](../tests/workflow-e2e.test.ts) |
| Dashboard | Login failure, language preference, task submission, untrusted log display, credential masking, cancellation, approval and rejection with a specific wait key, mobile layout and logout | [Console](../tests/console-dashboard.test.ts) |

The general integration harness uses local Miniflare D1, R2, Queues and SQLite Durable Objects. The dedicated gateway and runner authorization suites disable the local runner bypass. The storage fixture uses real workerd SQLite with manual alarm calls and an injected queue sender. The SDK integration fixture represents example workloads and does not run a third-party application.

After building the workspace, run `npm run test:workflows` to type-check and run the workflow suite and its scheduler, storage, API and dashboard tests. Short waits exercise real alarms. Long waits check the stored deadline, cancellation and forced alarm delivery without waiting days. The restart fixture restarts local workerd with the same isolated storage.

## Website and starter

```sh
npm run site:pack
npm run site:dev
```

With the local site running on port 8790, run `npm -w @flaretask/website run test:ui` from another terminal. The browser checks English and Chinese pages at two viewport sizes and covers search, navigation, language switching, copy, the playground, downloads and missing routes. Playwright intercepts playground requests for these tests. The packaging command checks internal links and generated files and runs Wrangler in dry-run mode.

To check the **published starter**, use a fresh directory outside the repository with no local FlareTask dependencies.

```sh
npm create --yes flaretask@latest my-jobs -- --yes
cd my-jobs
npm run typecheck
npm run demo
npm run tour -- --once
```

Expect a `report.summary` mean of `2.50` and a completed approval. To check the website ZIP, extract `apps/website/dist/flaretask-starter.zip`, run `npm install` in `flaretask-starter` and repeat the three `npm run` commands. In either project, `npm run scan` lists `report.summary` and the tour tasks. `npm run build` creates separate code and dependency archives.

Check the **published packages** in a second, empty directory. The generated project uses bundled packages, so a successful starter alone does not verify the full CLI. Install the CLI, SDK and local runtime together with the [local runtime override](../packages/local/README.md). The CLI pulls in the other four packages.

```sh
npm init -y
npm pkg set overrides.ws=8.23.4
npm install @flaretask/sdk @flaretask/cli @flaretask/local
npm exec -- flaretask doctor --cwd ../my-jobs
npm exec -- flaretask build --cwd ../my-jobs
npm exec -- flaretask dev --cwd ../my-jobs --once
```

These commands assume the second folder is a sibling of `my-jobs`. Verify that all seven versions and integrity values in `package-lock.json` match the reviewed [release manifest](releasing.md#check-the-candidate-locally). The last command should print the same mean of `2.50`.

## Remaining release checks

- Use the [isolated deployment guide](cloud-deployment.md) for explicit cloud checks. Local emulation cannot establish production timing, billing or quota behavior. A cloud smoke run publishes a release and creates resources in the target account. Never reuse a production deployment for these checks.

## What a new developer receives

`npm run test:first-run` compares the website ZIP and the scaffold archive, installs the actual ZIP in a fresh temporary directory, and checks the CLI, SDK and local runtime. It verifies the first result, runs the interactive examples without prompts, replays an input, saves a different input and expects a new result, reopens the session, then checks reset and remote isolation.

`npm run test:packages` packs every public workspace, installs the tarballs together outside the repository, imports each entry point and exercises both templates. It writes verified candidates under `dist/npm/<version>/`. The candidate check does not publish anything.

From a generated tour project, use `npm run tour -- --once --jobs 100`, then increase to 1000 or 10000. This submits batches of up to 100 across a queue limited to four active runs. It measures completion, not maximum concurrent container capacity. For soak tests, record the duration, iteration, OS, Node and workerd versions, failures, latency percentiles and peak memory. Keep 24–72 hour tests and cloud cost validation separate from every-commit checks.

### Delayed admission and deduplication

Run `npm run test:load -- 10000 8` after building the workspace. Eight local clients submit 10,000 distinct jobs with a 24-hour delay to one project. The script verifies scheduled acknowledgments, distinct IDs and sample retries before discarding the local state. It prints p50, p95 and p99 API latency in milliseconds. This check does not run the task bodies. Use the starter tour to exercise real Node child processes.

### Sustained local execution

Run `npm run test:soak -- 60 2` for a short check. The first argument is the test duration in seconds and the second is the pause between batches. The test keeps one Worker and one Supervisor running. Each batch submits four invoice jobs, checks their totals and uploaded artifact IDs, and reports the slowest batch so far and the parent Node process RSS. The memory figure excludes workerd and task child processes. Run `npm run test:soak -- 86400 5` on a dedicated machine for 24 hours, or use 259200 for 72 hours. Monitor free disk space, OS memory and CPU separately. The test creates local artifacts and discards its temporary data after shutdown. Do not count a short smoke test as a completed soak.

## Additional production checks

- Exercise rolling restarts during execution, prolonged network loss and reconnection, region failover, broker outages and overlapping deployments. The current fixtures inject selected failures at controlled points.
- Measure sustained throughput, backlog drain, storage cost and memory behavior over hours. Queue and key concurrency limits apply per scheduler shard. Independently test any deployment that uses multiple shards.
- Exercise real Docker workloads, Linux and ARM64 native dependencies, operating-system memory pressure and the independent development CLI process protocol. The local runtime tests use processes and controlled failures.
- Check billing or other non-repeatable side effects using application-specific idempotency constraints. A retried task may have committed an external effect before losing its acknowledgment.
- Test the dashboard with a large changing dataset and run cross-browser accessibility checks. The current browser suite uses Chromium. Offset pagination can move while runs are inserted or updated.
