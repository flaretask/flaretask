import fs from "node:fs";
import path from "node:path";

/**
 * Parses a standard `.env` file into key-value pairs.
 * Supports comments (`#`), `export KEY=VAL`, single/double-quoted values, and `\n`/`\r`/`\t` escapes.
 */
export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const line = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trim() : trimmed;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let rawVal = line.slice(eqIdx + 1).trim();
    if (
      (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2)
    ) {
      const quote = rawVal[0];
      rawVal = rawVal.slice(1, -1);
      if (quote === '"') {
        rawVal = rawVal
          .replace(/\\n/g, "\n")
          .replace(/\\r/g, "\r")
          .replace(/\\t/g, "\t")
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, "\\");
      }
    } else {
      // Strip inline comment preceded by whitespace on unquoted values
      const commentIdx = rawVal.search(/\s+#/);
      if (commentIdx !== -1) {
        rawVal = rawVal.slice(0, commentIdx).trim();
      }
    }

    result[key] = rawVal;
  }

  return result;
}

export interface SyncSecretsOptions {
  apiUrl: string;
  apiKey: string;
  envFilePath: string;
  /** Optional pool allow-list (e.g. `["cloudflare", "self-hosted:vps-1"]`). Omit/null = all non-dev pools. */
  allowedPools?: string[] | null;
  /** Optional whitelist of secret names to sync. */
  onlyKeys?: string[];
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
}

export interface SyncSecretsResult {
  envFilePath: string;
  synced: string[];
  skipped: string[];
  dryRun: boolean;
}

/**
 * Bulk-uploads environment variables from a `.env` file into Control Plane's
 * AES-256-GCM encrypted secrets vault (`PUT /v1/secrets/:name`).
 */
export async function syncSecretsFromEnvFile(
  options: SyncSecretsOptions
): Promise<SyncSecretsResult> {
  const absPath = path.resolve(options.envFilePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Env file not found: ${absPath}`);
  }

  const parsed = parseEnvFile(fs.readFileSync(absPath, "utf8"));
  const onlySet = options.onlyKeys && options.onlyKeys.length > 0 ? new Set(options.onlyKeys) : null;
  const apiUrl = options.apiUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const synced: string[] = [];
  const skipped: string[] = [];

  for (const [name, value] of Object.entries(parsed)) {
    if (onlySet && !onlySet.has(name)) {
      skipped.push(name);
      continue;
    }

    if (!options.dryRun) {
      const res = await fetchImpl(`${apiUrl}/v1/secrets/${encodeURIComponent(name)}`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify({
          value,
          allowedPools: options.allowedPools ?? null,
        }),
      });
      if (!res.ok) {
        throw new Error(`Failed syncing secret "${name}" (${res.status}): ${await res.text()}`);
      }
    }
    synced.push(name);
  }

  return {
    envFilePath: absPath,
    synced: synced.sort(),
    skipped: skipped.sort(),
    dryRun: Boolean(options.dryRun),
  };
}
