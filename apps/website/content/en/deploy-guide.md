# Deploy guide & troubleshooting FAQ

This single page walks you through **everything that happens when you deploy FlareTask to Cloudflare**—whether you are deploying a brand-new `my-jobs` starter or an existing Next.js project—plus **every common error you might hit before, during or after deployment** and how to fix it right away.

## 1. Before you start: 2-minute Cloudflare account checklist

FlareTask runs 100% on your own Cloudflare account. You **do not** need Docker, a Linux VPS, or manual database setup—but a brand-new Cloudflare account needs **three switches turned on once** in the [Cloudflare dashboard](https://dash.cloudflare.com/):

| Requirement | Why it’s needed | Exact clicks in Cloudflare dashboard |
| --- | --- | --- |
| **1. Workers Paid plan** *(starts at $5/mo)* | Cloudflare Containers and Queues are only available on paid Workers accounts | Left sidebar → **Workers & Pages** → **Plans** → Subscribe to **Workers Paid** |
| **2. A `workers.dev` subdomain** *(often missed on brand-new accounts!)* | Gives your project an instant HTTPS endpoint without touching your domain’s DNS | Left sidebar → **Workers & Pages** → **Overview** → If prompted on the right, pick a `*.workers.dev` subdomain name once |
| **3. R2 Object Storage enabled** | Stores your bundled task code, live logs and generated files (includes a generous monthly free tier) | Left sidebar → **R2 Object Storage** → Click **Activate / Enable R2** |

> [!TIP] Local requirements on your computer
> Make sure `node -v` in your terminal shows **Node.js 24** (minimum `22.19.0`). No Docker Desktop or global Wrangler install is required—FlareTask bundles everything it needs.

## 2. Pick your starting point (starter vs existing project)

### Path A: Deploying a `create-flaretask` starter project (`my-jobs`)

Inside your `my-jobs` folder (press **Ctrl+C** first if `npm run dev` is still running):

```sh
# Optional: preview what tasks and schedules will be published without signing in
npm run deploy -- --dry-run

# Deploy to your Cloudflare account
npm run deploy
```

### Path B: Deploying from inside an existing Next.js or Node.js repo

If you keep a `workers/` folder directly inside your existing app repository:

```sh
# 1. Install the SDK and CLI once
npm install @flaretask/sdk
npm install --save-dev @flaretask/cli

# 2. Preview locally, then deploy to Cloudflare
npx flaretask deploy --dry-run
npx flaretask deploy
```

## 3. What happens at each step of `deploy` (and what to expect)

Knowing what each terminal prompt means makes your first deploy stress-free:

1. **Step 1 — Browser authorization (`Sign in to Cloudflare in your browser…`)**
   - A browser tab opens asking you to approve **Wrangler** (Cloudflare’s official CLI).
   - FlareTask requests **only** the permissions needed to create your task resources (`Workers`, `D1`, `Queues`, `Containers`)—it never asks for permission to edit your DNS zones or billing settings.
   - Click **Allow**, return to your terminal, and type a number (`1`, `2`, …) if your login belongs to more than one Cloudflare account.
2. **Step 2 — Task & Cron schedule review (`Deploy to production in account …? [y/N]`)**
   - The terminal prints `Tasks to publish:` and any active `Schedule:` entries.
   - In a starter project, the untouched `workers/tour.ts` demo file and its sample schedule are **automatically excluded** so sample jobs never run in production.
   - Type `y` and press Enter to begin (or press Enter alone to cancel safely with zero cloud changes).
3. **Step 3 — Provisioning & the `21 × 2 = 42` smoke check *(2–3 minutes on first deploy only)***
   - FlareTask creates an isolated D1 database, R2 bucket, Queue, Gateway Worker and Node.js 24 Container pool (`4` parallel container slots by default).
   - Before activating your tasks, it runs a built-in cloud test task (`flaretask.smoke`) to prove your container boots and talks to the scheduler. Seeing **`Cloud check passed: 21 × 2 = 42.`** means your cloud infrastructure is healthy!
4. **Step 4 — Live activation (`Your tasks are live.`)**
   - Your tasks become the active release, your `Dashboard` and `API` URLs are printed, and your private credentials are saved inside `.flaretask/` (automatically git-ignored).

## 4. Problems before deploy starts or during Cloudflare sign-in

### "Cloudflare GET /containers/me failed (HTTP 403)" or "/r2/buckets failed"

- **Why it happens**: Your Cloudflare account is still on the Free plan, hasn’t enabled R2 yet, or your login is a restricted team member without Container/R2 admin permissions.
- **How to fix it**: Complete the 3-item checklist in **Section 1** above in `dash.cloudflare.com`, then run `npm run deploy` again in the same folder.

### "Open Workers & Pages in the Cloudflare dashboard and set a workers.dev address"

- **Why it happens**: Brand-new Cloudflare accounts don’t allocate a `*.workers.dev` subdomain until you visit **Workers & Pages** in the web dashboard at least once.
- **How to fix it**: Open [Cloudflare dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → claim your `*.workers.dev` name (takes 10 seconds), then re-run `npm run deploy`.

### "No browser opened" or deploying over SSH / WSL / remote Linux

- **Why it happens**: Interactive OAuth login needs a local desktop browser to click **Allow**.
- **How to fix it**:
  - **Easiest**: Run your first `npm run deploy` from a laptop/desktop terminal with a browser.
  - **Headless / SSH / WSL**: In the Cloudflare dashboard, open **My Profile → API Tokens → Create Custom Token** with **Account** permissions for `Workers Scripts: Edit`, `D1: Edit`, `Workers R2 Storage: Edit`, `Queues: Edit`, `Cloudflare Containers: Edit`, and `Account Settings: Read`. Export `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in your shell, then run `npm run deploy`.

### "Your sign-in needs more permissions. Sign in again for FlareTask in your browser? [y/N]"

- **Why it happens**: You previously signed into Wrangler on this machine with an older OAuth token that didn’t include Containers or Queues scopes.
- **How to fix it**: Type `y` and press Enter—FlareTask opens a fresh browser approval under an isolated `flaretask` profile without breaking your other Wrangler projects.

### "Check your existing environment settings. Automatic setup requires a clean terminal."

- **Why it happens**: Your current terminal shell already has `TASK_PLATFORM_API_URL` or `TASK_PLATFORM_API_KEY` set in its environment (which tells the CLI to target an external CI environment instead of guided Cloudflare setup).
- **How to fix it**: Open a fresh terminal window (where `TASK_PLATFORM_*` variables aren’t exported) and run `npm run deploy` there.

### "No deployable tasks found" or native Linux module error (`sharp`)

- **No tasks found**: Make sure at least one file inside `workers/` directly exports a `task()`, `schemaTask()`, `workflow()` or `schedules.task()` with a string literal `id` (remember: an unedited `workers/tour.ts` is local-only and skipped!). Run `npm run scan` (or `npx flaretask scan`) to verify.
- **Native module error on Windows/macOS**: Cloudflare Containers run on **Linux (`linux/amd64`)**. Pure JS/TS packages (`openai`, `resend`, `zod`, `drizzle-orm`) work everywhere. For native `.node` addons (such as `sharp`), `flaretask build` automatically detects `.node` binaries, supports pnpm/monorepo workspaces, and automatically stages & caches Linux optional dependency packages into `.flaretask/cache/linux-deps` when deploying from Windows/macOS. If a custom native package has no prebuilt Linux optional package on npm, deploy from Linux CI (such as GitHub Actions `ubuntu-latest`).

## 5. Problems halfway through deploy (hangs, network drops & `.flaretask/`)

### It stayed on "Running the cloud check" or "Waiting for the new cloud endpoint" for over a minute—is it frozen?

- **Don’t press Ctrl+C right away!** On your very first deployment, Cloudflare has to propagate your brand-new `workers.dev` route across its edge network *and* cold-boot your first Container instance. That initial boot normally takes **30 to 90 seconds**. FlareTask automatically retries in the background up to two minutes until `21 × 2 = 42` succeeds.

### My Wi-Fi dropped (or I closed the terminal) halfway through setup—will retrying create duplicate resources?

- **Golden rule: NEVER delete the `.flaretask/` folder when a deploy is interrupted!**
- `.flaretask/.local-data/cloud/production/` records the exact resource names and progress of your installation. Simply run `npm run deploy` (or `npx flaretask deploy`) again **in the exact same folder**—FlareTask detects the unfinished setup, skips resources that already exist, and finishes the remaining steps cleanly.
- Decided not to finish setup at all? Run `npm run remove` in that same folder to clean up whatever was partially created.

### "The signed-in account does not match this deployment" or "Found a previous release without its deployment record"

- **Account mismatch**: Once a folder has deployed to Cloudflare Account A, `.flaretask/` locks to Account A so you never accidentally push code or split state into Account B. To deploy to a different Cloudflare account, either create a fresh project folder or run `npm run remove` first.
- **Missing deployment record / switched laptops**: Happens if `.flaretask/.local-data/` isn't present on a new machine (since `.flaretask/` is git-ignored). Run **`npx flaretask link`** inside your repo to auto-discover your existing Cloudflare installation and issue a fresh project API key without disturbing existing live keys!

## 6. Right after deploy: keys, updates, secrets & scaling

Once you see **`Your tasks are live.`**, here are the four commands you’ll use day to day:

```sh
# 1. Export TASK_PLATFORM_API_URL and TASK_PLATFORM_API_KEY for your Next.js / backend app
npm run env -- --write .env.local

# 2. Open the cloud Dashboard to view live logs and add OPENAI_API_KEY / RESEND_API_KEY secrets
npm run dashboard

# 3. Changed your task code? Redeploy in seconds (no 3-minute setup wait on updates!)
npm run deploy

# 4. Need more than 4 tasks running at the exact same instant? Scale container capacity
npm run deploy -- --cap 8
```

*(Using `@flaretask/cli` inside an existing app repo? Replace `npm run ...` with `npx flaretask env --write .env.local`, `npx flaretask dashboard`, and `npx flaretask deploy`.)*

> [!NOTE] Why did my task work locally, but fail in the cloud saying an API key is missing?
> Environment variables in your website’s `.env.local` stay on your web server—they are not uploaded to Cloudflare Containers. Open `npm run dashboard` → **Secrets** and save third-party keys (like `OPENAI_API_KEY` or `RESEND_API_KEY`) there—they take effect immediately without redeploying! See [API keys & secrets](./secrets).

## 7. Tear down everything cleanly (`remove`)

Finished testing and want to be 100% sure zero cloud resources remain on your Cloudflare account?

1. Stop any website or script sending new tasks, and let active runs finish.
2. Inside the project folder, run:

```sh
npm run remove
```

*(Or `npx flaretask remove` in an existing app repo.)*
3. Check the account and Worker name printed in your terminal, then type **`delete production`** and press Enter.

FlareTask permanently deletes the Worker, Container application, Queue, D1 database, and project bundles/logs in R2, while leaving your local code untouched on your computer.

> [!DETAILS] Ready for team CI/CD, custom domains or rollbacks?
> Once your first deployment is working, see [Releases, CI/CD & rollbacks](./deployment) for a copy-pasteable **GitHub Actions workflow** (which deploys on `git push` without needing your Cloudflare account token!), custom domain routing and one-command version rollbacks.
