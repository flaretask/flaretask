# Call your task from an app

Now that your task is live on Cloudflare, any Node.js or TypeScript backend (Next.js, Hono, Express, Remix, Astro) can call it with two environment variables and three lines of code.

## 1. Test a standalone call on your computer

First, try calling your cloud deployment from a tiny standalone file so you can see the exact credentials your website needs. After [deploying to Cloudflare](./deploy), create `send-report.mjs` inside `my-jobs`:

```js
import { tasks } from "@flaretask/sdk"

const run = await tasks.trigger("report.summary", { rows: [10, 20] })
console.log(run.runId)
```

Now run these two lines in `my-jobs`. The first command exports `TASK_PLATFORM_API_URL` and `TASK_PLATFORM_API_KEY` into `.env.local`, and the second runs your script:

```sh
npm run env -- --write .env.local
node --env-file=.env.local send-report.mjs
```

Your terminal prints a `runId` (like `run_s0_...`) in milliseconds—your script didn’t have to wait for the container! Run `npm run dashboard` and paste that `runId` into the search box to see the finished output (**15.00**).

## 2. Add it to your own website backend

1. Open a terminal in **your website project** and install the lightweight client SDK (works on Node.js 20, 22 and 24):

```sh
npm install @flaretask/sdk
```

2. Copy `TASK_PLATFORM_API_URL` and `TASK_PLATFORM_API_KEY` from `my-jobs/.env.local` (or run `npm run env` inside `my-jobs` to print them) into your website’s `.env.local` and your hosting provider’s environment settings (such as Vercel, Cloudflare or Railway).
3. Call `await tasks.trigger("report.summary", { rows: [10, 20] })` inside any Server Action or API route!

> [!WARNING] Keep `TASK_PLATFORM_API_KEY` on the server only
> Anyone holding your project API key can trigger jobs on your account. Never put it in browser code, never prefix it with `NEXT_PUBLIC_` or `VITE_`, and never commit `.env.local` to Git.

## Next steps: show live progress & organize your code

Right now your website triggers the job and gets back a `runId`. Next, learn how to:
- **Show a "Processing…" state and display the final answer in React**, or put `workers/` directly inside your Next.js repo so you get automatic TypeScript autocomplete → **[Next.js full-stack guide](./nextjs)**
- **Call Resend, OpenAI or Stripe using runtime secrets** → **[API keys & secrets](./secrets)**
