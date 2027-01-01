# Contributing to FlareTask

Start with [your first local run](README.md) and [the architecture walkthrough](docs/architecture.md). Use Node.js 24 or a supported Node release starting at 22.19.0. Work in a trusted checkout.

```sh
npm ci
npm run build
npm run typecheck
npm test
```

## Find the component

| Change | Source | Fast check |
| --- | --- | --- |
| Protocol and SDK | `packages/protocol` and `packages/sdk` | `npm test -- tests/sdk-boundaries` |
| Task scan, build, deploy and runner | `packages/cli` | `npm test -- tests/cli-operations tests/01-` |
| Scheduler and Dashboard | `apps/control-plane` | `npm run test:workflows` |
| Managed and self-hosted execution | `apps/runtime-supervisor` and `apps/self-hosted-agent` | `npm test -- tests/runtime-boundaries` |
| Website and docs | `apps/website` | `npm run site:check` |
| Starter and project creation | `apps/website/starter.mjs`, `packages/local`, `packages/create-flaretask` | `npm run build && npm run test:first-run` |
| Cloud operations | `scripts/cloud.mjs` and `scripts/cloud-provider.mjs` | `npm run test:cloud-cli` |

## Prepare a change

1. Include a minimal reproduction or a failing test. For a protocol change, cover version skew, rejected messages and recovery.
2. Keep public-facing docs in English and update the corresponding Chinese pages. Check the actual output of commands in a clean folder.
3. Run the relevant checks and `npm run test:packages` for package changes. See [testing](docs/testing.md) for the difference between simulated and live results.
4. Explain user impact, data migration, rollback and verification in your pull request. Keep unrelated formatting and generated output out of the diff.

Use local fixtures by default. Never use a real project key or deployment record in a fixture. Do not run cloud operations against someone else's account. Follow the [code of conduct](CODE_OF_CONDUCT.md) and [security reporting process](SECURITY.md). Contributions are accepted under the [MIT license](LICENSE).
