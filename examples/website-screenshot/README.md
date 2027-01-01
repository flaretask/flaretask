# Capture an offline page with Playwright

`website.screenshot` runs on the trusted `self-hosted:screenshots` pool. It renders a small trail guide in a fresh Chromium context and attaches `trail-guide.png` to the run. The output contains the filename, width, height, byte count and SHA-256 digest. This image came from a local run.

![A sample trail guide with a sunset over a forest lake](./trail-guide.png)

## Run the demo locally

Use Node.js 24 (minimum 22.19.0) and the full FlareTask checkout. Run commands from the repository root. If needed, prepare the workspace with `npm ci` and `npm run build` first. The checkout already supplies `playwright-core`. The browser must be installed separately on the machine that runs the task.

The example looks for standard system installations of Chrome or Chromium on Linux, macOS and Windows, then for the Chromium executable known to Playwright. See `browserPath()` for the paths. Use a non-root account with Chromium sandbox support and the browser's system libraries installed. If Chromium cannot start, check the installation and sandbox support on the runner.

```sh
node --import tsx packages/cli/src/index.ts scan --cwd examples/website-screenshot
node --import tsx packages/cli/src/index.ts build --cwd examples/website-screenshot
node --import tsx examples/website-screenshot/smoke.ts --save
```

The last command builds and publishes the task inside a temporary Miniflare environment. It creates disposable project and runner credentials, connects a real one-slot agent over loopback and verifies that the schema rejects unsupported inputs. Then it runs the task, downloads the artifact and checks the PNG signature, dimensions, size and digest. It shuts down the agent and discards the local environment. `--save` replaces the sample PNG next to this README. Omit it to verify without saving a file.

## Change the screenshot

The default input is `{}`. A title may contain 1 to 40 characters after trimming. Choose `forest` or `dusk` for the theme.

```json
{
  "title": "A walk before sunset.",
  "theme": "dusk"
}
```

The HTML and SVG live in `workers/template.ts`. Only the title is interpolated as escaped text. The theme selects a fixed color palette. The task rejects URL and HTML fields. Page scripts, service workers, downloads and network access are disabled. The agent still needs access to the control plane for the release bundle, callbacks and artifact upload.

## Use your own trusted runner

1. Register `self-hosted:screenshots` for a dedicated test project and start the agent in process mode with one slot. Follow the [runner setup guide](../../apps/website/content/en/runners.md). Install Chromium on this runner. The dependency bundle includes Playwright, while the browser executable stays on the host.
2. Set `TASK_PLATFORM_API_URL`, `TASK_PLATFORM_PROJECT_ID`, `TASK_PLATFORM_ENV` and `TASK_PLATFORM_API_KEY` for the test environment. The deploy command publishes this example as the default release there. Use an isolated project so existing task catalogs stay intact.
3. Deploy and submit the sample. The JSON quoting below works in Bash.

```sh
node --import tsx packages/cli/src/index.ts deploy --cwd examples/website-screenshot
node --import tsx packages/cli/src/index.ts trigger website.screenshot --input '{"theme":"dusk","title":"A walk before sunset."}'
```

Open the run in the dashboard and select **Artifacts** to download the PNG. If it stays queued, check the agent connection, the allowed project and available slots in `self-hosted:screenshots`. Restrict the pool to trusted code. The agent runs tasks as child processes under its own operating system account.
