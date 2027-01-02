# Call external APIs & manage secrets

Real background jobs almost always talk to outside services—sending transactional emails with Resend, generating text or embeddings with OpenAI, or syncing data to Supabase.

Because your tasks execute inside Cloudflare Containers (not on your Next.js server), **variables in your website’s `.env.local` are not automatically copied to Cloudflare**. Instead, you store task API keys once as **FlareTask runtime secrets**, and FlareTask injects them into `process.env` whenever your task runs.

## 1. Add an API key to your cloud project

Let’s add a `RESEND_API_KEY` (or `OPENAI_API_KEY`). You can do this in the browser or from your terminal:

### Option A: Add it in the Dashboard *(easiest)*

1. Inside your task project (`my-jobs` or your app repo), open the cloud Dashboard:

```sh
npm run dashboard
```

*(If you installed `@flaretask/cli` in an existing app, run `npx flaretask dashboard`.)*
2. Open the **Secrets** tab.
3. Enter the variable name (for example `RESEND_API_KEY`), paste the secret value, and click **Save**.

Your Cloudflare tasks can read `process.env.RESEND_API_KEY` immediately—no redeploy needed!

### Option B: Sync a `.env.tasks` file from the terminal

Have several keys to upload at once? Create a dedicated `.env.tasks` file (and add `.env.tasks` to `.gitignore` so you never commit secrets):

```dotenv
RESEND_API_KEY=re_your_api_key
OPENAI_API_KEY=sk_your_api_key
```

Preview the variable names first with `--dry-run`, then upload them to your `cloudflare` pool:

```sh
npx flaretask secrets sync --env-file .env.tasks --pools cloudflare --dry-run
npx flaretask secrets sync --env-file .env.tasks --pools cloudflare
```

> [!TIP] No extra environment setup needed
> Inside a project deployed with `npm run deploy` (or `npx flaretask deploy`), `flaretask secrets` commands automatically find your cloud connection in `.flaretask/`.

## 2. Call an external API inside a task

Create `workers/email.ts` and read `process.env.RESEND_API_KEY` **inside `run()`**:

```ts
import { AbortTaskRunError, schemaTask } from "@flaretask/sdk"
import { z } from "zod"

export const sendWelcomeEmail = schemaTask({
  id: "email.welcome",
  schema: z.object({
    to: z.string().email(),
    name: z.string().min(1),
  }),
  retry: { maxAttempts: 3, initialDelayMs: 2000 },
  async run({ to, name }, ctx) {
    const apiKey = process.env.RESEND_API_KEY
    if (!apiKey) {
      throw new AbortTaskRunError("Missing RESEND_API_KEY in FlareTask secrets")
    }

    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "hello@yourdomain.com",
        to,
        subject: `Welcome, ${name}!`,
        html: `<p>Glad to have you onboard, ${name}.</p>`,
      }),
      signal: ctx.signal,
    })

    if (res.status >= 400 && res.status < 500 && res.status !== 429) {
      // 4xx config/address error: fail fast instead of wasting retries
      throw new AbortTaskRunError(`Resend rejected request (${res.status})`)
    }
    if (!res.ok) {
      // 429 or 5xx: throw a normal Error so FlareTask retries automatically!
      throw new Error(`Resend temporary error (${res.status})`)
    }

    const data = (await res.json()) as { id: string }
    ctx.logger.info("Welcome email sent", { emailId: data.id })
    return { emailId: data.id }
  },
})
```

Notice two beginner-friendly superpowers in that snippet:
- **Always read `process.env` inside `run()`** rather than at the top of the file. `flaretask build` imports your task files on your computer to check exports—reading keys inside `run()` means builds never fail when production secrets aren’t on your laptop.
- **`AbortTaskRunError` vs `new Error()`**: Throwing `AbortTaskRunError` stops immediately (great for a missing API key or bad email address), whereas throwing a normal `Error` tells FlareTask to automatically wait and retry on rate limits (`429`) or temporary `5xx` hiccups!

## 3. How secrets work during local `npm run dev`

For safety, FlareTask **never downloads cloud secrets back to local development runners**. When testing locally on your laptop:
- Tasks run in a local Node.js process that inherits your terminal’s own environment variables.
- Put your **test/sandbox** API keys in a local `.env.dev` file and start dev with `NODE_OPTIONS="--env-file=.env.dev" npm run dev` (or export the test variable in your terminal before running `npm run dev`).

## 4. List, update or restrict secrets

You can view stored secret names anytime (values are encrypted with AES-256-GCM and never echoed back):

```sh
npx flaretask secrets list
npx flaretask secrets set RESEND_API_KEY --from-env RESEND_API_KEY
```

> [!DETAILS] Advanced: restricting secrets to self-hosted pools & deleting secrets
> If you later connect [self-hosted servers](./runners) alongside Cloudflare Containers, you can control which execution pool is allowed to receive each secret:
>
> | `--pools` setting | Who receives the secret |
> | --- | --- |
> | `--pools cloudflare` | Cloudflare Containers only |
> | `--pools self-hosted:gpu` | Only runners in `self-hosted:gpu` |
> | `--pools cloudflare,self-hosted:gpu` | Both named pools |
> | Omit `--pools` | All non-development pools in this project environment |
>
> To delete a secret permanently, use the **Secrets** tab in `npm run dashboard` or call `DELETE /v1/secrets/<NAME>` via the [Secrets HTTP API](./http-releases). Rotating a key updates future attempts; already-running attempts finish with the environment they started with.
