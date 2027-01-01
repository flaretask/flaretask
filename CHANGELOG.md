# Changelog

## 0.2.1 · 2027-01-01

- The project generator, CLI and local launcher now check Node.js before creating files or starting Miniflare. Unsupported versions show the current version and how to switch to Node.js 24. The minimum remains 22.19.0.
- New projects include an `.nvmrc` for Node.js 24. If you already created a project with 0.2.0, switch to Node.js 24 in that directory and run `npm run dev` again. Keep your existing files.

## [0.2.0 · Developer Preview](https://github.com/flaretask/flaretask/releases/tag/v0.2.0) · 2027-01-01

- Run a complete local project with a Worker, scheduler, Dashboard, emulated storage and a Node executor. The website download and project generator share one template.
- Discover typed tasks and durable workflows in the packaged SDK. The tour covers concurrent jobs, retries, cancellation and event-driven approval.
- Replay a run using the original input and release, or supply changes. Follow the link back to the source run and inspect execution attempts.
- Plan an isolated Cloudflare deployment, check readiness, manage credentials and review upgrades and destruction. Live provisioning is still a preview.
- Publish all seven packages on npm. Start a project with `npm create flaretask@latest my-jobs` or add the [SDK](https://www.npmjs.com/package/@flaretask/sdk) and [CLI](https://www.npmjs.com/package/@flaretask/cli) to an existing project.
- Include English and Chinese guides, a Trigger.dev migration walkthrough and offline integration examples.

### Upgrade notes

The production template disables development helpers. Use explicit remote connection settings. The self-hosted agent command is now `flaretask-agent start` or `node apps/self-hosted-agent/dist/cli.js`. Importing the library no longer starts a runner. The SQL scheduler adds a nullable replay source field for existing runs. Read [managed scheduling](docs/managed-containers.md) before migrating an older Container application.
