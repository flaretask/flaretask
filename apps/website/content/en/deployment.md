# Releases, CI/CD & rollbacks

> [!TIP] Deploying for the first time?
> Follow the 3-minute [Deploy to Cloudflare](./deploy) guide first (`npm run deploy`). Read this page when you’re ready to set up **GitHub Actions CI/CD**, scale **parallel container capacity**, attach a **custom domain**, or **roll back** to an earlier version.

## 1. Inspect, scale or remove a guided deployment

Inside the project folder where you ran `npm run deploy`:

```sh
# Preview task changes locally without signing in
npm run deploy -- --dry-run

# Check live health of your Cloudflare Worker, D1, R2 and Containers
npm run cloud -- doctor --name production --remote

# Scale maximum parallel Cloudflare Containers (default is 4)
npm run deploy -- --cap 8

# Deploy a staging or preview environment sharing the same Cloudflare control plane
npx flaretask deploy --env staging

# Recover on a second laptop without touching live keys or rotating secrets
npx flaretask link
```

- **Recovering or switching laptops (`flaretask link`)**: `.flaretask/.local-data/cloud/` stores your local deployment pointer and project API key (`project.env`) and stays git-ignored. If you clone your repo on a new laptop or lose `.flaretask/`, run **`npx flaretask link`**—FlareTask discovers your existing Worker/D1/R2/Queue installation directly from Cloudflare and issues a fresh scoped API key without rotating `JWT_SIGNING_SECRET` or breaking existing running apps.
- **Sharing one control plane across environments or projects**: Pass `--env staging` (or `--env preview-pr-42`) to deploy an isolated logical environment on top of your existing Cloudflare Worker/D1/R2/Queue stack, or pass `--shared` when deploying a second repository onto the same control plane.
- **Cleanly tear down a deployment**: Stop callers, let active runs finish, run `npm run remove` (or `npx flaretask remove`), verify the target account, and type `delete production`. FlareTask cleans up project bundles, logs, run artifacts and cloud resources while leaving your local code untouched.

## 2. Automated deployments from GitHub Actions (CI/CD)

Once your Cloudflare infrastructure exists (created once via `npm run deploy`), CI pipelines **do not need your Cloudflare account token**! Your CI workflow only needs the four project variables printed by `npm run env` (plus `PROJECT_ID` and `ENV` from `.flaretask/.local-data/cloud/production/project.env`):

1. Add `TASK_PLATFORM_API_URL`, `TASK_PLATFORM_API_KEY`, `TASK_PLATFORM_PROJECT_ID` and `TASK_PLATFORM_ENV` to your GitHub repository’s **Actions secrets**.
2. Add `@flaretask/cli` to `devDependencies` (`npm install --save-dev @flaretask/cli`) and run `npx flaretask deploy` on push to `main`:

```yaml
name: Deploy FlareTask
on:
  push:
    branches: [main]

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - run: npx flaretask deploy
        env:
          TASK_PLATFORM_API_URL: ${{ secrets.TASK_PLATFORM_API_URL }}
          TASK_PLATFORM_API_KEY: ${{ secrets.TASK_PLATFORM_API_KEY }}
          TASK_PLATFORM_PROJECT_ID: ${{ secrets.TASK_PLATFORM_PROJECT_ID }}
          TASK_PLATFORM_ENV: ${{ secrets.TASK_PLATFORM_ENV }}
```

- **Content-addressed deduplication**: `npx flaretask deploy` hashes your task code and lockfile (`taskContentHash`). If an identical `ready` release already exists (for example after a `git revert`), FlareTask skips re-uploading archives and immediately promotes that existing release back to `defaultReleaseId`!

## 3. Roll back to an earlier release

Every deployment creates an immutable `releaseId`. Already-running jobs finish on the release they started with, while new runs and Cron schedules use `defaultReleaseId`.

To roll back immediately:
1. List recent `ready` releases:

```sh
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/releases"
```

2. Promote a known-good `TARGET_RELEASE_ID` back to default (this also restores that release’s Cron schedules):

```sh
curl -fsS -X POST -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/releases/$TARGET_RELEASE_ID/rollback"
```

*(Once all traffic and schedules have moved off a retired release, you can optionally mark it `draining` via `POST /v1/releases/$OLD_RELEASE_ID/drain` so pinned callers receive `410 RELEASE_DEPRECATED`.)*

## 4. Pin a release during blue/green rollouts

By default, `@flaretask/sdk` triggers tasks against your environment’s active default release. If you deploy web servers and tasks simultaneously and want a web build to wait up to 120 seconds for its matching task release to finish deploying, configure `preferredReleaseId` and `defaultReleaseMode`:

| `releaseMode` | Behavior |
| --- | --- |
| `"strict-with-grace"` *(default)* | If `preferredReleaseId` is still `building`/`verifying`, accepts the run in `waiting_release` for up to `120s` (`5–600s`) |
| `"strict"` | Immediately returns `409 RELEASE_NOT_READY` if the pinned release isn’t ready yet |
| `"latest"` | Always uses the environment’s current `defaultReleaseId`, ignoring `preferredReleaseId` |

## 5. Custom domains & production checklist

- **Custom domain**: Guided deployments create a `workers.dev` URL without touching your DNS. For customer-facing production setups, Cloudflare recommends attaching a [Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) to your control-plane Worker in the Cloudflare dashboard. Point your app’s `TASK_PLATFORM_API_URL` to the new HTTPS domain after testing a run—keep `workers.dev` enabled unless you also update `CONTROL_PLANE_CALLBACK_URL` for container callbacks.
- **Failure & DLQ alert webhooks**: Register an HTTPS webhook via [`PUT /v1/webhooks`](./http-releases) (or set `ALERT_WEBHOOK_URL` / `ALERT_WEBHOOK_SECRET` on the Worker) to receive HMAC-SHA256 signed JSON notifications (`x-flaretask-signature`) whenever a run hits the Dead Letter Queue (`run.dlq`) due to OOM, timeout, or exhausted retries.
- **Developer Preview readiness**: Use isolated environments (`--env staging` vs `production`), configure DLQ alert webhooks, and review the [project roadmap](https://github.com/flaretask/flaretask/blob/main/ROADMAP.md) before running mission-critical workloads.

> [!DETAILS] Operator reference: provisioning custom environments from FlareTask source
> Platform operators managing multi-project installations from a [FlareTask source checkout](https://github.com/flaretask/flaretask) can use `node scripts/cloud.mjs` directly with `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`:
>
> ```sh
> node scripts/cloud.mjs plan --name staging-pool --cap 4 --save
> node scripts/cloud.mjs doctor --name staging-pool --remote
> node scripts/cloud.mjs setup --name staging-pool --apply --confirm staging-pool
> ```
>
> Use `upgrade --name staging-pool --cap 8` to update workers/capacity and `destroy --name staging-pool --apply --confirm delete:staging-pool` to tear down an operator installation.
