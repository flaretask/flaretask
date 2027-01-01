# Follow one FlareTask run

Use `npm run dev` inside a generated project. The same execution model appears in your terminal, in the Dashboard and in the cloud deployment. Keep the terminal open while you explore.

## 1. Publish code once

The CLI reads `task.config.ts` and finds exported tasks in `workers/`. It bundles code and dependencies, checks the exports in Node and uploads the archives. The Worker records the release manifest in D1 and stores the archives in R2. A content hash lets an identical publication reuse an existing ready release.

A release is a version of your code. It may serve many runs. Deploying task code does not require redeploying the scheduler or assigning a server to each task.

## 2. Submit a run

The sample server script `trigger.ts` sends `report.summary` with `{"rows":[2,3]}`. The Worker authenticates the key and resolves the project, environment and requested release. It routes the request to a scheduler shard. The caller gets a run ID and can continue serving the request.

A run is one requested piece of work. Save its ID. If a webhook may be delivered twice, use a stable idempotency key for that business operation. Use idempotency at the destination too. An external write can succeed just before a runner loses its connection.

## 3. Schedule attempts

The scheduler uses Durable Object SQLite for run state. It checks queue limits, concurrency keys, time constraints and available execution capacity. When it dispatches work it grants a time-limited lease. The executor reports heartbeats, logs, output or a structured failure. An expired lease prevents stale completions from overwriting a newer attempt.

```mermaid
sequenceDiagram
  participant App as Website / API
  participant W as Worker
  participant S as Scheduler
  participant X as Executor
  App->>W: trigger(task, input)
  W->>S: Authorize and enqueue
  S-->>App: run ID
  S->>X: Dispatch a leased attempt
  X-->>S: Progress and result
  S-->>W: Run state and queued index events
  App->>W: Retrieve run ID
  W-->>App: Status and output
```

In `npm run tour`, the retry example throws once and succeeds on its second attempt. Both attempts belong to one run. Using **Rerun** creates a new run linked to its source and can repeat side effects. Original input may be unavailable once storage expires. The Dashboard can request replacement JSON instead.

## 4. Choose where code executes

| Component | Laptop | Cloudflare deployment | Optional self-hosted execution |
| --- | --- | --- | --- |
| API, Dashboard and scheduling | Miniflare and workerd on loopback | Worker and Durable Objects | Same Cloudflare control plane |
| Catalog, archives and events | Local D1, R2 and Queue emulation | D1, R2 and Queues | Same Cloudflare storage |
| Task process | Local Node supervisor | Node supervisor in a Cloudflare Container | Node child on a registered agent |
| Add capacity | Inspect queue limits | Adjust managed limits within account capacity | Connect another trusted agent to the same pool |

The managed path uses a capacity coordinator and a per-instance Durable Object. If all slots are occupied a new run may remain queued until capacity becomes available. On the agent path, the agent opens an outbound WebSocket, advertises free slots and downloads verified bundles. Your app only knows the pool name. For the default managed path, you need no permanently running server of your own.

## 5. Pause and resume

In the approval example, a workflow checkpoints a draft and waits for a named event. A wait releases the execution slot. On approval a fresh invocation replays the function against stored history. Keep the order of waits deterministic and put work that needs a recorded result inside a named step. Design externally visible writes to tolerate a retry. FlareTask implements this protocol in its own scheduler. The deployment does not require a Cloudflare Workflows binding.

## 6. Inspect the result

Run details query the scheduler. The list view uses a D1 read index updated through Queues, so a new result may appear in details first. Large payloads and artifacts can live in R2. Viewing the original input requires a separate permission and an explicit request. The local project has that permission. Keep the view closed on shared screens. Guard project credentials and signed URLs. Do not put secrets in your input, logs or error text.

- **Stuck before dispatch** — check the selected release, delays, queue limits, pool connectivity and managed capacity.
- **Failed after dispatch** — review the latest attempt, schema errors and logs. Compare the pinned release with the default before rerunning.
- **Waiting for approval** — inspect the wait name, event key and deadline. Reusing an event delivery key is safe for a retried delivery.
- **No matching rows** — verify project, environment, filters and run ID, then allow time for index delivery.

Read [managed scheduling](managed-containers.md), [the deployment guide](cloud-deployment.md) and [the operating boundaries](../SECURITY.md). The older [design notes](architecture-v0.2.md) record design intent. Current behavior is covered by the implementation and [executable checks](testing.md).
