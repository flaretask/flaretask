# Command line reference

Use the FlareTask CLI to inspect, build and publish tasks, connect a development machine, or sync runtime secrets. `flaretask` and `task-cli` invoke the same executable.

## Choose the right CLI

The [starter](./quickstart) includes a small CLI for `scan`, `build`, `deploy` and local `dev`. Use its npm scripts as provided. `npm run dev` starts the scheduler, executor and Dashboard. `npm run deploy` keeps the remote default release unchanged.

## Install the full CLI from npm

Use Node.js 24 (minimum 22.19.0). In an existing application that defines tasks, install the [SDK](./trigger) as a runtime dependency and the [full CLI](https://www.npmjs.com/package/@flaretask/cli) as a development dependency.

```sh
npm install @flaretask/sdk
npm install --save-dev @flaretask/cli
npm exec -- flaretask help
```

You can call `flaretask` directly in npm scripts. In a terminal, prefix the command with `npm exec --`, as in `npm exec -- flaretask doctor`. For a one-off command without a project installation, run `npm exec --package=@flaretask/cli@latest -- flaretask help` outside the starter.

## Run from source

To work on FlareTask itself or provision Cloudflare resources, run these commands from the [source repository](https://github.com/flaretask/flaretask) root.

```sh
npm ci
npm run build
node packages/cli/dist/index.js help
npm exec --offline -- flaretask scan --cwd examples/nextjs-invoice
```

The published CLI can deploy tasks to an existing control plane. The infrastructure scripts for `npm run cloud` live in the source repository.

## Commands

| Command | Purpose | Control plane connection |
| --- | --- | --- |
| `flaretask help` | Show usage. Running the CLI without a command also displays help | None |
| `flaretask init [dir]` | Scaffold a project in the selected directory | None |
| `flaretask doctor` | Check the local development setup | None |
| `flaretask trigger TASK --input JSON [--release ID]` | Submit an input and optionally pin a published release | HTTP |
| `flaretask runs list [--limit N]` | List recent runs | HTTP |
| `flaretask runs inspect ID` | Read current status and result | HTTP |
| `flaretask runs cancel ID` | Request cancellation | HTTP |
| `flaretask runs retry ID --yes [--input JSON] [--latest]` | Replay as a new run, optionally replacing the entire input or selecting the default release | HTTP |
| `flaretask logs ID [--follow]` | Read the logs for a run, optionally following updates | HTTP |
| `flaretask agent start` | Start a configured self-hosted runner | WebSocket |
| `flaretask agent status` | Check configuration and service health. This does not prove a runner is connected | HTTP |
| `flaretask secrets list` | List secret metadata | HTTP |
| `flaretask secrets set NAME --from-env VARIABLE` | Set a secret from the named process variable | HTTP |
| `flaretask scan [--cwd DIR]` | Print JSON describing discovered tasks, dependencies, duplicate IDs and restricted imports | None |
| `flaretask build [--cwd DIR] [--out DIR]` | Bundle code and dependencies, load the tasks in a child process and generate a manifest | None |
| `flaretask deploy [--cwd DIR]` | Build again, reuse a matching release or publish a new default | HTTP |
| `flaretask dev [--cwd DIR] [--pull]` | Start the local playground in a generated starter. In other projects or with `--pull`, join a development pool and load the latest source on each attempt | Local or WebSocket |
| `flaretask secrets sync [--cwd DIR] [--env-file FILE] [--pools LIST] [--dry-run]` | Write variables from a file one at a time | HTTP unless previewing |

The default working directory is npm's `INIT_CWD` if set, otherwise the current directory. Both `--cwd` and `--out` resolve from that starting point. `--env-file` resolves from the selected project root and defaults to `.env`. Pass full pool IDs separated by commas to `--pools`. Separate flags from values with a space, as in `--cwd DIR`.

## Inspect and publish

From the application directory, check [task discovery](./config) and the build output before deploying. Set the [target environment and project credentials](./deployment) before the last command.

```sh
npm exec -- flaretask scan
npm exec -- flaretask build --out ./build-preview
npm exec -- flaretask deploy
```

Check `allTaskIds`, `trackedSourceFiles` and `diagnostics` in the scan result. Duplicate task IDs and restricted imports cause a nonzero exit. The build also checks that the bundle exports tasks. Without `--out`, it uses a directory under the system temporary folder. Deploy always performs a fresh local build.

The scanner discovers [`workflow()`](./workflows) alongside ordinary tasks. Confirm each workflow's manifest entry includes `workflow: true` and that the release includes any child referenced by `ctx.run`. In dev, resuming a workflow loads your current source. Keep the order of waits stable until the run finishes.

The deployment result includes `releaseId`, `reusedExisting`, `taskContentHash` and `manifest`. A reused release leaves the current default unchanged. See [Deployments and rollbacks](./deployment).

## Submit a run and follow it

Use the control plane credentials for the intended environment. The following shell example assumes that `report.summary` is on its default release. For a [starter](./quickstart) release, add `--release ID` with the ID from `.flaretask/release.json`.

```sh
flaretask trigger report.summary --input '{"rows":[2,3]}'
flaretask runs list --limit 5
```

Copy the returned run ID into `RUN_ID` in your shell.

```sh
flaretask runs inspect "$RUN_ID"
flaretask logs "$RUN_ID" --follow
```

Check the run before using `runs retry`. It creates a new run with the saved input and release. The `--yes` flag confirms the action. External writes may repeat. See [replay](./runs).

## Cloud commands from source

With a source checkout, use `flaretask plan --name NAME` or `flaretask doctor --name NAME` to inspect a named installation. The corresponding operations are `setup`, `upgrade` and `destroy`. Read the [deployment guide](./deployment) for the underlying script, state files and confirmation flags.

## Environment variables

| Name | Used by | Value |
| --- | --- | --- |
| `TASK_PLATFORM_API_URL` | Remote CLI commands and server SDK | Control plane origin without `/v1` |
| `TASK_PLATFORM_API_KEY` | Remote CLI commands and server SDK | Server credential for the target project and environment |
| `TASK_PLATFORM_PROJECT_ID` | `build`, `deploy`, `dev` | Set the matching project ID explicitly for remote deployment |
| `TASK_PLATFORM_ENV` | `build`, `deploy`, `dev` | Set the environment explicitly for remote deployment. Use a nonproduction environment for `dev` |
| `TASK_PLATFORM_WS_URL` | `dev` | Full connection URL. Defaults to `ws://127.0.0.1:8787/v1/pools/dev:local/connect` |
| `TASK_PLATFORM_DEV_TOKEN` | `dev` | Remote development requires a nonproduction project credential with permission to connect. The default is for the local launcher |
| `TASK_PLATFORM_RELEASE_ID` | Server SDK | Preferred release ID |
| `TASK_PLATFORM_CONTENT_HASH` | Server SDK | Select a release by task content |

The CLI does not automatically load your application's `.env` file. The file passed to `secrets sync` provides values to upload. Authentication comes from the process environment. Before using a remote endpoint, verify its address and the project and environment bound to the key. Setting `TASK_PLATFORM_ENV` alone cannot change that binding.

## Local development and secret previews

```sh
npm exec -- flaretask dev --pull
```

With `--pull`, the full CLI connects to an existing development pool. Start the control plane and publish a release separately. Press Ctrl+C to stop the runner and terminate local attempts. See [Runners](./runners).

```sh
flaretask secrets sync --env-file .env.tasks --pools cloudflare --dry-run
```

A dry run only previews parsed names. Review the list before following the upload steps in [Runtime secrets](./secrets).
