# Deploy FlareTask to your Cloudflare account

**First time here?** In a new starter with a `dashboard` script, run `npm run deploy` and follow the [guided deployment](../apps/website/content/en/deploy.md). It uses a Cloudflare-managed Node.js 24 image. No Docker or checkout is needed. Reuse the same folder for updates. A private backup of `.flaretask/.local-data/cloud/production/` holds your deployment and project keys.

This page covers manual installations and operator controls. In a guided starter, use `npm run cloud --` with the same management commands and `--name production`. For instance, `npm run cloud -- doctor --name production --remote` checks the deployment. For disposable trials, `npm run remove` verifies ownership before removing the deployment and its task archives. It asks for explicit confirmation and refuses unexpected files. The manual destroy operation below requires a separately emptied bucket.

## Manual installation from source

Run the lifecycle commands from the root of a trusted FlareTask source checkout. Each saved plan creates an independent production control plane and one project. The managed task runs in Cloudflare Containers. You need a deployment machine for setup and upgrades, with no always-on server of your own.

The [preview checks](preview-checks.md) cover a real deployment using a prebuilt image. The automated lifecycle tests use simulated Cloudflare responses, local SQLite and the real release builder. Verify your account with a disposable deployment and the managed smoke test before serving traffic. Cloudflare can bill for provisioning, builds, storage, execution and requests.

## Before you start

- Use Node.js 22.19 or newer and npm. Install the locked dependencies and build the workspace before providing cloud credentials.
- Choose a dedicated account or test account with Workers, a working `workers.dev` subdomain, SQLite-backed Durable Objects, Queues, D1, R2 and Cloudflare Containers enabled. Check quotas, billing and the availability of the registry first. The script leaves DNS, custom domains and account-wide settings alone.
- Use an account-scoped API token with read and write access for Worker scripts, deployments, secrets, Durable Object migrations, Queue producers and consumers, D1 databases and SQL, R2 buckets and objects, Containers applications and the managed registry. Include account and Workers subdomain read access. A successful preflight only proves the reads it performed. Actual provisioning may require additional account permissions.
- By default, run a local Docker engine capable of building Linux images and pulling `node:22-bookworm-slim`. Wrangler builds the repository's managed Node image in an isolated context and pushes deployment-specific tags. A prebuilt image is also supported below.
- Use a private working directory with restricted filesystem permissions. On Windows, restrict the directory ACL to the operator. Keep a secure backup of deployment state. Use one writer at a time, including in CI.

```bash
npm ci
npm run build
npm run cloud -- plan --name demo
npm run cloud -- doctor --name demo
```

These commands preview the resource names and build the Worker and Supervisor locally. The offline doctor also checks Durable Object exports and migrations and runs Wrangler in dry-run mode using an inert account and image reference. It does not check account access, Docker, capacity or remote services. An unsaved plan uses a fresh random suffix on each invocation.

## Save and inspect a plan

Set `CLOUDFLARE_ACCOUNT_ID` in the operator environment to the account's 32 lowercase hexadecimal characters. Never pass tokens on the command line. Save a plan once, then inspect the exact targets.

```bash
npm run cloud -- plan --name demo --cap 1 --save
npm run cloud -- plan --name demo
```

Use a 3–22 character lowercase name starting with a letter and ending in a letter or digit. Digits and single hyphens are allowed. The generated prefix includes a random 12-character suffix. The manifest at `.local-data/cloud/demo/manifest.json` records the account, resource names and lifecycle phase. The CLI refuses to replace an existing plan. To change the initial settings, choose a new name.

The default cap of one limits admission through FlareTask's managed capacity coordinator. Cloudflare quotas and billing still apply. The generated Wrangler configuration uses `scheduling_policy: "durable_object"` and by default the `node22_slim` named image. It omits the incompatible top-level `max_instances` setting.

