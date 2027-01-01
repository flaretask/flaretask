# Changelog

## [0.2.0 · Developer Preview](https://github.com/flaretask/flaretask/releases/tag/v0.2.0) · 2027-01-01

- Run a complete local project with a Worker, scheduler, Dashboard, emulated storage and a Node executor. The website download and project generator share one template.
- Discover typed tasks and durable workflows in the packaged SDK. The tour covers concurrent jobs, retries, cancellation and event-driven approval.
- Replay a run using the original input and release, or supply changes. Follow the link back to the source run and inspect execution attempts.
- Plan an isolated Cloudflare deployment, check readiness, manage credentials and review upgrades and destruction. Live provisioning is still a preview.
- Package the CLI, local runtime, agent, supervisor, SDK, protocol and project generator. Test fresh installs from tarballs and ZIPs.
- Include English and Chinese guides, a Trigger.dev migration walkthrough and offline integration examples.

### Upgrade notes

The production template disables development helpers. Use explicit remote connection settings. The self-hosted agent command is now `flaretask-agent start` or `node apps/self-hosted-agent/dist/cli.js`. Importing the library no longer starts a runner. The SQL scheduler adds a nullable replay source field for existing runs. Read [managed scheduling](docs/managed-containers.md) before migrating an older Container application.
