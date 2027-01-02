import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ReleaseManifestSchema, type ReleaseManifest } from "@flaretask/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { dashboard, defaultGuidedCap, guidedDeploy, projectEnv, removeDeployment, savedTarget } from "../scripts/cloud-deploy.mjs";
import { cloudProvider, managedImage, sha } from "../scripts/cloud-provider.mjs";
import { productionStore, runCloud } from "../scripts/cloud.mjs";

const account = "a".repeat(32);
const other = "b".repeat(32);
const managementToken = "unit-test-management-token";
const runId = "run_s0_0000000000000000000";
const tour = readFileSync("packages/local/examples/tour.ts", "utf8").replace(/\r?\n/g, "\r\n");
const report = 'import { task } from "@flaretask/sdk"; export const summary = task({' +
  'id: "report.summary", async run() { throw new Error("Never run a user task to test a deploy"); } });';

// Use the real scanner, builder, deployment records, lifecycle and smoke task.
// No real account, Wrangler, browser, clipboard or network access.
function project() {
  const root = mkdtempSync(join(process.cwd(), "tests", "guided-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  mkdirSync(join(root, "workers"));
  writeFileSync(join(root, "package.json"), '{"type":"module","private":true}');
  const task = join(root, "workers/report.ts");
  const example = join(root, "workers/tour.ts");
  writeFileSync(task, report);
  writeFileSync(example, tour);
  const base = join(root, ".flaretask");
  const pointer = join(base, "release.json");
  const store = productionStore(base);
  const log = vi.fn();
  const ask = vi.fn(async () => "y");
  const connect = vi.fn(async () => ({ CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: managementToken }));
  const cloudState = { active: "rel_original", smokeOutput: 42, failPublish: false, staleDefault: false };
  const releases: ReleaseManifest[] = [];
  const switches: string[] = [];
  const runs: { taskId: string; preferredReleaseId: string }[] = [];
  const fetchImpl = vi.fn(async (address: string, opts: RequestInit) => {
    const { apiUrl, apiKey, projectId } = savedTarget(root);
    const url = new URL(address);
    expect(url.origin).toBe(apiUrl);
    expect(opts.redirect).toBe("error");
    expect(new Headers(opts.headers).get("authorization")).toBe("Bearer " + apiKey);
    const route = url.pathname;
    if (route.startsWith("/v1/releases/artifacts/") && opts.method === "PUT") {
      return Response.json({ r2Key: "artifacts/" + route.split("/").at(-1) });
    }
    if (route === "/v1/releases" && opts.method === "POST") {
      const body = JSON.parse(String(opts.body));
      expect(body.setAsDefault).toBe(false);
      const manifest = ReleaseManifestSchema.parse(body.manifest);
      expect(manifest.projectId).toBe(projectId);
      if (cloudState.failPublish && manifest.tasks[0]?.id !== "flaretask.smoke") {
        return new Response("private response: " + apiKey, { status: 503 });
      }
      releases.push(manifest);
      return Response.json({ releaseId: manifest.releaseId, status: "ready" });
    }
    if (route === "/v1/releases") {
      const hash = url.searchParams.get("taskContentHash");
      return Response.json({
        defaultReleaseId: cloudState.active,
        releases: releases.filter(m => !hash || m.taskContentHash === hash).map(m => ({
          release_id: m.releaseId, status: "ready", manifest_json: JSON.stringify(m),
        })),
      });
    }
    if (route === "/v1/runs" && opts.method === "POST") {
      const request = JSON.parse(String(opts.body));
      runs.push(request);
      expect(request).toMatchObject({
        taskId: "flaretask.smoke", input: { value: 21 }, releaseMode: "strict", preferredReleaseId: releases[0]?.releaseId,
      });
      return Response.json({ runId, releaseId: request.preferredReleaseId, status: "queued", deduplicated: false });
    }
    if (route === "/v1/runs/" + runId + "/wait") return Response.json({
      runId, releaseId: releases[0]?.releaseId, projectId, environment: "production", taskId: "flaretask.smoke",
      status: "succeeded", output: { kind: "inline", json: cloudState.smokeOutput, sizeBytes: 2 }, error: null,
      createdAtMs: 0, updatedAtMs: 1, attemptCount: 1, maxAttempts: 1,
      pool: "cloudflare", concurrencyKey: null, scheduledForMs: null,
    });
    const match = /^\/v1\/releases\/(rel_[a-z0-9]+)\/rollback$/.exec(route);
    if (match && opts.method === "POST") {
      const id = match[1]!;
      switches.push(id);
      if (!cloudState.staleDefault) cloudState.active = id;
      return Response.json({ defaultReleaseId: id, rolledBack: true });
    }
    throw new Error("Unexpected request: " + route);
  });

  const resources: Record<string, unknown> = {};
  let digest: string | null = null;
  const providerFactory = (state: any, env: any) => ({
    preflight: () => "sandbox",
    lookup: (kind: string) => resources[kind],
    tags: () => [],
    create(kind: string) {
      const name = state.names[kind];
      return resources[kind] = kind === "db" ? { name, uuid: "db" } :
        kind === "bucket" ? { name, creation_date: "2026-01-01T00:00:00Z" } : { queue_name: name, queue_id: "queue" };
    },
    migrate() {}, seed() {}, health() {},
    supervisorHash: () => digest,
    upload(bundle: Uint8Array) { digest = sha(bundle); },
    deploy() {
      resources.worker = { name: state.names.worker, id: "worker" };
      resources.app = { name: state.names.app, id: "app" };
    },
    smoke: cloudProvider(state, env, { fetchImpl }).smoke,
  });
  const cloud = vi.fn((args: string[], options: object) => runCloud(args, {
    ...options, providerFactory, build: async () => new Uint8Array([42]),
  }));
  const deploy = (options = {}) => guidedDeploy(root, {
    env: {}, starter: true, connect, cloud, fetchImpl, log, ask, ...options,
  });
  const commands = () => cloud.mock.calls.map(([args]) => args[0]);
  const output = () => log.mock.calls.flat().join("\n");
  return { root, base, task, example, pointer, store, deploy, output, commands, connect, cloud, ask, log,
    fetchImpl, releases, switches, runs, cloudState };
}

describe("guided production deploy", () => {
  it("previews tasks without sign-in or private state and refuses interactive setup in CI", async () => {
    const p = project();
    await p.deploy({ dryRun: true, ask: undefined });
    expect(p.output()).toContain("report.summary");
    expect(p.output()).not.toContain("tour.daily");
    expect(p.output()).toContain("Preview only");
    await expect(p.deploy({ ask: undefined })).rejects.toThrow("interactive");
    await expect(p.deploy({ env: { TASK_PLATFORM_API_URL: "https://example.invalid" } })).rejects.toThrow("environment");
    expect(p.connect).not.toHaveBeenCalled();
    expect(p.cloud).not.toHaveBeenCalled();
    expect(p.fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(p.base)).toBe(false);
  });

  it("cancels by default after explaining charges without writing a plan or contacting the task API", async () => {
    const p = project();
    p.ask.mockResolvedValueOnce("");
    await p.deploy();
    expect(p.ask).toHaveBeenCalledWith(expect.stringContaining(account.slice(-6)));
    expect(p.output()).toMatch(/charge[\s\S]*Cancelled/);
    expect(p.commands()).toEqual([]);
    expect(p.fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(p.base)).toBe(false);
  });

  it("runs exactly one harmless check before activation, reuses the setup and reactivates after a rollback", async () => {
    const p = project();
    const live = await p.deploy();
    const target = savedTarget(p.root);
    expect(p.store.read()).toMatchObject({ account, cap: defaultGuidedCap, image: managedImage, verifiedRunId: runId });
    expect(p.releases[0]?.tasks.map(t => t.id)).toEqual(["flaretask.smoke"]);
    expect(p.releases[1]?.tasks).toMatchObject([{ id: "report.summary", pool: "cloudflare", runtime: "node24-slim" }]);
    expect(p.releases[1]?.schedules).toEqual([]);
    expect(p.cloudState.active).toBe(live.releaseId);
    expect(p.switches).toEqual([live.releaseId]);
    expect(p.output()).toContain("21 × 2 = 42");
    expect(p.output()).toContain(target.apiUrl + "/console?runId=" + runId);
    expect(p.output()).toContain("npm run trigger");
    expect(readFileSync(join(p.base, ".local-data/.gitignore"), "utf8").trim()).toBe("*");
    expect(JSON.parse(readFileSync(p.pointer, "utf8"))).toEqual({
      apiUrl: target.apiUrl, projectId: target.projectId, environment: "production", releaseId: live.releaseId,
    });
    expect((await p.deploy()).releaseId).toBe(live.releaseId);
    expect(p.switches).toEqual([live.releaseId]);
    p.cloudState.active = "rel_other";
    expect((await p.deploy()).releaseId).toBe(live.releaseId);
    expect(p.switches).toEqual([live.releaseId, live.releaseId]);
    expect(p.connect).toHaveBeenCalledTimes(1);
    expect(p.commands()).toEqual(["plan", "setup", "doctor"]);
    expect(p.runs.map(r => r.taskId)).toEqual(["flaretask.smoke"]);
    expect(p.releases).toHaveLength(2);
    expect(p.output()).not.toContain(managementToken);
    expect(p.output()).not.toContain(target.apiKey);
    expect(p.output()).not.toContain(JSON.parse(readFileSync(p.store.signing, "utf8")).JWT_SIGNING_SECRET);
  });

  it("keeps edits to the tour and shows the exact schedule before asking for approval", async () => {
    const p = project();
    writeFileSync(p.example, tour.replace("tour.daily", "my.daily"));
    p.ask.mockImplementationOnce(async () => {
      expect(p.output()).toContain("my.daily");
      expect(p.output()).toContain("0 9 * * *");
      // An edit after review cannot silently change what gets published.
      writeFileSync(p.task, report.replace("report.summary", "unreviewed.task"));
      return "yes";
    });
    await p.deploy();
    expect(p.releases[1]?.schedules).toMatchObject([{ taskId: "my.daily", enabled: true }]);
    const ids = p.releases[1]?.tasks.map(t => t.id);
    expect(ids).toContain("report.summary");
    expect(ids).not.toContain("unreviewed.task");
    expect(p.runs.map(r => r.taskId)).toEqual(["flaretask.smoke"]);
  });

  it("stops before login when there is only the built-in tour", async () => {
    const p = project();
    rmSync(p.task);
    await expect(p.deploy()).rejects.toThrow("No deployable tasks");
    expect(p.connect).not.toHaveBeenCalled();
    expect(p.commands()).toEqual([]);
  });

  it("does not provision another installation if the previous deployment record was lost", async () => {
    const p = project();
    mkdirSync(p.base);
    writeFileSync(p.pointer, '{"releaseId":"rel_old"}');
    await expect(p.deploy()).rejects.toThrow("Restore .flaretask");
    expect(p.connect).not.toHaveBeenCalled();
    expect(p.commands()).toEqual([]);
    expect(p.fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses tasks that need a custom execution pool before asking for cloud access", async () => {
    const p = project();
    writeFileSync(p.task, report.replace('id: "report.summary"', 'id: "report.summary", pool: "office"'));
    await expect(p.deploy()).rejects.toThrow("custom runtimes or your own servers");
    expect(p.connect).not.toHaveBeenCalled();
    expect(p.commands()).toEqual([]);
  });

  it("resumes a failed smoke check on the same installation and refuses account changes", async () => {
    const p = project();
    p.cloudState.smokeOutput = 0;
    await expect(p.deploy()).rejects.toThrow("verify cloud execution");
    const { nonce, verifiedRunId } = p.store.read();
    expect(verifiedRunId).toBeUndefined();
    expect(p.releases).toHaveLength(1);
    expect(p.switches).toEqual([]);
    expect(p.cloudState.active).toBe("rel_original");
    expect(existsSync(p.pointer)).toBe(false);
    await expect(p.deploy({ env: { CLOUDFLARE_ACCOUNT_ID: other } })).rejects.toThrow("another Cloudflare account");
    expect(p.connect).toHaveBeenCalledTimes(1);
    p.connect.mockResolvedValueOnce({ CLOUDFLARE_ACCOUNT_ID: other, CLOUDFLARE_API_TOKEN: managementToken });
    await expect(p.deploy()).rejects.toThrow("does not match");
    p.cloudState.smokeOutput = 42;
    await p.deploy();
    expect(p.commands()).toEqual(["plan", "setup", "doctor", "doctor"]);
    expect(p.store.read().nonce).toBe(nonce);
    expect(p.runs.map(r => r.taskId)).toEqual(["flaretask.smoke", "flaretask.smoke"]);
  });

  it("preserves the active version and retry information on upload failure without printing response data", async () => {
    const p = project();
    p.cloudState.failPublish = true;
    await expect(p.deploy()).rejects.toThrow(/HTTP 503.*Keep .flaretask/);
    expect(p.cloudState.active).toBe("rel_original");
    expect(p.switches).toEqual([]);
    expect(existsSync(p.pointer)).toBe(false);
    expect(p.output()).not.toContain("private response");
    p.cloudState.failPublish = false;
    await p.deploy();
    expect(p.commands()).toEqual(["plan", "setup", "doctor"]);
    expect(p.runs).toHaveLength(1);
  });

  it("does not report success or write a pointer when the default cannot be confirmed", async () => {
    const p = project();
    p.cloudState.staleDefault = true;
    await expect(p.deploy()).rejects.toThrow("confirm the active version");
    expect(p.output()).not.toContain("Your tasks are live");
    expect(existsSync(p.pointer)).toBe(false);
    p.cloudState.staleDefault = false;
    p.releases[1]!.tasks[0]!.id = "different.task";
    await expect(p.deploy()).rejects.toThrow("did not match");
    expect(p.switches).toHaveLength(1);
    expect(p.cloudState.active).toBe("rel_original");
    expect(p.runs).toHaveLength(1);
  });
});

describe("guided removal", () => {
  it("requires a matching account, the exact typed confirmation and verified removal", async () => {
    const p = project();
    const cloud = vi.fn();
    const options = { env: {}, ask: p.ask, log: p.log, cloud, connect: p.connect };
    await expect(removeDeployment(p.root, options)).rejects.toThrow("No guided deployment");
    await p.deploy();
    await expect(removeDeployment(p.root, { ...options, ask: undefined })).rejects.toThrow("interactive");
    p.connect.mockResolvedValueOnce({ CLOUDFLARE_ACCOUNT_ID: other, CLOUDFLARE_API_TOKEN: managementToken });
    await expect(removeDeployment(p.root, options)).rejects.toThrow("Account changed");
    await removeDeployment(p.root, options);
    expect(p.output()).toContain("Cancelled");
    expect(cloud).not.toHaveBeenCalled();
    p.ask.mockResolvedValueOnce("delete production");
    await expect(removeDeployment(p.root, options)).rejects.toThrow("could not be verified");
    expect(cloud).toHaveBeenCalledWith(["destroy", "--name", "production", "--apply", "--confirm", "delete:production"],
      expect.objectContaining({ base: p.base, removeProjectBundles: true }));
    expect(p.output()).not.toContain(managementToken);
    expect(existsSync(p.task)).toBe(true);
  });
});

describe("production dashboard", () => {
  it("uses the verified Worker, never puts keys in URLs, and copies only with explicit consent", async () => {
    const p = project();
    for (const key of ["API_URL", "API_KEY", "PROJECT_ID", "ENV"]) vi.stubEnv("TASK_PLATFORM_" + key, undefined);
    onTestFinished(() => vi.unstubAllEnvs());
    const open = vi.fn(() => ({ on: vi.fn(), unref: vi.fn() }));
    const copy = vi.fn(() => ({ status: 0 }));
    const options = { open, copy, log: p.log, ask: p.ask };
    await expect(dashboard(p.root, { ...options, ask: undefined })).rejects.toThrow("interactive");
    await expect(dashboard(p.root, options)).rejects.toThrow("No completed deployment");
    await p.deploy();
    const { apiUrl, apiKey } = savedTarget(p.root);
    writeFileSync(p.pointer, '{"apiUrl":"https://other.invalid"}');
    p.ask.mockResolvedValueOnce("n");
    await dashboard(p.root, options);
    expect(copy).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining([apiUrl + "/console"]), expect.any(Object));
    await dashboard(p.root, options);
    expect(copy).toHaveBeenCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ input: apiKey }));
    copy.mockReturnValue({ status: 1 });
    await dashboard(p.root, options);
    expect(p.output()).toContain("project.env");
    expect(JSON.stringify(open.mock.calls)).not.toContain(apiKey);
    expect(p.output()).not.toContain(apiKey);
    vi.stubEnv("TASK_PLATFORM_API_URL", "https://other.invalid");
    await expect(dashboard(p.root, options)).rejects.toThrow("TASK_PLATFORM_API_URL");
    expect(open).toHaveBeenCalledTimes(3);
  });

  it("writes app server env files without printing keys and supports capacity upgrades", async () => {
    const p = project();
    for (const key of ["API_URL", "API_KEY", "PROJECT_ID", "ENV"]) vi.stubEnv("TASK_PLATFORM_" + key, undefined);
    onTestFinished(() => vi.unstubAllEnvs());
    await p.deploy();
    const { apiUrl, apiKey } = savedTarget(p.root);
    expect(p.store.read().cap).toBe(4);

    // Upgrade capacity via guidedDeploy({ cap: 8 })
    await p.deploy({ cap: "8" });
    expect(p.store.read().cap).toBe(8);
    expect(p.commands()).toEqual(["plan", "setup", "doctor", "upgrade", "doctor"]);

    // Write .env.local preserving existing app keys while replacing stale TASK_PLATFORM_API_* entries
    const envFile = join(p.root, ".env.local");
    writeFileSync(envFile, "NEXT_PUBLIC_SITE=https://app.example\nTASK_PLATFORM_API_URL=https://old.invalid\n");
    p.log.mockClear();
    await projectEnv(p.root, { log: p.log, writePath: ".env.local" });
    expect(p.output()).not.toContain(apiKey);
    const written = readFileSync(envFile, "utf8");
    expect(written).toBe(
      `NEXT_PUBLIC_SITE=https://app.example\nTASK_PLATFORM_API_URL=${apiUrl}\nTASK_PLATFORM_API_KEY=${apiKey}\n`
    );
  });
});
