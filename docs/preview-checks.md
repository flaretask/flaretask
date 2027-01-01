# FlareTask 0.2.0 preview checks

These checks used Windows, Node.js 24.16.0 and npm 11.13.0. We also ran the downloaded starter with Node.js 22.19.0 in a separate directory. We ran the local checks below and tested the deployment CLI in a disposable Cloudflare installation.

## New developer experience

- A fresh source archive completed `npm ci`, scaffolded a sibling project and ran the sample task. The same ZIP contents are distributed by the website and project generator.
- From the downloaded project, the report returned a count of 2 and mean of 2.50. Editing the input returned 6.00, rerunning the original retained 2.50 and a new payload on the current default returned 25.00. Restart restored the original result. Reset archived local history and preserved the remote release pointer.
- The tour completed on Node 22 and 24. An external rejection resumed the interactive approval without a second terminal decision. The daily handler in the tour was invoked directly.
- The seven npm tarballs installed together outside the workspace. Both starter templates, the full CLI and local executor were exercised. These were locally built candidates.
- After publication, all seven packages resolved to `0.2.0` under `latest`. Each public tarball matched the release manifest's SHA-512 integrity value. Using a fresh cache and no registry credentials, `npm create flaretask@latest my-jobs` produced a project that passed type checking, returned `2.50` from the demo and completed the workflow tour.
- In a separate project we installed the published SDK, CLI and local runtime. The public SDK imports, CLI `doctor`, `build`, `dev --once` and local demo all passed. The [registry checks](testing.md#website-and-starter) cover both paths because the starter bundles its own SDK and CLI.
- The screenshot example ran in a self-hosted agent connected to a local control plane. Chromium rendered a fixed offline page, and the downloaded PNG measured 1280 × 800. The [integration recipes](../examples/integrations/README.md) use local substitutes for external services.

## Disposable Cloudflare deployment

We tested the CLI on 1 January 2027 in a separate production-mode installation. It used a prebuilt Node 22 image pinned by digest and one managed instance slot. No self-hosted task runner participated.

- The starter deployed twice with the same release ID. The managed report returned `2.50`. Six submitted thumbnail jobs all returned the expected dimensions. A cancelled running task was followed by a successful task.
- The SDK deduplicated matching requests and rejected a conflicting payload with HTTP 409. We checked logs, replayed both original and edited inputs, recovered on the second attempt and cancelled a delayed job before execution.
- An approval remained pending through Worker upgrades and key rotation. Both keys worked during cutover. After revocation the old key returned 401 and the new key resumed the original run with its saved step. A minute schedule fired automatically. Rolling back restored the original schedule and default task behavior.
- All 25 runs reached terminal states. We matched each run against the D1 read index. There were 18 successes, two requested cancellations and five failures. Three initial smoke attempts timed out with an untagged image. The other failures exercised invalid input and a repeat of the startup fault after the fix. The latter surfaced in 714 ms on this run, down from about 45 seconds. A tagged copy of the same image passed the managed smoke check before and after upgrading.
- Teardown detached the Queue consumer and deleted the Worker, Container application, five Durable Object namespaces, Queue, D1 database and R2 bucket with 20 objects. We verified removal by ID. The test tag and repository disappeared from the registry listing. The untagged manifest remained readable by digest. We left account-wide garbage collection untouched.

This run did not build a fresh image with Docker, measure long-term reliability or establish actual billing. See the [deployment guide](cloud-deployment.md) for the smoke test and cleanup procedure.

## Regression and load checks

| Check | Observed outcome |
| --- | --- |
| Workspace tests | 251 passed across 21 files |
| Integration recipes | 5 passed |
| Website | 52 pages plus error pages, 23 guides per language, 3,992 local links and assets checked |
| Real task execution | 1,000 local thumbnail dimension calculations completed in batches of 100 with a queue limit of four |
| Delayed admission | Eight submitting clients, 10,000 scheduled IDs in 84.841 seconds. Sampled first, middle and last for deduplication and zero attempts. API latency p50 66 ms, p95 97 ms, p99 125 ms |
| Short continuous execution | `npm run test:soak -- 60 2` completed 96 invoices with artifact IDs, four per batch. Longest batch took 608 ms |
| Deployment tools | 11 offline lifecycle tests, synthetic Wrangler dry run, local SQLite migration checks and simulated management API responses |

These figures describe individual local runs. Delayed admission did not execute 10,000 task bodies. The 60-second check cannot establish long-term reliability. See the [test commands](testing.md), [release gates](releasing.md) and [remaining work](../ROADMAP.md) for cross-platform, reliability and cost validation.
