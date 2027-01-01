# Five offline integration recipes

Use these examples to connect an HTTP handler, webhook, email campaign, daily sync or approval flow to FlareTask. They use the workspace SDK and built-in Node APIs. No account, server, API key or external provider is needed for the tests.

## Try them

From the repository root, use Node 22.19+ and run `npm ci` and `npm run build:starter` once. Then run the following commands locally.

```sh
node --import tsx --test examples/integrations/recipes.test.ts
node packages/cli/dist/index.js scan --cwd examples/integrations
node packages/cli/dist/index.js build --cwd examples/integrations
```

Expect five passing tests and five discovered tasks. The build includes the daily UTC schedule and marks `editorial.draft` as a workflow. It creates a local bundle without deploying it.

## Route requests from your app

[server.ts](./server.ts) accepts a Hono-style context with `c.req.raw` and returns a standard `Response`. Supply your app's server-side FlareTask client, authorization function and payment provider adapter. The route functions work without importing Hono.

```ts
import { enqueueWelcome, paymentRoute, reportRoute } from "./server.js"

app.post("/reports", reportRoute(client, authorize))
app.post("/webhooks/paid", paymentRoute(client, verifyPaidEvent))

const { accepted, failed } = await enqueueWelcome(client, "launch1", ["u1", "u2", "u1"])
```

- **Report** — POST `{"requestId":"r1","rows":[4,5]}`. Only `authorize(request)` supplies the account ID. The route accepts up to 500 finite numbers and returns HTTP 202 with a run ID after enqueueing `reports.summary`. Reuse the account and request ID when retrying the same request.
- **Payment** — Pass the untouched body bytes and headers to your provider's verification library. Check the timestamp, account and event type in the adapter. Return `{ accountId, eventId, paymentId }` for a verified paid event or `null` for an invalid request. The account and event IDs deduplicate redelivery. `payments.receipt` only records those three IDs in an artifact. It never charges a customer.
- **Email** — Use a unique campaign ID. The helper removes duplicate recipients, submits at most eight requests at once and returns accepted run IDs plus recipients that failed submission. Retry those recipients with the same campaign ID. The `outbound-email` queue runs up to four tasks concurrently. `email.welcome` returns a preview with `sent: false`. A real sender should also deduplicate on `deliveryKey` because execution can retry after submission.

## Run scheduled and approval work

[workers/recipes.ts](./workers/recipes.ts) contains all five task definitions.

- **Inventory** — At 00:05 UTC, `inventory.daily` derives the previous UTC day from `scheduledAt`, including midnight at the start and excluding midnight at the end. Replace the sample row and in-memory map with a data source and durable upsert keyed by item ID. Replaying a scheduled run processes the same window.
- **AI draft** — Trigger `editorial.draft` with `{"articleId":"a1","revision":3,"topic":"Queues"}`. Replace the local text generator with your model client. The workflow checkpoints the generated text and stores `draft.txt` before requesting a `publish` decision. Approval creates `approved.json` from the reviewed text. Rejection leaves the draft alone. A 24-hour timeout raises a workflow timeout error. No external content is published.

## What the tests simulate

[recipes.test.ts](./recipes.test.ts) uses real SDK request serialization with an in-memory HTTP response, including simulated deduplication and one failed submission. A fictional payment provider signs a test payload with an ephemeral Ed25519 key. The test rejects missing signatures and modified payloads. Use your own provider's verification routine in production. Approval, checkpoints and artifact storage use test doubles. No scheduler, runner, model, mail service or database is contacted.
