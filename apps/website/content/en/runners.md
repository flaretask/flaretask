# Execution pools and runners

After a cloud deployment, FlareTask schedules tasks on Cloudflare. Published tasks use Cloudflare Containers by default. You can also connect your own machines. To run everything on your computer first, use the [local starter](./quickstart).

## Choose an execution pool

| Type | Example pool ID | Code source | Credentials |
| --- | --- | --- | --- |
| Managed | `cloudflare` | Published archives | Started by the platform |
| Self-hosted | `self-hosted:render` | Published archives | A dedicated runner ID and token |
| Development | `dev:workbench` | Current project source | A nonproduction project API key with `runners:connect` or `*` |

## Run in Cloudflare Containers

After [configuring managed execution](./deployment), omit `pool` when defining a task or schedule to use the default `cloudflare` pool. FlareTask starts or reuses a container and loads the published task bundle. No separate agent or server is required. To select Cloudflare for a single run, pass `poolOverride` when triggering the [report task](./quickstart).

```ts
import { tasks } from "@flaretask/sdk"

const run = await tasks.trigger(
  "report.summary",
  { rows: [2, 3] },
  { poolOverride: "cloudflare" }
)
```

In the [interactive diagram](/#how-it-works), switch between **Cloudflare** and **Self-hosted** to compare three simulated container slots with a pool of servers you can scale. This switch only changes the demo. Actual capacity depends on your deployment and concurrency settings.

## Connect your own machines

Self-hosted and development runners connect outbound. You do not need to open inbound ports. Each runner connects to `wss://<host>/v1/pools/<poolId>/connect`. The client adds `runnerId` and `token` query parameters. Redact query strings in proxies, error reporting and access logs. The control plane checks D1 authorization on connection and again when assigning work.

## Register in D1

These examples are for control plane operators. Check that the project, tenant and `dev` environment exist in the target D1 database. Replace `tenant_example`, `proj_example` and the pool IDs with your own values. Choose an unused runner ID.

Generate separate high-entropy credentials for the Agent and development machine and store them in a secret manager. The command below prints only lowercase hexadecimal SHA-256 digests of the credentials injected into the shell.

```sh
node -e 'const c=require("node:crypto");for(const k of ["TASK_RUNNER_TOKEN","TASK_PLATFORM_DEV_TOKEN"]){const v=process.env[k];if(!v)throw Error(k);console.log(k,c.createHash("sha256").update(v).digest("hex"))}'
```

Replace `RUNNER_SHA256_HEX` and `DEV_SHA256_HEX` below with the corresponding digests. If you only need one type of runner, insert just its pool and credential. To reuse a registered pool, check that `allowed_projects_json` includes the project.

```sql
INSERT INTO resource_pools
  (pool_id, tenant_id, kind, name, allowed_projects_json, created_at_ms)
VALUES
  ('self-hosted:render', 'tenant_example', 'self-hosted', 'Render',
   '["proj_example"]', unixepoch() * 1000),
  ('dev:workbench', 'tenant_example', 'dev', 'Workbench',
   '["proj_example"]', unixepoch() * 1000);

INSERT INTO runners
  (runner_id, pool_id, tenant_id, runner_kind, token_hash,
   arch, capabilities_json, status, created_at_ms)
VALUES
  ('render-01', 'self-hosted:render', 'tenant_example', 'self-hosted',
   'RUNNER_SHA256_HEX', 'linux/amd64', '[]', 'active', unixepoch() * 1000);

INSERT INTO api_keys
  (key_id, tenant_id, project_id, environment, key_hash,
   scopes_json, status, created_at_ms)
VALUES
  ('workbench-dev', 'tenant_example', 'proj_example', 'dev',
   'DEV_SHA256_HEX', '["runners:connect"]', 'active', unixepoch() * 1000);
```

Self-hosted tokens are bound to the runner, tenant and pool. Development runners generate their own runner IDs. Their project and environment come from `api_keys`, so they need no permanent `runners` record. A key restricted to `runners:connect` cannot list, trigger or cancel runs through the project API. Handle the development credential as a sensitive project key for that environment.

## Start the self-hosted Agent

On the runner host, install [@flaretask/agent](https://www.npmjs.com/package/@flaretask/agent) in a dedicated Node.js project. Use a secret manager to inject the original `TASK_RUNNER_TOKEN` when starting the Agent. For persistent deployments, supervise the process and arrange for a restart after disconnection.

```sh
npm install @flaretask/agent
```

```sh
export TASK_POOL_WS_URL=wss://tasks.example.com/v1/pools/self-hosted:render/connect
export TASK_RUNNER_ID=render-01
export TASK_RUNNER_SLOTS=2
export TASK_RUNNER_MODE=process
npm exec -- flaretask-agent start
```

- The entry point starts automatically only when `TASK_POOL_WS_URL`, `TASK_RUNNER_ID` and `TASK_RUNNER_TOKEN` are all present.
- `TASK_CONTROL_PLANE_URL` overrides the HTTP callback base. By default the Agent uses the WebSocket origin with `https` in place of `wss`.
- `TASK_RUNNER_SLOTS` defaults to 4 and accepts integers from 1 to 1024. Size it according to host memory and per-attempt resource use.
- `TASK_RUNNER_CAPS` accepts comma-separated capability labels. Task dispatch does not yet propagate capability requirements throughout the system. Use separate pools for hardware isolation.
- `TASK_RUNNER_MODE` defaults to `process`. Attempts currently run in Node.js child processes. The `docker` branch includes container cleanup logic but does not guarantee sandboxed execution. Run only trusted code.

## Add or remove servers

Your app targets a pool such as `self-hosted:render`. FlareTask coordinates its work on Cloudflare. The app does not need the address of any individual machine. Explore the [interactive server demo](/#how-it-works).

- **Add capacity.** Register a new runner in the same pool with a unique ID and token. Start the Agent on that machine. As it reports free slots, the pool assigns queued tasks. The Agent downloads the published bundles for those tasks. You can reuse the same [release](./deployment).
- **Remove capacity.** Check that the Agent is idle before stopping it. If tasks arrive continuously, pause submissions first. Disconnecting a busy Agent can interrupt work, and retryable runs can execute again. For permanent removal, revoke the runner credential.
- **Leave a pool empty.** Queued work waits for a compatible runner to connect. FlareTask does not move it to a different pool automatically.

The demo models one slot per server and waits for active tasks before removing a server. In a real installation you manage the hosts and Agent lifecycle. The control plane runs the queues, timers and retry logic. For workloads that do not need your own hosts, use the managed `cloudflare` pool.

## Start a development runner

Install the [full CLI](./cli) in your task project. Inject `TASK_PLATFORM_DEV_TOKEN` through your secret manager. The project and environment must match the D1 record. Both `prod` and `production` are rejected.

```sh
export TASK_PLATFORM_WS_URL=wss://tasks.example.com/v1/pools/dev:workbench/connect
export TASK_PLATFORM_PROJECT_ID=proj_example
export TASK_PLATFORM_ENV=dev
npm exec -- flaretask dev --pull
```

Publish a release containing the task ID in that environment first. Use a server SDK configured for the same environment and select the development pool by its full ID.

```ts
import { tasks } from "@flaretask/sdk"

await tasks.trigger("receipt.render", { orderId: "order-42" }, {
  poolOverride: "dev:workbench",
})
```

Each attempt starts a fresh process using `tsx` to read the current source. The process inherits local environment variables, so use a dedicated development environment. The control plane withholds managed secrets from `dev:*` pools. The local `npm run start:local` fixture bypasses runner authentication. Leave `LOCAL_RUNNER_AUTH_BYPASS` unset on remote Workers.

## Revoke access

Use an API key from an authorized project in the same tenant with `runners:revoke` or `*` permission.

```sh
curl -fsS -X POST -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/pools/self-hosted:render/runners/render-01/revoke"
```

Revocation marks the D1 runner record `revoked` and attempts to close its live sockets. `kickedSockets` counts matching connections and may be zero for an offline runner. For a development machine, stop its process and disable the corresponding API key in D1. The next authorization check will reject that credential.

```sql
UPDATE api_keys SET status = 'revoked'
WHERE key_id = 'workbench-dev' AND tenant_id = 'tenant_example'
  AND project_id = 'proj_example' AND environment = 'dev';
```
