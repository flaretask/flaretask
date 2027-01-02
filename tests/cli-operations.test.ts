import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { endpoint, handleOperation, normalizeLogEntry, resolveTaskTarget, taskTarget } from "../packages/cli/src/operations.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("CLI routing and safer defaults", () => {
  it.each([
    "http://service.invalid", "https://user:pass@service.invalid", "https://service.invalid?key=value",
    "https://service.invalid/v1", "http://localhost.example.invalid", "ftp://127.0.0.1",
  ])("rejects unsafe service URL %s", (url) => expect(() => endpoint(url)).toThrow());

  it("never sends a supplied key to an implicit local origin or a fallback key to a remote service", () => {
    vi.stubEnv("TASK_PLATFORM_API_KEY", "some-key");
    vi.stubEnv("TASK_PLATFORM_API_URL", undefined);
    expect(taskTarget).toThrow(/TASK_PLATFORM_API_URL/);
    vi.stubEnv("TASK_PLATFORM_API_URL", "https://jobs.example.invalid");
    vi.stubEnv("TASK_PLATFORM_API_KEY", undefined);
    expect(taskTarget).toThrow(/TASK_PLATFORM_API_KEY/);
    expect(endpoint("ws://localhost:8787/v1/pools/dev:local/connect", true).local).toBe(true);
    expect(() => endpoint("ws://remote.invalid", true)).toThrow();
  });

  it("requires replay consent and validates flags before connecting", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(handleOperation(["runs","retry","run_s0_123"])).rejects.toThrow(/repeat external effects/);
    await expect(handleOperation(["runs","cancel","bad","--latest"])).rejects.toThrow(/Invalid arguments/);
    await expect(handleOperation(["trigger","hello","--input","broken"])).rejects.toThrow(/valid JSON/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses named secret sources and prints only metadata", async () => {
    vi.stubEnv("TASK_PLATFORM_API_KEY","api-key");
    vi.stubEnv("TASK_PLATFORM_API_URL","https://jobs.example.invalid");
    vi.stubEnv("FAKE_PROVIDER_KEY","placeholder-value");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const fetch = vi.fn(async () => Response.json({ stored: true }));
    vi.stubGlobal("fetch", fetch);
    await handleOperation(["secrets","set","MAIL","--from-env","FAKE_PROVIDER_KEY","--pools","cloudflare"]);
    expect(fetch).toHaveBeenCalledWith("https://jobs.example.invalid/v1/secrets/MAIL", expect.objectContaining({
      redirect:"error", method:"PUT", body:JSON.stringify({value:"placeholder-value",allowedPools:["cloudflare"]}),
    }));
    expect(JSON.stringify(log.mock.calls)).not.toContain("placeholder-value");
  });

  it("keeps explicit null on a new default release and surfaces lineage", async () => {
    vi.stubEnv("TASK_PLATFORM_API_KEY","api-key");
    vi.stubEnv("TASK_PLATFORM_API_URL","https://jobs.example.invalid");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const id = "run_s0_0mycll8nlvut0pwv97d";
    const fetch = vi.fn(async () => Response.json({ runId: "run_s0_0mycll4m6u1zufke02w", status: "queued",
      releaseId: "rel_new", replayedFrom: id, deduplicated: false }));
    vi.stubGlobal("fetch", fetch);
    await handleOperation(["runs","retry",id,"--input","null","--latest","--yes"]);
    expect(fetch).toHaveBeenCalledWith("https://jobs.example.invalid/v1/runs/" + id + "/replay",
      expect.objectContaining({body:JSON.stringify({input:null,releaseMode:"latest"}), redirect:"error"}));
    expect(log.mock.calls[0]?.[0]).toContain(id);
  });

  it("auto-discovers a completed guided deployment in .flaretask when TASK_PLATFORM_* env vars are unset", async () => {
    for (const k of ["API_URL", "API_KEY", "ENV", "PROJECT_ID"]) vi.stubEnv("TASK_PLATFORM_" + k, undefined);
    const root = mkdtempSync(join(process.cwd(), "tests", "cli-guided-"));
    try {
      const sha = (input: string) => createHash("sha256").update(input).digest("hex");
      const dir = join(root, ".flaretask", ".local-data", "cloud", "production");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const nonce = "a1b2c3d4e5f6";
      const base = `ft-production-${nonce}`;
      const key = "1".repeat(64);
      const signing = "2".repeat(64);
      const apiUrl = `https://${base}.sandbox.workers.dev`;
      writeFileSync(join(dir, "worker-secrets.json"), JSON.stringify({ JWT_SIGNING_SECRET: signing }), { mode: 0o600 });
      writeFileSync(
        join(dir, "project.env"),
        `TASK_PLATFORM_API_URL=${apiUrl}\nTASK_PLATFORM_PROJECT_ID=${base}-project\nTASK_PLATFORM_ENV=production\nTASK_PLATFORM_API_KEY=${key}\n`,
        { mode: 0o600 }
      );
      const state = {
        schema: 1, name: "production", nonce, account: "a".repeat(32), phase: "ready",
        cap: 4, image: "cloudflare/debian-trixie", subdomain: "sandbox", tags: [], previousKeys: {},
        supervisor: sha("sup"), verifiedRunId: "run_s0_0000000000000000000",
        currentKey: base + "-key", fingerprint: sha(key + signing),
        names: {
          worker: base, db: base + "-db", queue: base + "-events", bucket: base + "-files",
          app: base + "-vm", repo: base + "-managedinstancedo-node22_slim",
          tenant: base + "-tenant", project: base + "-project", key: base + "-key",
        },
        ids: { db: "db", bucket: "2027-01-01T00:00:00Z", queue: "q", worker: "w", app: "app" },
      };
      writeFileSync(join(dir, "manifest.json"), JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });

      const resolved = await resolveTaskTarget(root);
      expect(resolved).toEqual({
        apiUrl: `https://${base}.sandbox.workers.dev`,
        apiKey: key,
        local: false,
      });

      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const fetch = vi.fn(async () => Response.json({ secrets: [] }));
      vi.stubGlobal("fetch", fetch);
      await handleOperation(["secrets", "list"], root);
      expect(fetch).toHaveBeenCalledWith(
        `https://${base}.sandbox.workers.dev/v1/secrets`,
        expect.objectContaining({
          headers: expect.objectContaining({ authorization: `Bearer ${key}` }),
        })
      );
      expect(log).toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("auto-loads TASK_PLATFORM_API_URL and TASK_PLATFORM_API_KEY from .env.local and .env when shell vars are unset", async () => {
    for (const k of ["API_URL", "API_KEY", "ENV", "PROJECT_ID"]) vi.stubEnv("TASK_PLATFORM_" + k, undefined);
    const root = mkdtempSync(join(process.cwd(), "tests", "cli-envfile-"));
    try {
      writeFileSync(
        join(root, ".env.local"),
        '# Local app env\nexport TASK_PLATFORM_API_URL="http://127.0.0.1:8899"\nTASK_PLATFORM_API_KEY=\'local_secret_123\'\n'
      );
      expect(await resolveTaskTarget(root)).toEqual({
        apiUrl: "http://127.0.0.1:8899",
        apiKey: "local_secret_123",
        local: true,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("unwraps nested structured JSON logger lines cleanly in flaretask logs", async () => {
    const unwrapped = normalizeLogEntry({
      ts: 1798878769936,
      stream: "stdout",
      level: "info",
      message: JSON.stringify({
        level: "warn",
        runId: "run_s0_abc",
        attemptId: "att_123",
        message: "Calculating report",
        meta: { count: 3 },
      }),
    });
    expect(unwrapped).toEqual({
      ts: 1798878769936,
      stream: "stdout",
      level: "warn",
      message: "Calculating report",
      meta: { count: 3 },
    });

    const plain = normalizeLogEntry({ ts: 123, stream: "stdout", level: "info", message: "Plain hello" });
    expect(plain).toEqual({ ts: 123, stream: "stdout", level: "info", message: "Plain hello" });

    vi.stubEnv("TASK_PLATFORM_API_KEY", "api-key");
    vi.stubEnv("TASK_PLATFORM_API_URL", "https://jobs.example.invalid");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const fetch = vi.fn(async () =>
      Response.json({
        entries: [
          {
            ts: 1798878769936,
            stream: "stdout",
            level: "info",
            message: JSON.stringify({ level: "info", message: "Calculating report", meta: { count: 3 } }),
          },
        ],
      })
    );
    vi.stubGlobal("fetch", fetch);
    await handleOperation(["logs", "run_s0_0mycll8nlvut0pwv97d", "--json"]);
    const printed = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(printed.message).toBe("Calculating report");
    expect(printed.meta).toEqual({ count: 3 });
  });
});
