# Security policy

## Reporting

Please report suspected vulnerabilities privately to a maintainer through the repository's **Security → Report a vulnerability** option when available, or use a private channel with the project owner. Do not post credentials, private deployment records, payloads or a working exploit in a public issue. Include the affected revision, impact, prerequisites, sanitized evidence and steps to reproduce in an isolated local environment. Security triage currently targets the latest development line. Maintainers should enable private reporting and test the contact path before public launch.

## Supported deployment model

A deployment serves a trusted team running its own code. Use separate installations and credentials for independent trust domains. A Node child process has host privileges. The agent's Docker reconciliation option does not sandbox each task. Do not accept arbitrary code uploads from strangers.

- Review task modules, configuration files, dependencies and build scripts before running scan, build or dev. Development mode triggers a run on save. Local tasks can contact external services. Use test data.
- Expose only the Worker API to clients. Keep the Supervisor and its cache on private infrastructure. Use a dedicated unprivileged OS identity for agents. Restrict host filesystem access, network egress and capacity.
- Keep project keys on servers. Use scoped access for the intended environment. Protect runner URLs, signed downloads, local Dashboard links and the secrets in `.local-data/`. Never paste these into an issue. Store and back up deployment state privately.
- The local playground listens on loopback. Do not expose it through a tunnel or port forwarding. The session key rotates on restart. The separate maintainer launcher uses development-only defaults. Never deploy with runner authentication bypass enabled.
- Treat task inputs, outputs, logs and artifacts as sensitive. Verify retention for all stores, including R2, D1, backups and local history. The scheduler's hot retention setting does not delete every archived object.
- Keep a unique signing secret per installation. Verify backups before changing it. The signing secret is also used by the secrets vault. Replacing it without a migration can prevent decryption.
- Design tasks for retries. Reruns and recovered attempts may repeat side effects. Use durable idempotency keys when calling payment, email or provisioning services.

## If a credential leaks

Revoke or rotate the affected key, replace copies in consumers, inspect access and deployment logs, and assess any exposed payloads or artifacts. Follow the [key rotation and recovery guide](docs/cloud-deployment.md). Removing a secret from a file does not remove prior copies.
