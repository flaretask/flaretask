# Prepare a release

Build from a clean source checkout using Node 24. The workspace root, Worker, examples and website stay private on npm. The seven public packages use the same version and exact internal dependencies. Update versions, internal references, the CLI version text, lockfile and changelog together.

```sh
npm ci
npm run check:release
```

Run the release command in a Git checkout. A source ZIP still supports the build, local demo and package tests. The local check includes the site dry run, fresh ZIP installation, independent package installation and source hygiene. Check the output under `dist/`. The source script includes tracked **and nonignored untracked** files. Run it only from a reviewed checkout. Its pattern checks supplement manual review. The website archive contains static assets and the starter download. Review any additional third-party notices before distribution.

## First publication

1. Verify that the [source repository](https://github.com/flaretask/flaretask) is public, enable private security reporting and check each package’s repository URL and workspace directory. Confirm the npm organization and package names. Do not announce `npm create flaretask@latest` until the registry package works from a new folder.
2. Configure the protected `npm-release` environment and each package's npm trusted publisher for `release.yml`. Bootstrap package ownership through the organization's approved first-publish process if required. Use a compatible npm CLI. Do not store tokens in the repository.
3. Verify all six OS and Node combinations, the screenshot example, offline integration checks and a disposable Cloudflare installation. Record the verified release ID, upgrade and rollback results, teardown evidence and costs privately.
4. Dispatch the release workflow with an empty confirmation to obtain the exact tarballs for inspection. For publication select a reviewed version tag matching the root version and enter the full tag as confirmation. Approval is controlled by the repository environment. The job publishes the verified archives in dependency order. A push or tag alone never publishes.
5. If publishing stops halfway, compare the registry hashes to the reviewed archives. Never overwrite a published version. Publish only verified missing packages through an approved recovery procedure, or cut a new patch version.
6. From an unrelated empty directory, install the public packages, generate a project and run the first-run exercise again. Verify documentation links, release notes and the website download before announcing availability.
