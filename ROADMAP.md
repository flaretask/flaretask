# Release roadmap

The current preview targets developers running trusted jobs on their own infrastructure. We prioritize the first successful run, an understandable execution path and reversible operations.

## Before publishing the preview

- [x] Ship the same working TypeScript template in the website ZIP and project generator.
- [x] Test installation from the final tarballs and ZIP. Check the Dashboard link, reload, rerun, approval and reset paths.
- [x] Document the architecture, runner trust boundary, credential lifecycle and recovery steps.
- [x] Verify setup, upgrade, managed smoke tests, rotation, revocation and teardown in a disposable Cloudflare deployment using a pinned image. Reconcile resource IDs. See [preview checks](docs/preview-checks.md).
- [ ] Verify the default Docker build and push path in a disposable installation and reconcile actual Cloudflare charges.
- [ ] Run the OS and Node CI matrix on the intended repository, confirm npm ownership and package names, configure publishing and private reporting, and review the public source archive.

## Before recommending production use

- [ ] Run a 10,000-job batch, 24–72 hour soak tests, repeated network interruptions and upgrades with active jobs. Publish sanitized timings, queue delay percentiles, error rates and costs.
- [ ] Provide per-project budgets for shared capacity, storage lifecycle controls and verified backup restoration.
- [ ] Expand Dashboard telemetry with live capacity, queue delay percentiles, workflow relationships, usage estimates and key administration.
- [ ] Validate a representative production migration with its owners, including idempotency and rollback. Add more deployment profiles for browser workloads.

Report the use case and a small reproduction when proposing a feature. Avoid promising a delivery date until there is a tested implementation.
