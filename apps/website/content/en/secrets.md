# Runtime secrets

FlareTask stores runtime variables by project and environment. Specify the execution pools allowed to receive each secret and access its value through `process.env` inside your task.

## Choose a scope

| Setting | Pools that receive the secret |
| --- | --- |
| `--pools cloudflare` | Managed pool only |
| `--pools self-hosted:render` | The specified self-hosted pool only |
| `--pools cloudflare,self-hosted:render` | Both named pools |
| Omit `--pools` or send `allowedPools: null` | All nondevelopment pools in this project environment |
| Send `allowedPools: []` through the API | No pools |

Pool IDs match exactly. The platform withholds stored secrets from `dev:*` runners even if you list them explicitly. Other tasks running in the same pool and project environment can also receive the value. Use separate pools for tasks with different trust requirements.

## Preview and sync

Create a dedicated `.env.tasks` file containing only variables your tasks need. Exclude it from version control. Keep deployment API keys, runner tokens and the control plane signing secret out of this file.

```dotenv
RECEIPT_REGION=eu
export RECEIPT_PREFIX="Invoice #"
```

Set `TASK_PLATFORM_API_URL` and `TASK_PLATFORM_API_KEY` for the target environment in your shell. Run the preview first, review the names in `synced`, then run the second command.

```sh
flaretask secrets sync --env-file .env.tasks --pools self-hosted:render --dry-run
flaretask secrets sync --env-file .env.tasks --pools self-hosted:render
```

The preview parses the local file without checking remote credentials or pool IDs. Sync writes one variable at a time and replaces both the value and pool permissions of an existing name. If the operation stops on an error, earlier writes remain in place. Omitting a name from the file does not delete the stored value.

Names must match `[A-Za-z_][A-Za-z0-9_]*`. The parser accepts blank lines, comments, `export`, single quotes and double quotes. Double-quoted values support `\n`, `\r` and `\t` escapes. The last occurrence of a name wins. Invalid lines are skipped. Avoid multiline values and variable expansion.

## Read a secret inside a task

```ts
import { AbortTaskRunError, task } from "@flaretask/sdk"

export const checkReceiptConfig = task({
  id: "receipt.check-config",
  pool: "self-hosted:render",
  async run() {
    if (!process.env.RECEIPT_REGION) {
      throw new AbortTaskRunError("Missing RECEIPT_REGION")
    }
    return { configured: true }
  },
})
```

Read configuration in `run` so that importing the module at build time does not require production credentials. Return only the result of the configuration check. Keep secret values out of logs, error messages and task output.

## Inspect and delete

```sh
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/secrets"
```

The list returns only `name`, `allowedPools` and `updatedAtMs`. To update one secret, send `PUT /v1/secrets/{name}` with a JSON object containing a string `value` and optional `allowedPools`. Specify the intended authorization scope on every update.

After confirming that no task depends on the variable, remove it by name.

```sh
curl -fsS -X DELETE -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/secrets/RECEIPT_REGION"
```

## Rotation and recovery

The control plane encrypts values with AES-256-GCM using a key derived from `JWT_SIGNING_SECRET`. D1 stores the ciphertext and a random IV. Authorized managed and self-hosted runners can access the plaintext. The Supervisor passes it to the task child process over standard input.

Updating or deleting a secret cannot recall values already delivered. Queued tasks may also hold cached values. To rotate a third-party credential, sync a new value and run a verification task before retiring the old credential. If a value leaks, revoke it immediately at its issuer. Before changing the control plane signing secret, plan to migrate or reimport stored values so they remain decryptable.
