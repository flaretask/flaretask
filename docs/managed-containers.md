# Managed container scheduling

FlareTask dispatches new managed runs through `ManagedInstanceDO` using Cloudflare's `durable_object` scheduling policy. Task definitions, the SDK, task release IDs and self-hosted runner registration stay the same. The scheduler still owns retries, queue limits, cancellation and workflow state.

## Fresh deployments

Start with the [deployment CLI](cloud-deployment.md) for a new isolated instance. These are the equivalent manual steps.

1. Copy the control-plane Wrangler configuration into an isolated deployment. Assign your own Worker name, callback URL, D1 database, R2 bucket and Queue. Keep both migration tags and all five Durable Object bindings. Set `ENVIRONMENT` to `production`, configure the signing secret and apply the D1 migrations. Never copy the resource identifiers from the standing cloud-test environment into a new deployment.
2. Enable the commented Container entry in `apps/control-plane/wrangler.jsonc`. Give the application its own unique name. Wrangler can build `Dockerfile.managed-node22` with Docker, or you can replace the entire `node22_slim` value with `{ "image": "registry.cloudflare.com/<account>/<repository>@sha256:<digest>" }`. Use a Linux AMD64 image. This configuration includes only the Node 22 slim profile. Add corresponding named images before enabling media or browser tasks.
3. Upload the bundled Node supervisor to `platform/supervisor/runtime-supervisor.mjs` in this deployment's bucket. The VM fetches it using a signed URL on cold start. A warm VM keeps its existing supervisor until it stops. Verify the downloaded bundle hash before cutover.
4. Set `MANAGED_CONTAINER_ROUTE=durable_object`, a positive integer `MANAGED_MAX_INSTANCES` and an idle timeout in seconds using `DEFAULT_SLEEP_AFTER_SEC`. Verify the Worker, Container application, named image and matching namespace before sending tasks. The VM uses the `basic` size and port 8080.

## Upgrading an existing application

Cloudflare requires a replacement application and a new namespace. Use a separate deployment configuration for the replacement. Do not deploy a template directly over a running installation. Follow the [Cloudflare migration guide](https://developers.cloudflare.com/containers/guides/migrate-to-durable-object-scheduling-policy/).

1. Retain the existing application entry verbatim alongside the new entry during the rollout. Keep the old `InstanceDO` class, `INSTANCE_DO` binding and original migration history. Append the v2 migration for the new SQLite classes. For an installation with other migration tags, use the next unused tag.
2. Initially select `MANAGED_CONTAINER_ROUTE=legacy`. Deploy the Worker with the additional bindings and application. Verify the replacement application's policy and namespace. Account for both applications' costs and quotas during this period. The new cap applies only to the replacement application.
3. Exercise the replacement in a separate sandbox, then switch new dispatches to `durable_object`. Previously leased jobs still use their original runner IDs for completion and cancellation. Old VM files and object storage are not copied. Durable run state stays with the scheduler.
4. To roll back dispatches, switch the route back to `legacy` while retaining both sets of bindings. Let in-flight work drain before retiring either application. An older Worker binary may not recognize new runner IDs.
5. After draining and verifying the rollback window has closed, separately retire the old application and remove its Container entry. Keep the historical class migrations. Do not remove an existing application as part of an isolated test.

Cloudflare [defers code updates for active objects](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/). Expect old and new handlers to coexist. Forced immediate updates can interrupt work. Use them only when a drained environment can tolerate a restart.

## Capacity and recovery

- The application has one SQLite-backed `ManagedCapacityDO` named `application`. Each reservation represents a physical instance keyed by tenant, project, environment, region, runtime profile, shard and slot. A warm instance can reuse its own reservation.
- Each dispatch gets its own startup deadline and receipt. When the supervisor accepts an attempt, the scheduler settles only that dispatch's startup guard. A rejected or abandoned dispatch can also settle safely if it is known that execution never started. Late receipts cannot release a newer dispatch.
- Once all guards for a slot have settled, the coordinator can check it for idle reuse immediately under pressure. The 45-second deadline and one-second grace period still protect a launch when delivery or the receipt is uncertain. During a rolling upgrade the coordinator also honors existing deadlines. A waiting task stays queued without a lease or a retry charge. A saturated scheduler normally retries after two seconds.
- The coordinator probes a slot only when another instance needs capacity. The instance must have no dispatch in progress, no tracked attempts and no active work in the supervisor before it stops the VM. The slot transfers only after the VM stops. A fresh reservation invalidates an outstanding probe. An inconclusive health check triggers a quiet period for idle shutdown. Active attempts renew the inactivity timeout every 30 seconds. See the [native Container API](https://developers.cloudflare.com/containers/api/durable-object-container/).
- A confirmed cancellation clears the matching attempt. If the supervisor cannot confirm termination, the scheduler retains the cancellation deadline. A missing response alone cannot free a running container.
- Lowering the cap does not terminate active instances. The coordinator admits existing instance identities and reclaims idle reservations as new identities request capacity. Size the cap for your account and workload. This is an application limit, separate from each queue's concurrency setting.

## Regression checks

Run `npm run build`, `npm run typecheck` and `npm test`. In a disposable sandbox with fresh keys, set `FT_LIVE_URL`, `FT_LIVE_PROJECT=proj_workflow`, `FT_LIVE_ENV=staging`, `FT_LIVE_KEY`, and `FT_LIVE_OTHER_KEY` for the second environment named `other`. Both probe scripts deliberately validate the sandbox hostname. Set the Worker cap to one.

- Run `node --import tsx scripts/managed-capacity-probe.ts` to measure both directions of a short cross-environment handoff. It also checks a 55-second task, zero attempts while queued, cross-environment access denial, live cancellation, warm reuse and transfer after cancellation. The probe reports an admission upper bound when polling misses the lease transition.
- Confirm ownership of a disposable `ft-sched-test-<10 hex digits>` Worker and set `FT_LIVE_CONFIRM_HOST` to its exact hostname. Run `node --import tsx scripts/workflow-cloud-probe.ts` sequentially with `FT_LIVE_MANAGED=1` and again with `FT_LIVE_MANAGED=0` and a connected single-slot runner for `self-hosted:workflow`. This changes the sandbox's default release.
- Compare the D1 index with authoritative run details, drain both pools and remove the isolated resources. Delete only image tags created by the test. Save teardown evidence privately. Never publish identifiers or deployment receipts.
