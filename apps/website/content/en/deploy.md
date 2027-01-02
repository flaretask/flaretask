# Deploy to Cloudflare

Now let’s put that same task onto your own Cloudflare account. Once deployed, you can close your laptop and your task stays online 24/7, ready for your app to call.

## Before you deploy

Make sure you completed the [local quickstart](./quickstart), pressed **Ctrl+C** to stop the local server, and are still inside your `my-jobs` folder in the terminal.

> [!NOTE] Cloudflare account checklist (one-time setup)
> FlareTask runs your code on **Cloudflare Workers** and **Cloudflare Containers**, which requires the [Workers Paid plan](https://developers.cloudflare.com/containers/platform/pricing/) (starts at $5/month; Cloudflare may charge based on usage). Before running deploy for the first time, open the [Cloudflare dashboard](https://dash.cloudflare.com/) and make sure:
> 1. **Workers & Pages** has a `workers.dev` subdomain activated (click **Workers & Pages** once if your account is brand new).
> 2. **R2 Object Storage** is enabled on your account.
>
> That’s all—FlareTask automatically creates the Worker, Container, database, queue and storage bucket for you. No Docker needed.

## 1. Deploy with one command

```sh
npm run deploy
```

Follow the three short prompts in your terminal:
1. **Sign in to Cloudflare**: A browser tab opens asking you to allow **Wrangler** (Cloudflare’s official CLI) to connect. Click **Allow**, then return to your terminal (and pick an account if you belong to more than one).
2. **Review what will go live**: Confirm the target account and task list. For an untouched starter, you’ll see **report.summary**—FlareTask automatically skips the local tour demos and sample schedules so nothing unwanted runs in the cloud.
3. **Confirm**: Type `y` at `[y/N]` and press Enter. First-time setup takes 2–3 minutes while Cloudflare provisions your container and database.

During first setup you’ll see `Cloud check passed: 21 × 2 = 42.`—that means FlareTask verified your new cloud container with a safe test calculation. **Wait until you see “Your tasks are live.”**

> [!TIP] Hit an error, deploying from an existing Next.js repo, or no browser opened?
> Open the dedicated **[Deploy guide & troubleshooting FAQ](./deploy-guide)** for every Cloudflare setup screen, error message and recovery step in one place.

## 2. Trigger a live cloud run

```sh
npm run trigger
```

You’ll see **2.50** and a `runId` right in your terminal. This calculation ran inside a Cloudflare Container on the cloud, not on your computer.

## 3. Open your cloud Dashboard

```sh
npm run dashboard
```

Press Enter when the terminal offers to copy your project API key, paste it into **Project API key** in the browser tab that opens, and click **Connect**. Click **report.summary** to see **Succeeded** and `"mean": "2.50"` under **Output**.

## What’s next?

- **Edit and redeploy anytime**: [Customize the task](./customize) or [call it from your website](./connect). Whenever you update your task code, just run `npm run deploy` again—subsequent updates finish in seconds.
- **Keep `.flaretask/` safe**: FlareTask saved your cloud connection keys inside `.flaretask/` (already ignored by `.gitignore`). Back it up privately if you switch computers, and never commit it to GitHub.
- **Clean up anytime**: Done experimenting and want to tear down every cloud resource FlareTask created? Run `npm run remove` in `my-jobs` and type `delete production` to confirm. Your local code stays untouched.

> [!NOTE] Developer Preview
> FlareTask is currently in Developer Preview. Your default `workers.dev` URL works out of the box for personal projects and internal backends. Before serving high-volume production traffic, check [custom domains, CI deployments and rollbacks](./deployment).
