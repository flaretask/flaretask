import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { createTasksClient } from "@flaretask/sdk";
import { RunIdSchema } from "@flaretask/protocol";

const loopback = ["127.0.0.1", "localhost", "[::1]"];
export const safeFetch: typeof fetch = (input, init) =>
  fetch(input, { ...init, redirect: "error", signal: init?.signal ?? AbortSignal.timeout(60_000) });

export function endpoint(address: string, socket = false) {
  if (!URL.canParse(address)) throw new Error("Invalid control plane URL.");
  const url = new URL(address);
  const local = loopback.includes(url.hostname);
  if (url.protocol !== (socket ? "wss:" : "https:") && !(local && url.protocol === (socket ? "ws:" : "http:"))) {
    throw new Error("Use HTTPS or WSS for remote connections. Plaintext is limited to loopback.");
  }
  if (url.username || url.password || url.search || url.hash || (!socket && url.pathname !== "/")) {
    throw new Error("Use a clean URL without credentials, query or fragment. API URLs must be origins.");
  }
  return { local, url };
}

const LOCAL_FALLBACK_KEY = ["tp", "local", "dev", "key"].join("_");

export function taskTarget() {
  const { TASK_PLATFORM_API_URL: address, TASK_PLATFORM_API_KEY: key } = process.env;
  if (!address && key) throw new Error("Set TASK_PLATFORM_API_URL explicitly when using TASK_PLATFORM_API_KEY.");
  const { local, url } = endpoint(address ?? "http://127.0.0.1:8787");
  if (!local && !key?.trim()) throw new Error("Set TASK_PLATFORM_API_KEY for this control plane.");
  return { apiUrl: url.origin, apiKey: key?.trim() || LOCAL_FALLBACK_KEY, local };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function readActiveLocalSession(projectRoot: string): { apiUrl: string; apiKey: string; local: boolean } | null {
  const sessionPath = path.join(projectRoot, ".flaretask", "local", "session.json");
  const keyPath = path.join(projectRoot, ".flaretask", "local", "dev-api-key");
  if (!fs.existsSync(sessionPath) || !fs.existsSync(keyPath)) return null;
  try {
    const stat = fs.lstatSync(sessionPath);
    if (!stat.isFile()) return null;
    const raw = JSON.parse(fs.readFileSync(sessionPath, "utf8")) as { origin?: unknown; pid?: unknown };
    if (typeof raw.origin !== "string" || typeof raw.pid !== "number" || !isProcessAlive(raw.pid)) {
      return null;
    }
    const { local, url } = endpoint(raw.origin);
    if (!local) return null;
    const devKey = fs.readFileSync(keyPath, "utf8").trim();
    if (!devKey) return null;
    return { apiUrl: url.origin, apiKey: devKey, local: true };
  } catch {
    return null;
  }
}

function parseEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function readEnvFileTarget(projectRoot: string): { apiUrl: string; apiKey: string; local: boolean } | null {
  for (const filename of [".env.local", ".env"]) {
    const filePath = path.join(projectRoot, filename);
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.nlink !== 1) continue;
    let apiUrl: string | undefined;
    let apiKey: string | undefined;
    for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?(TASK_PLATFORM_API_URL|TASK_PLATFORM_API_KEY)\s*=\s*(.*)$/);
      if (!m) continue;
      const val = parseEnvValue(m[2]!);
      if (m[1] === "TASK_PLATFORM_API_URL" && val) apiUrl = val;
      if (m[1] === "TASK_PLATFORM_API_KEY" && val) apiKey = val;
    }
    if (!apiUrl) continue;
    const { local, url } = endpoint(apiUrl);
    if (!local && !apiKey) continue;
    return { apiUrl: url.origin, apiKey: apiKey || LOCAL_FALLBACK_KEY, local };
  }
  return null;
}

async function readGuidedManifestTarget(projectRoot: string, environment?: string) {
  const envDir = environment || "production";
  const manifestPath = path.join(projectRoot, ".flaretask", ".local-data", "cloud", envDir, "manifest.json");
  const prodManifestPath = path.join(projectRoot, ".flaretask", ".local-data", "cloud", "production", "manifest.json");
  if (!fs.existsSync(manifestPath) && !(environment === undefined && fs.existsSync(prodManifestPath))) {
    return null;
  }
  const modUrl = new URL(
    import.meta.url.endsWith(".ts") ? "../../../scripts/cloud-deploy.mjs" : "./cloud/cloud-deploy.mjs",
    import.meta.url
  );
  const { savedTarget } = await import(modUrl.href) as {
    savedTarget: (root: string, opts?: { environment?: string }) => {
      apiUrl: string; apiKey: string; projectId: string; environment: string;
    };
  };
  const saved = savedTarget(projectRoot, environment ? { environment } : undefined);
  const { local, url } = endpoint(saved.apiUrl);
  return { apiUrl: url.origin, apiKey: saved.apiKey, local };
}

