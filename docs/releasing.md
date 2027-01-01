# Prepare a FlareTask release

The seven public packages launched at `0.2.0`. For installation, see the [quickstart](https://flaretask.dev/docs/quickstart). This guide covers subsequent releases and first publication of any new package names.

A GitHub preview, a push, a version tag and a release dry run leave npm unchanged. Keep the GitHub repository variable `NPM_PUBLISH_ENABLED` unset for previews. The only automated publication path is a manually dispatched [release workflow](../.github/workflows/release.yml) with a reviewed tag and an approved `npm-release` environment.

## Check the candidate locally

Use Node 24 in a clean Git checkout. Change the root version, all seven package versions, internal dependency pins, the CLI version banner, lockfile and changelog together. The release workflow accepts stable `X.Y.Z` versions. Keep the repository URL and each package's workspace directory accurate for provenance.

```sh
node scripts/npm-release.mjs check
npm ci
npm run check:release
```

The first command prints the exact names, versions and expected archive filenames. It checks the lockfile and requires the root, control plane, website and other workspaces outside this list to remain private. The full check builds the project, tests the local experience and integrations, and prepares the site, source and npm archives. Source packaging includes tracked and nonignored untracked files. Review the contents in a clean checkout before distribution.

To rerun only the npm packaging checks after building, use `npm run test:packages`. This packs each workspace, verifies the file list, checks package integrity, installs the seven archives together in an empty directory, and runs both project templates and the local demo. Use `npm run test:packages -- --no-export` for a test without copying candidates into `dist/npm/`.

| Order | Package | Internal dependencies at the release version |
| --- | --- | --- |
| 1 | `@flaretask/protocol` | None |
| 2 | `@flaretask/sdk` | Protocol |
| 3 | `@flaretask/runtime-supervisor` | Protocol |
| 4 | `@flaretask/agent` | Protocol, runtime Supervisor |
| 5 | `@flaretask/local` | None, the local runtime is bundled |
| 6 | `create-flaretask` | None, the starter is bundled |
| 7 | `@flaretask/cli` | Protocol, SDK, agent, project generator |

The directory `dist/npm/<version>/` must contain exactly seven `.tgz` files and `release.json`. The manifest records each filename, byte count and npm SHA-512 integrity value in publication order. Inspect the tarball contents, README files, license notices, binaries, bundled starter and source maps. To verify the files against the manifest and print its SHA-256 digest, substitute the selected version in this example.

```sh
node scripts/npm-release.mjs verify dist/npm/0.2.0 0.2.0
```

## Package a GitHub preview

The last step of `npm run check:release` runs `npm run pack:preview`. It verifies the npm manifest and compares the starter in the website, site ZIP and project generator. Attach only the following files from `dist/` to the reviewed commit's GitHub pre-release.

- `flaretask-starter.zip` is the first-run project.
- `FlareTask-source-<version>.zip` contains the reviewed source tree.
- `FlareTask-packages-<version>.zip` contains seven candidate tarballs and their integrity manifest.
- `FlareTask-website.zip` contains the standalone documentation site and a generic Worker configuration.
- `SHA256SUMS.txt` lists the hashes of those four downloads. Verify with `sha256sum -c SHA256SUMS.txt` in a directory containing all five files.

When testing the package ZIP manually, follow the [local runtime note](../packages/local/README.md) for the root `ws` override. The starter and the package test include it. Recheck Miniflare's dependency pin before each release.

Compare the published starter digest to the website download and update the pin in [the examples](https://github.com/flaretask/examples). Verify a fresh clone using `npm ci`, `npm run setup` and `npm test` there.

## Run an npm preview

In GitHub Actions, select **Prepare and publish packages** and choose **Run workflow**. Keep `dry-run` selected and the confirmation blank. Download `verified-packages-<attempt>`. Compare the extracted manifest's digest with the workflow summary and verify its archives as above. A dry run has no npm write credential, requests no deployment approval and never invokes a publish command.

Before a public release, check all six OS and Node combinations in CI, the screenshot example, a disposable Cloudflare deployment, upgrade, rollback and cleanup. Keep account identifiers, resource receipts and cost records private. A preview can ship the website and downloadable starter independently of npm.

## Check ownership and configure trusted publishing

1. Confirm that [the repository](https://github.com/flaretask/flaretask) is public, enable private security reporting and protect release tags against replacement. Confirm publishing rights for all six names under the `@flaretask` npm scope and the separate unscoped `create-flaretask` name. A registry 404 cannot prove a name is available or reserved.
2. For a new name, follow npm's [scoped](https://docs.npmjs.com/creating-and-publishing-scoped-public-packages/) or [unscoped](https://docs.npmjs.com/creating-and-publishing-unscoped-public-packages/) publication instructions with two-factor authentication. Use only approved artifacts in dependency order. For [staged publishing](https://docs.npmjs.com/staged-publishing/), wait for validation and approve the reviewed version. A `0.0.0-stage` placeholder is insufficient. Verify the public tarball and its integrity before releasing dependent packages. The automated workflow stops before any npm write if a package is missing. It cannot claim names or configure trust.
3. Create the [GitHub environment](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) `npm-release`. Allow only reviewed version tags, disable administrator bypass and add at least one individual **User** as a required reviewer. For a single maintainer, leave **Prevent self-review** off so the designated maintainer can approve a separate deployment step. The workflow checks the [environment rules](https://docs.github.com/en/rest/deployments/environments#get-an-environment) and [approval history](https://docs.github.com/en/rest/actions/workflow-runs#get-the-review-history-for-a-workflow-run) with the run's read-only Actions permission. Missing rules, team-only reviewers, failed API reads or no matching approval block publication.
4. Configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) separately on each package. Choose GitHub Actions, owner `flaretask`, repository `flaretask`, workflow filename `release.yml` and environment `npm-release`. Allow direct publishing. Use a GitHub-hosted runner with npm 11.5.1 or newer. Configure trust close to the release because npm expires an unvalidated new configuration after two days. Do not add npm tokens to this workflow.
5. Once ownership, approval rules and trusted publishing are ready, set the repository **Actions variable** `NPM_PUBLISH_ENABLED` to the exact value `true` for the release window. Creating the variable does not start a release.

## Publish a reviewed version

Select the exact tag, for example `v0.2.0`, in the manual dispatch. Choose `publish` and enter the same full tag in **confirm**. A branch named like a tag, mismatched version, different repository or missing opt-in fails the check. The verification job builds fresh artifacts. Inspect **this run's** summary and artifact before approving the environment.

The publication job downloads only that attempt's artifact. It rechecks the manifest digest and every archive before querying public npm metadata for all packages. A conflicting version, unreadable metadata, missing package or potential downgrade of `latest` stops the batch. An existing version with identical integrity is skipped. The job publishes remaining archives in order with public access, provenance, OIDC and lifecycle scripts disabled. Only the publication job receives the OIDC permission. The workflow runs no dependency installation or build in that job.

## Recover and verify

- Publication across seven packages is not atomic. If a run stops halfway, compare registry integrity values with the reviewed manifest. Inspect the cause and dispatch a fresh run against the same protected tag. Recheck the candidate before approval. A conflicting immutable version requires a new patch release.
- After a release, unset `NPM_PUBLISH_ENABLED`. Confirm all seven versions, public access, provenance and `latest` tags in the registry. A matching existing version is skipped without changing its tags.
- Run the [public registry checks](testing.md#website-and-starter) for `npm create flaretask@latest my-jobs` and a separate installation of the full CLI. Confirm the documentation, release notes and website download before announcing availability.