To skip Docker, add `--image cloudflare/debian-trixie` when saving a plan. This selects the [Cloudflare-managed Node.js 24 image](https://developers.cloudflare.com/containers/guides/image-management/) without uploading registry tags. Verify any native dependencies against that runtime. The guided path selects this image automatically.

To reuse an operator-maintained image instead of building one, supply `--image` when saving the plan. Replace the placeholders with a digest-pinned image in the same account. It must support the Node 22 runtime and Supervisor bootstrap used by `apps/runtime-supervisor/Dockerfile.managed-node22`. The lifecycle CLI never deletes that image. Keep a tag pointing at the pinned digest for the lifetime of the deployment. During a live test, an untagged manifest was readable and passed image preparation, but a cold Container could not start it. A tagged copy of the same digest in the test repository ran successfully.

```bash
npm run cloud -- plan --name custom --save --image 'registry.cloudflare.com/<account-id>/<repository>@sha256:<digest>'
```

## Provision and verify

Inject `CLOUDFLARE_API_TOKEN` through a secret manager or your private shell. Keep the matching `CLOUDFLARE_ACCOUNT_ID` set for all remote operations. The default for mutation commands is an offline preview. Use `--apply` and the matching `--confirm` value to make changes.

```bash
npm run cloud -- doctor --name demo --remote
npm run cloud -- setup --name demo
npm run cloud -- setup --name demo --apply --confirm demo
npm run cloud -- doctor --name demo --remote
```

Setup creates D1, R2 and a Queue, applies the repository's D1 migrations, seeds a tenant, production project, environment and project key, then uploads and verifies the Supervisor in R2. It deploys a Worker with five SQLite-backed Durable Object classes, the Queue consumer, a managed Container application and a signing secret. The generated configuration uses production mode and no local authentication bypass. The public `workers.dev` URL serves the API and receives runtime callbacks. Protect project credentials accordingly.

The CLI records resource IDs, the bucket creation timestamp, the Supervisor digest and any generated registry tags. It refuses to adopt existing names, recreate a missing recorded resource or overwrite a changed Supervisor. A successful setup verifies `/healthz` and authenticated reads of releases and runs. Check actual task execution separately.

```bash
npm run cloud -- doctor --name demo --remote --smoke --apply --confirm demo
```

The smoke test publishes a non-default release with `flaretask.smoke`, triggers that exact version on the managed pool and waits up to two minutes for `21 × 2 = 42`. It writes real bundles, run records and logs. The default release remains unchanged. A client timeout can leave a running task. Inspect the printed run ID and Container logs before retrying.

If a cold start fails with `CONTAINER_IMAGE_NOT_FOUND` or `CONTAINER_START_FAILED`, check the registry tag, digest, Node entrypoint and Supervisor download first. The runtime may report only a generic startup failure. An `ACK_TIMEOUT` means the scheduler did not receive confirmation in time. Check the callback URL and run status before resubmitting work with side effects.

## Use the project key

Back up the whole `.local-data/cloud/demo/` directory after each change. Keep it out of source control, build artifacts, logs and public CI caches.

| Private file | Purpose |
| --- | --- |
| `manifest.json` | Ownership receipts, operation phase and current and previous key IDs |
| `worker-secrets.json` | Independent `JWT_SIGNING_SECRET` sent to the Worker on setup |
| `project.env` | Initial `TASK_PLATFORM_API_URL`, `TASK_PLATFORM_PROJECT_ID`, `TASK_PLATFORM_ENV` and `TASK_PLATFORM_API_KEY` |
| `<key-id>.env` | A replacement project credential file after rotation |

Only a SHA-256 hash of the project API key goes into D1. The project key grants `releases:read`, `releases:write`, `runs:read` and `runs:write`. Treat it as a privileged server credential. This key can rerun tasks with saved input. It cannot reveal the unmasked payload or administer the secrets vault. Only issue `runs:input:read` separately to a trusted operator with a need to see the input. Keep the Cloudflare management token and Worker signing secret out of task projects. Deploy trusted task code in a separate shell without Cloudflare credentials or conflicting `TASK_PLATFORM_*` variables. Existing shell variables take precedence over Node's env file.

```bash
node --env-file=.local-data/cloud/demo/project.env packages/cli/dist/index.js deploy --cwd path/to/your/project
```

## Rotate and revoke a project key

```bash
npm run cloud -- rotate-key --name demo --apply --confirm demo
npm run cloud -- plan --name demo
```

Rotation verifies the current key, creates a separate credential file, registers its hash and verifies authenticated reads with the replacement. Move every client to the newly printed file and confirm traffic works. The previous key stays active until you revoke it. Replace the example ID below with the previous key ID printed by the CLI.

```bash
npm run cloud -- revoke-key --name demo --apply --confirm 'revoke:<previous-key-id>'
```

Revocation checks the replacement and only affects the recorded previous key in this deployment's production project. Securely dispose of stale credential copies after verification. This procedure leaves the Worker signing secret and the Cloudflare API token unchanged.

## Upgrade and recover

Back up D1, R2 and private deployment state. Read the pending migrations and drain active work before an incompatible change. Build the new trusted checkout before restoring private state to the same relative path. Preserve the account, plan and credentials.

```bash
npm run cloud -- doctor --name demo --remote
npm run cloud -- upgrade --name demo --apply --confirm demo
npm run cloud -- doctor --name demo --remote --smoke --apply --confirm demo
```

Upgrade reuses the resource identities, applies pending D1 migrations, updates the Supervisor and redeploys the Worker and Container. It preserves the existing project and signing key. Warm instances can still run earlier code until restarted. These steps are not atomic. A Worker rollback alone cannot reverse schema or R2 changes.

| Symptom | Next action |
| --- | --- |
| Remote check or Wrangler failure | Check the selected account, token grants, subdomain, Container enablement, registry, Docker and limits. Raw responses and subprocess logs are suppressed to protect secrets. |
| Interrupted setup, upgrade or rotation | Run `doctor --remote` and inspect the saved phase. Retry the same confirmed command. Completed steps have receipts. A pending rotation reuses its credential file. |
| Existing name, missing ID, unrecognized tag or changed object | Stop. Check the account and original manifest. An interrupted request can create a resource before a receipt is saved. Reconcile it manually. Never alter receipts to adopt a resource. |
| Stale `operation.lock` | Check the recorded process, other operators and CI. Remove the local lock only after confirming the operation has ended. The lock cannot coordinate separate machines. |
| Lost credentials or manifest | Run `npx flaretask link` in your project to discover the existing Worker/D1/R2/Queue installation from Cloudflare and issue a fresh scoped project key without rotating `JWT_SIGNING_SECRET` or breaking live keys (or restore your protected backup). |

## Destroy an installation

Stop producers, drain runs and save any data you need. Review the exact names and previous backups before deleting. The deployment bucket may contain releases, inputs, outputs and logs, including smoke-test data. In the Cloudflare dashboard, verify the exact bucket and remove any application objects you intend to discard. Leave `platform/supervisor/runtime-supervisor.mjs` for the CLI to verify and remove.

```bash
npm run cloud -- plan --name demo
npm run cloud -- doctor --name demo --remote
npm run cloud -- destroy --name demo
npm run cloud -- destroy --name demo --apply --confirm delete:demo
```

Deletion is permanent. The CLI verifies ownership and detaches the deployment's queue consumer before deleting the Worker. It stops if the queue lists a different producer or consumer, or if the binding list is incomplete. It removes the Worker and its associated state, the managed application if still present, the Queue, the matching Supervisor, the empty bucket, D1 and recorded image tags. It never bulk-empties a bucket. If the bucket still contains data, deletion can stop after the Worker and Queue are gone. Verify and remove the remaining application objects, then retry the same confirmed destroy. Check the final inventory and account for residual billing or retained backups.

The CLI retains the private local directory and audit record. Follow your retention policy for the local credentials. A destroyed plan cannot be reused.

## Local regression checks

```bash
npm run test:cloud-cli
```

These tests run without Cloudflare credentials or a live deployment. They exercise the lifecycle against controlled fixtures, including partial failures, identity conflicts, migrations, key cutover, smoke validation and cleanup retries.