export async function resolveTaskTarget(projectRoot?: string, environment?: string) {
  const explicit = ["API_URL", "API_KEY", "ENV", "PROJECT_ID"].some(
    k => process.env["TASK_PLATFORM_" + k] !== undefined
  );
  if (!explicit && projectRoot) {
    if (environment) {
      const guidedEnv = await readGuidedManifestTarget(projectRoot, environment);
      if (guidedEnv) return guidedEnv;
    }
    const activeLocal = readActiveLocalSession(projectRoot);
    if (activeLocal) return activeLocal;

    const envFileTarget = readEnvFileTarget(projectRoot);
    if (envFileTarget) return envFileTarget;

    const guidedProd = await readGuidedManifestTarget(projectRoot);
    if (guidedProd) return guidedProd;

    const localDevKeyPath = path.join(projectRoot, ".flaretask", "local", "dev-api-key");
    if (fs.existsSync(localDevKeyPath)) {
      const devKey = fs.readFileSync(localDevKeyPath, "utf8").trim();
      if (devKey) {
        return { apiUrl: "http://127.0.0.1:8787", apiKey: devKey, local: true };
      }
    }
  }
  return taskTarget();
}

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

export interface NormalizedLogEntry {
  ts?: number;
  stream?: string;
  level?: string;
  message: string;
  meta?: Record<string, unknown>;
}

export function normalizeLogEntry(entry: unknown): NormalizedLogEntry {
  const raw = (entry && typeof entry === "object" ? entry : { message: String(entry) }) as Record<string, unknown>;
  const rawMessage = typeof raw.message === "string" ? raw.message : String(raw.message ?? "");
  let level = typeof raw.level === "string" ? raw.level : undefined;
  let message = rawMessage;
  let meta: Record<string, unknown> | undefined;

  const trimmed = rawMessage.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const inner = JSON.parse(trimmed) as Record<string, unknown>;
      if (inner && typeof inner === "object" && typeof inner.message === "string") {
        message = inner.message;
        if (typeof inner.level === "string") level = inner.level;
        if (inner.meta && typeof inner.meta === "object" && !Array.isArray(inner.meta)) {
          meta = inner.meta as Record<string, unknown>;
        }
      }
    } catch {
      // Keep raw message when it is not structured JSON
    }
  }

  const normalized: NormalizedLogEntry = { message };
  if (typeof raw.ts === "number") normalized.ts = raw.ts;
  if (typeof raw.stream === "string") normalized.stream = raw.stream;
  if (level) normalized.level = level;
  if (meta && Object.keys(meta).length > 0) normalized.meta = meta;
  return normalized;
}

function formatLogLine(entry: NormalizedLogEntry): string {
  const time = entry.ts ? new Date(entry.ts).toISOString().slice(11, 23) : "";
  const lvl = (entry.level ?? entry.stream ?? "info").toUpperCase();
  const metaText = entry.meta ? " " + JSON.stringify(entry.meta) : "";
  return `${time ? time + " " : ""}[${lvl}] ${entry.message}${metaText}`;
}

function formatRunsTable(result: { data?: Array<{ runId?: string; id?: string; status?: string; taskId?: string; taskIdentifier?: string; createdAt?: Date | string }> }): string {
  const rows = result.data ?? [];
  if (rows.length === 0) return "No runs found.";
  const header = "RUN ID                    STATUS       TASK                 CREATED";
  const lines = rows.map((r) => {
    const id = (r.runId ?? r.id ?? "").padEnd(25);
    const status = (r.status ?? "").padEnd(12);
    const task = (r.taskId ?? r.taskIdentifier ?? "").padEnd(20);
    const created = r.createdAt instanceof Date ? r.createdAt.toISOString() : (r.createdAt ?? "");
    return `${id} ${status} ${task} ${created}`.trimEnd();
  });
  return [header, ...lines].join("\n");
}

