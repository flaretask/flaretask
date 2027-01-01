# Live website playground

[Try the hosted playground](https://flaretask.dev/#playground). Each click submits one run to an isolated FlareTask deployment. The animated architecture diagram above it is an illustration. It cannot create containers or change runner capacity.

```mermaid
flowchart LR
  visitor["Browser"] -->|POST or GET| gate["Playground Worker"]
  gate --> tickets["Durable Object · quotas and tickets"]
  tickets -->|Service binding| api["FlareTask control plane"]
  api --> scheduler["Scheduler"]
  scheduler --> container["Cloudflare Container"]
```

The website displays the [same task source](../../examples/playground/workers/demo.ts) that the operator deploys. The Worker pins the release on every submission. A visitor can run three operations.

| Task | Input | Evidence of execution |
| --- | --- | --- |
| `report.summary` | One to twenty numbers, each between −1,000,000 and 1,000,000 | The count and mean reflect the submitted rows. |
| `daily.digest` | A delay of 3, 5 or 10 seconds | The scheduler holds the run until its due time. The task aggregates three sample values for the scheduled UTC date. There is no recurring schedule. |
| `catalog.sync` | None | The first attempt throws `Busy`. The scheduler retries once. Both attempts write logs. The catalog is a fixed sample array. |

## Public contract

Send a same-origin JSON `POST /api/playground/runs` with a fresh UUID v4 in `requestId`, the task ID in `task` and only the task's allowed fields (`rows` or `delaySec`). The gateway returns HTTP 202 with a run ID, status and short-lived ticket. A replay with the same request ID and input from the same address can recover the ticket after the submission completes. A conflicting or in-flight duplicate returns 409.

Read `GET /api/playground/runs/<runId>` using the ticket as a bearer token. Keep it in memory and out of URLs. A run ID alone grants no access. The ticket expires ten minutes after submission. A rejected or expired ticket returns 404. HTTP 429 includes a `Retry-After` header. A connection failure after submission does not prove that the task failed.

The gateway returns the recorded status, attempt count, creation time, scheduled time when present, terminal update time, selected output fields and recognized example log lines. The elapsed time includes queueing. The gateway never returns a project key, upstream token, stack trace, raw input, artifact URL or general-purpose API access. Use sample data only. The control plane can retain inputs, outputs and logs beyond the ticket lifetime.

## Operate your own instance

1. Provision a [dedicated FlareTask installation](../../docs/cloud-deployment.md) with one managed execution slot. Keep it separate from customer data. Check the tagged runtime image and cold start. This is a persistent deployment and can incur charges.
2. From a trusted, built checkout, use the CLI to deploy `examples/playground` to that project only. Review the three task IDs, single-slot queue and ten-second execution timeout. Record the ready release ID. Keep deployment credentials outside both Workers.
3. Provision a separate API key with only `runs:write` on that project and environment. Use the [project key schema](../../scripts/cloud-provider.mjs) with a random bearer key and only its SHA-256 hash in D1. The setup command's default project key has broader permissions. Keep that key out of the gateway. Verify that listing runs or releases with the trigger key returns 403.
4. Copy [the example config](wrangler.example.json) to a private directory. Adjust the path to [worker.mjs](worker.mjs), account ID, unique Worker name, unique rate-limit namespace, HTTPS site origin, control plane service binding and release ID. Bind only the website's `/api/playground/*` route. Leave preview and workers.dev URLs off. Keep the existing static assets and WWW routing separate.
5. Deploy with `PUBLIC_RUNS` disabled. Set `PLAYGROUND_KEY` as a Worker secret with Wrangler, then enable the flag with the exact value `enabled` and redeploy. Never put credentials in the public build. Use a same-origin browser request to check that the run and logs agree with the control plane. Publish the matching site after the gateway works.
6. To pause the demo, disable `PUBLIC_RUNS` and redeploy the gateway. To retire it, remove its route, revoke its dedicated key, remove the gateway and its ticket storage, then follow the isolated deployment cleanup guide. Retain the image tag while any container still depends on it.

A single SQLite Durable Object reserves quota before sending work across the service binding. Each limit uses a rolling window.

| Scope | 1 minute | 1 hour | 24 hours |
| --- | ---: | ---: | ---: |
| Per network address | 6 | 30 | — |
| Entire playground | 12 | — | 3,000 |

Only new submissions count toward these limits, including those that fail after reservation. Replaying an existing ticket or checking a result does not consume another submission. The edge applies a separate burst limit. The gateway stores hashed client identifiers and request fingerprints for up to a day plus alarm scheduling time. One ticket supports up to 100 status reads spaced at least one second apart. These limits do not cap the entire Cloudflare bill.

## Verify

```sh
npm test -- tests/playground-gateway.test.ts tests/playground-tasks.test.ts
```

The gateway tests use a local SQLite Durable Object and a controlled service binding. The task tests exercise the real local scheduler and supervisor. The existing website UI suite checks both languages and error paths without remote calls.

After deploying **the official site**, run `node apps/website/live.test.mjs --live` from the root with Chrome installed. It uses a random numeric input, schedules a report, checks the retry in a mobile viewport and compares the rendered results with the real API responses. It consumes three public runs.
