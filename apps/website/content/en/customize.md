# Change the example

Before writing a brand-new task, let’s make two tiny edits so you can feel the edit-save-deploy loop: first send new numbers, then add a `total` field to the task’s answer.

## 1. Change the input numbers

Inside `my-jobs`, start the local dev server again if it isn’t running:

```sh
npm run dev
```

Open the `my-jobs` folder in VS Code, Cursor or any editor. Open `trigger.ts`, find `rows: [2, 3]` and change it to `rows: [4, 8]`. Hit **Save**.

Watch your terminal: FlareTask automatically re-runs the task on save and prints **6.00** (the average of `4` and `8`).

## 2. Change what the task returns

Now open `workers/report.ts`. Find the `return` line inside `run` and add `total: sum` at the end:

```ts
return { count: rows.length, mean: (sum / rows.length).toFixed(decimals), total: sum }
```

Save `workers/report.ts` and look at the terminal or browser Dashboard—the output immediately updates to:

```json
{ "count": 2, "mean": "6.00", "total": 12 }
```

> [!TIP] How the two files fit together
> - `workers/report.ts` is **the background worker**—it defines what the job does and runs on Cloudflare.
> - `trigger.ts` is **the caller**—in a real product, your Next.js Server Action or backend API plays this role and passes whatever data your user submitted.

## 3. Publish your update to Cloudflare

Press **Ctrl+C** to stop `npm run dev`. If you already [deployed to Cloudflare](./deploy), push your updated task live and test it with these three commands (run one after another):

```sh
npm run deploy
npm run trigger
npm run dashboard
```

Open the latest **report.summary** run in the cloud Dashboard and you’ll see `"total": 12`. Next, let’s [trigger this cloud task from your own app](./connect)!