export async function handleOperation(args: string[], defaultProjectRoot?: string) {
  const string = { type: "string" } as const;
  const bool = { type: "boolean" } as const;
  const [cmd, sub] = args;
  const action = ["runs", "secrets"].includes(cmd!) ? cmd + " " + sub : cmd!;
  const allowed: Record<string, string[]> = {
    trigger: ["input", "release", "cwd", "env", "json"],
    "runs list": ["limit", "cwd", "env", "json"],
    "runs inspect": ["cwd", "env", "json"],
    "runs cancel": ["cwd", "env", "json"],
    "runs retry": ["input", "latest", "yes", "cwd", "env", "json"],
    logs: ["follow", "cwd", "env", "json"],
    "secrets list": ["cwd", "env", "json"],
    "secrets set": ["from-env", "pools", "cwd", "env", "json"],
  };
  if (!Object.hasOwn(allowed, action)) throw new Error("Unknown command. Run flaretask help.");
  const { values, positionals } = parseArgs({
    args: args.slice(action.split(" ").length), allowPositionals: true,
    options: {
      input: string, release: string, limit: string, "from-env": string, pools: string, cwd: string, env: string,
      latest: bool, yes: bool, follow: bool, json: bool,
    },
  });
  if (Object.keys(values).some(k => !allowed[action]!.includes(k)) ||
      positionals.length !== (action.endsWith(" list") ? 0 : 1)) throw new Error("Invalid arguments for " + action + ". Run flaretask help.");
  const [id] = positionals as [string];
  if (action === "runs retry" && !values.yes) throw new Error("A new run can repeat external effects. Add --yes to continue.");
  if (action === "logs" || (cmd === "runs" && sub !== "list")) RunIdSchema.parse(id);
  let input: unknown;
  if (values.input !== undefined) {
    try { input = JSON.parse(values.input); } catch { throw new Error("--input must contain valid JSON."); }
  }
  const baseDir = process.env.INIT_CWD || process.cwd();
  const resolvedRoot = values.cwd ? path.resolve(baseDir, values.cwd) : defaultProjectRoot;
  const { apiUrl, apiKey } = await resolveTaskTarget(resolvedRoot, values.env);
  const client = createTasksClient({ apiUrl, apiKey, fetchImpl: safeFetch, preferredReleaseId: values.release });
  const prettyHuman = Boolean(process.stdout.isTTY) && !values.json;
  async function api(route: string, body?: unknown) {
    const res = await safeFetch(apiUrl + "/v1/" + route, {
      method: body === undefined ? "GET" : "PUT",
      headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error("Request failed (" + res.status + "). Check your API key, scopes and target.");
    return res.json() as Promise<{ entries: unknown[] }>;
  }
  switch (action) {
    case "trigger": return print(await client.trigger(id, values.input === undefined ? {} : input));
    case "runs list": {
      const list = await client.listRuns({ limit: Number(values.limit ?? 20) });
      if (prettyHuman) return console.log(formatRunsTable(list));
      return print(list);
    }
    case "runs inspect": return print(await client.getRun(id));
    case "runs cancel": return print(await client.cancelRun(id));
    case "runs retry": return print(await client.replayRun(id, {
      ...(values.input === undefined ? {} : { input }), releaseMode: values.latest ? "latest" : "original",
    }));
    case "secrets list": return print(await api("secrets"));
    case "secrets set": {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(id)) throw new Error("Use a valid environment variable name.");
      const source = values["from-env"];
      if (!source || !process.env[source]) throw new Error("Use --from-env VARIABLE with a nonempty value in your environment.");
      await api("secrets/" + id, { value: process.env[source], allowedPools: values.pools?.split(",") ?? null });
      return print({ name: id, stored: true });
    }
    case "logs": {
      let offset = 0;
      let cursor: string | null = null;
      const emit = (rawEntry: unknown) => {
        const entry = normalizeLogEntry(rawEntry);
        if (prettyHuman) console.log(formatLogLine(entry));
        else print(entry);
      };
      for (;;) {
        const done = !values.follow || ["succeeded", "cancelled", "failed"].includes((await client.getRun(id)).status);
        const logRoute =
          "runs/" +
          encodeURIComponent(id) +
          "/logs" +
          (cursor ? "?cursor=" + encodeURIComponent(cursor) : "");
        const res = (await api(logRoute)) as { entries: unknown[]; nextCursor?: string | null };
        if (cursor) {
          for (const entry of res.entries) emit(entry);
        } else {
          for (const entry of res.entries.slice(offset)) emit(entry);
          offset = res.entries.length;
        }
        if (typeof res.nextCursor === "string" && res.nextCursor) {
          cursor = res.nextCursor;
        }
        if (done) break;
        await delay(1000);
      }
    }
  }
}
