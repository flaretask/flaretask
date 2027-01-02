# Run your first task

Let’s run a real background job on your computer first. You’ll send FlareTask two numbers (`2` and `3`), and when **2.50** appears, everything works. No Cloudflare account, credit card or Docker required.

## 1. Open your terminal

Install [Node.js 24](https://nodejs.org/en/download) if you don’t have it yet (npm comes included). On macOS, open **Terminal**. On Windows, open **PowerShell** or **Command Prompt**. If you just installed Node.js, open a fresh terminal window so the new version takes effect.

## 2. Create and start your project

Run one line at a time. When npm asks to install `create-flaretask`, type `y` and press Enter. When asked to pick a template, press Enter to choose the default starter.

```sh
npm create flaretask@latest my-jobs
cd my-jobs
npm run dev
```

Here is what just happened inside the new `my-jobs` folder:
- `workers/report.ts` defines a background task named `report.summary`.
- `trigger.ts` acts like your website—it sends `[2, 3]` to `report.summary`.
- `npm run dev` starts a local FlareTask engine + Dashboard on your machine and runs the example automatically.

## 3. See the result

Look for **Succeeded** and **2.50** in your terminal. Your browser also opens the local **Dashboard** (if it didn’t open automatically, click the Dashboard URL printed in the terminal). Click **report.summary** to see the JSON result:

```json
{ "count": 2, "mean": "2.50" }
```

`count` is how many numbers were sent, and `mean` is their average.

Press **Ctrl+C** in the terminal whenever you want to stop the local server. Everything you created stays in `my-jobs`. Next, you can [deploy this task to your own Cloudflare account](./deploy) or [edit the task code on your computer](./customize).

## If something got in the way

- **"`npm` is not recognized" or "Node.js version is too old".** Run `node -v` in a new terminal window. The local runner needs **Node.js 24** (minimum `22.19.0`). See [how to switch Node versions in seconds](./troubleshooting).
- **"`my-jobs` already exists".** If you already created the folder earlier, just run `cd my-jobs` and `npm run dev`. To start clean, pick a new folder name like `my-first-jobs`.
- **Prefer a ZIP download instead of `npm create`?** [Download the starter ZIP](/flaretask-starter.zip), unzip it, open a terminal inside `flaretask-starter`, and run:

```sh
npm install
npm run dev
```
