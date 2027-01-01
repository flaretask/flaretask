# Deployments and rollbacks

Each release has a manifest. New runs can use the environment default or select a specific release. Retries stay on the release chosen when the run was created.

## Provision a Cloudflare environment from source

Skip this step if you already have a control plane. For a local trial, use [the starter](./quickstart). To provision Cloudflare resources, use the `cloud` script in the [source repository](https://github.com/flaretask/flaretask). Run `npm ci` and `npm run build` at the root, then preview a deployment with a unique name.

```sh
node scripts/cloud.mjs plan --name report-lab --cap 1
node scripts/cloud.mjs doctor --name report-lab
```

These checks run locally. Review the prerequisites in `docs/cloud-deployment.md` in the checkout. Setup uses Docker to build the execution image unless you supply a pinned image in the plan. Inject `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` through your environment. Save a plan once and check the selected account and resource names.

```sh
node scripts/cloud.mjs plan --name report-lab --cap 1 --save
node scripts/cloud.mjs doctor --name report-lab --remote
node scripts/cloud.mjs setup --name report-lab
```

The final command previews setup. Adding `--apply --confirm report-lab` creates cloud resources that may incur charges. Protect the private deployment record and credentials in `.local-data/cloud/report-lab/`. Use the generated project credentials for task deployment. Keep the Cloudflare token out of the application.

| Operation | Command to preview or inspect |
| --- | --- |
| Verify a deployed Worker and authenticated reads | `node scripts/cloud.mjs doctor --name report-lab --remote` |
| Review an upgrade | `node scripts/cloud.mjs upgrade --name report-lab` |
| Review removal | `node scripts/cloud.mjs destroy --name report-lab` |

An upgrade requires the same confirmation as setup. A destroy operation requires `--apply --confirm delete:report-lab` and permanently removes recorded resources. Back up data before removal. The bucket must be empty apart from the tracked Supervisor object. Keep the deployment record until cleanup is verified.

## Confirm the destination

Set `TASK_PLATFORM_API_URL`, `TASK_PLATFORM_API_KEY`, `TASK_PLATFORM_PROJECT_ID` and `TASK_PLATFORM_ENV` on the server or in CI. The API key determines the destination project and environment. Keep the manifest fields consistent with that key. Build only trusted source code.

In an existing app with the [full CLI](./cli) installed, run the following commands from the task project root. Publishing a new release can switch the environment default.

```sh
npm exec -- flaretask scan
npm exec -- flaretask build --out ./build-preview
npm exec -- flaretask deploy
```

In a [generated starter](./quickstart), `npm run deploy` uses the bundled CLI. It preserves the existing default release and does not activate new schedules.

After a local build, the full CLI looks up releases by `taskContentHash`. A `ready` match returns `reusedExisting: true` and skips uploads and the default switch. Otherwise, the CLI uploads the code and dependency archives. The control plane checks SHA-256, registers a `ready` release, sets it as the default and syncs schedules.

```sh
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/releases"
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/schedules"
```

Compare `defaultReleaseId` with `releaseId` from the deployment. To make a reused release the default again, use the rollback endpoint below. Check schedules and next fire times, then trigger a test task without external side effects.

## Select a release

| `releaseMode` | Behavior |
| --- | --- |
| `strict-with-grace` | Default. When the selected release exists but is still building or verifying, the run enters `waiting_release` for up to 120 seconds by default. Set `releaseWaitTimeoutSec` between 5 and 600 seconds |
| `strict` | Immediately returns `409 RELEASE_NOT_READY` when the selected release is pending |
| `latest` | Ignores the release ID and content hash and uses the current environment default |

The first two modes check `preferredReleaseId` before `taskContentHash`. An explicit ID that does not exist returns 404. A content hash with no match falls back to the environment default. Use an explicit release ID when an exact match is required.

```ts
import { TasksClient } from "@flaretask/sdk"

const client = new TasksClient({
  apiUrl: process.env.TASK_PLATFORM_API_URL!,
  apiKey: process.env.TASK_PLATFORM_API_KEY!,
  preferredReleaseId: process.env.TASK_PLATFORM_RELEASE_ID!,
  defaultReleaseMode: "strict",
})

const run = await client.trigger("receipt.render", { orderId: "order-42" })
console.log(run.runId, run.releaseId)
```

Set `TASK_PLATFORM_RELEASE_ID` before running this example. Release selection affects newly created runs. An unexpired idempotency key may return a previous run.

## Managed execution

For a task targeting `cloudflare`, the scheduler allocates a container slot. On cold start the container downloads `platform/supervisor/runtime-supervisor.mjs` from R2, starts the Node.js Supervisor and checks `/healthz` on port 8080. The Supervisor verifies and caches bundles, launches a separate child process per attempt, and sends heartbeats and results to the control plane.

Platform operators provision [Workers](https://developers.cloudflare.com/workers/), [D1](https://developers.cloudflare.com/d1/) with its migrations, [R2](https://developers.cloudflare.com/r2/), [Queues](https://developers.cloudflare.com/queues/), [Durable Objects](https://developers.cloudflare.com/durable-objects/) and [Containers](https://developers.cloudflare.com/containers/) separately. Set `CONTROL_PLANE_CALLBACK_URL` to an address reachable from the container. `flaretask deploy` publishes tasks only. Warm containers keep running their loaded Supervisor after the R2 object changes. Include a cold start when verifying an upgrade.

## Roll back the default

Find a `ready` release in the same environment through `GET /v1/releases` and set `TARGET_RELEASE_ID` to its ID.

```sh
curl -fsS -X POST -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/releases/$TARGET_RELEASE_ID/rollback"
```

A successful response includes `rolledBack` and `defaultReleaseId`. The control plane syncs the target release's schedules. Your application must handle any prior database writes or notifications that need compensation.

## Drain an old release

Confirm that the default, scheduled tasks and clients pinned to specific releases have all switched. Set `OLD_RELEASE_ID` to the release being retired.

```sh
curl -fsS -X POST -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/releases/$OLD_RELEASE_ID/drain"
```

The endpoint marks the release `draining` and returns its `activeRefCount`. New requests targeting it receive `410 RELEASE_DEPRECATED`. Existing runs can still need its archives. Draining does not delete R2 files, and rollback only accepts `ready` releases. Keep potential rollback targets available until your rollback window closes.
