# Self-hosted servers & execution pools

> [!TIP] Most apps don’t need this page!
> By default, FlareTask runs all your tasks inside **Cloudflare Containers** (`pool: "cloudflare"`) with zero servers to set up or maintain. Only read this guide if a specific task needs **a local GPU, FFmpeg/system binaries, or access to a private database inside your own VPC**.

Even when you run an agent on your own Linux server, **Cloudflare still handles all the queuing, Cron scheduling, retries, logs and Dashboard monitoring**—your server simply opens an outbound `wss://` connection (no inbound firewall ports required!) to pull assigned jobs.

## 1. The three execution pool types

| Pool type | Example `pool` ID | Where code comes from | Best for |
| --- | --- | --- | --- |
| **Managed** *(default)* | `"cloudflare"` | Published bundle in R2 | Everyday Node.js tasks—zero servers to manage |
| **Managed I/O fast-lane** | `"worker"` *(or `machine: "io"`)* | Published bundle in R2 | High-concurrency I/O tasks (LLM API calls, emails, webhooks)—multiplexes up to 16 concurrent runs per Cloudflare Container |
| **Self-hosted** | `"self-hosted:gpu"` | Published bundle in R2 | Tasks needing your own GPU, VPC access or custom binaries |
| **Development** | `"dev:workbench"` | Live local source via `tsx` | Testing against a shared non-production environment from your laptop |

To route one task (or one specific run) to your own server pool, set `pool` on the task definition (plus optional hardware `requiredCaps`) or pass `poolOverride` when triggering:

```ts
import { task } from "@flaretask/sdk"

export const transcribeVideo = task({
  id: "media.transcribe",
  pool: "self-hosted:gpu",
  requiredCaps: ["gpu", "ffmpeg"],
  maxDuration: "30m",
  async run(input: { videoUrl: string }) {
    return { transcript: "..." }
  },
})
```

## 2. Register a self-hosted pool & runner in D1

On your Cloudflare D1 control-plane database, register the pool and a hashed runner token (never store raw tokens in SQL). First compute the SHA-256 hex digest of a high-entropy `TASK_RUNNER_TOKEN`:

```sh
node -e 'const c=require("node:crypto"),v=process.env.TASK_RUNNER_TOKEN;if(!v)throw Error("Set TASK_RUNNER_TOKEN");console.log(c.createHash("sha256").update(v).digest("hex"))'
```

Insert the pool and runner record into D1 (replacing `tenant_example`, `proj_example` and `RUNNER_SHA256_HEX`):

```sql
INSERT INTO resource_pools
  (pool_id, tenant_id, kind, name, allowed_projects_json, created_at_ms)
VALUES
  ('self-hosted:gpu', 'tenant_example', 'self-hosted', 'GPU Pool',
   '["proj_example"]', unixepoch() * 1000);

INSERT INTO runners
  (runner_id, pool_id, tenant_id, runner_kind, token_hash,
   arch, capabilities_json, status, created_at_ms)
VALUES
  ('gpu-node-01', 'self-hosted:gpu', 'tenant_example', 'self-hosted',
   'RUNNER_SHA256_HEX', 'linux/amd64', '["gpu","ffmpeg"]', 'active', unixepoch() * 1000);
```

## 3. Start `@flaretask/agent` on your server

On your Linux host (with Node.js 24 / minimum `22.19.0`), install [`@flaretask/agent`](https://www.npmjs.com/package/@flaretask/agent) and start it under `systemd` or your process manager:

```sh
npm install @flaretask/agent
```

```sh
export TASK_POOL_WS_URL="wss://api.example.com/v1/pools/self-hosted:gpu/connect"
export TASK_RUNNER_ID="gpu-node-01"
export TASK_RUNNER_SLOTS=4
export TASK_RUNNER_CAPS="gpu,ffmpeg"
npx flaretask-agent start
```

### Optional: Hardened Docker sandbox mode

By default, `@flaretask/agent` executes each attempt in an isolated Node.js child process with process-tree termination and automatic LRU bundle cache eviction. For multi-tenant or stricter OS isolation on Linux hosts, enable **hardened Docker mode** with a SHA-256 digest-pinned base image:

```sh
export TASK_RUNNER_EXECUTION_MODE="docker"
export TASK_RUNNER_DOCKER_IMAGE="ghcr.io/flaretask/node24-slim@sha256:<64-char-digest>"
npx flaretask-agent start
```

In Docker mode, every attempt runs with `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--memory`/`--cpus`/`--pids-limit`, read-only `/cache:ro` bundle mounts, zero host `docker.sock` mount, and secrets delivered strictly via stdin (never visible in `docker inspect` or process args).

- **Secure WebSocket handshake**: `@flaretask/agent` sends `TASK_RUNNER_TOKEN` over RFC 6455 `Sec-WebSocket-Protocol` (never in the URL query string) so credentials never appear in proxy or access logs.
- **Automatic reconnection without dropping active work**: If the WebSocket connection blips briefly, `@flaretask/agent` reconnects automatically in the background while active child tasks keep running, and flushes any buffered completions as soon as it re-registers!
- **Capability matching**: Only runners whose `TASK_RUNNER_CAPS` (and D1 `capabilities_json`) include all labels in a task’s `requiredCaps` receive that task.
- **Scaling up or down**: Start additional registered runners in the same `self-hosted:gpu` pool to scale horizontally. If all servers are offline, runs wait safely in `queued` on Cloudflare until a runner reconnects (try dragging server count down to `0` and back up in the [interactive diagram](/#how-it-works)).

## 4. Connect a remote development runner (`flaretask dev --pull`)

For everyday development, `npm run dev` runs everything locally offline. If a team wants to connect a laptop directly to a shared **non-production** (`dev` or `staging`—`prod` / `production` are blocked) cloud environment:

```sh
export TASK_PLATFORM_WS_URL="wss://api.example.com/v1/pools/dev:workbench/connect"
export TASK_PLATFORM_PROJECT_ID="proj_example"
export TASK_PLATFORM_ENV="dev"
npx flaretask dev --pull
```

*(Requires a registered `dev:*` pool in D1 and a non-production API key with `runners:connect` passed via `TASK_PLATFORM_DEV_TOKEN`. Managed cloud secrets are never sent to `dev:*` pools.)*

## 5. Revoke a runner immediately

If a server is decommissioned or its token is rotated, revoke it via an API key with `runners:revoke` or `*`:

```sh
curl -fsS -X POST -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/pools/self-hosted:gpu/runners/gpu-node-01/revoke"
```

The control plane marks `gpu-node-01` as `revoked` in D1 and immediately kicks any live WebSocket connections.
