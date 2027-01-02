import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, expect, onTestFinished } from "vitest";
import { cloudProvider, managedImage, workerConfig } from "../packages/cli/dist/cloud/cloud-provider.mjs";

const state = {
  names: { worker: "ft-sample", db: "ft-sample-db", queue: "ft-sample-events",
    bucket: "ft-sample-files", app: "ft-sample-vm", project: "ft-sample-project" },
  ids: {}, cap: 1, subdomain: "sandbox", image: managedImage,
};

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "flaretask isolated "));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it("validates the packaged Worker offline independently of project settings and Docker", () => {
  const dir = sandbox();
  writeFileSync(join(dir, "wrangler.json"), "invalid project configuration");
  writeFileSync(join(dir, "tsconfig.json"), "invalid project configuration");
  writeFileSync(join(dir, ".env"), "CLOUDFLARE_ACCOUNT_ID=wrong");
  const config = workerConfig(state);
  expect(config.vars.MANAGED_BASE_IMAGE).toBe("cloudflare/debian-trixie");
  expect(config.containers[0]).not.toHaveProperty("images");
  const provider = new URL("../packages/cli/dist/cloud/cloud-provider.mjs", import.meta.url);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:path$|cloudflare_|cf_)/i.test(k)));
  env.PATH = dirname(process.execPath); // Keep node, remove any installed Docker CLI.
  const result = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { buildSupervisor, root } from ${JSON.stringify(provider.href)};
    if (root !== process.cwd()) throw new Error("Packaged state would be saved outside this project");
    console.log((await buildSupervisor(${JSON.stringify(state)})).length);
  `], { cwd: dir, env, encoding: "utf8", windowsHide: true, timeout: 25_000 });
  expect(Number(result.trim())).toBeGreaterThan(0);
  expect(readdirSync(dir).sort()).toEqual([".env", "tsconfig.json", "wrangler.json"]);
});

it.each([
  ["/workers/subdomain", 404, "set a workers.dev address"],
  ["/containers/me", 403, "Workers Paid"],
] as const)("explains missing account access for %s without echoing private details", async (path, status, hint) => {
  const provider = cloudProvider(state, {}, {
    async fetchImpl(url: string) {
      return url.endsWith(path) ? new Response("private account data", { status })
        : Response.json({ success: true, result: { subdomain: "sandbox" } });
    },
  });
  const result = provider.preflight();
  await expect(result).rejects.toThrow(hint);
  await expect(result).rejects.not.toThrow("private account data");
});

it("builds the packaged smoke task outside any SDK installation and checks the result", async () => {
  const dir = sandbox();
  const runId = "run_s0_0000000000000000000";
  let releaseId = "";
  const submitted: string[] = [];
  const provider = cloudProvider(state, {}, {
    async fetchImpl(url: string, init: RequestInit) {
      const path = new URL(url).pathname;
      if (path === "/v1/releases" && !init.method) return Response.json({ releases: [] });
      if (path.startsWith("/v1/releases/artifacts/")) return Response.json({ r2Key: "artifact" });
      if (path === "/v1/releases") {
        const { manifest, setAsDefault } = JSON.parse(String(init.body));
        expect(setAsDefault).toBe(false);
        expect(manifest.tasks).toMatchObject([{ id: "flaretask.smoke", runtime: "node24-slim",
          retry: { maxAttempts: 4, initialDelayMs: 4000, maxDelayMs: 16000, randomize: false } }]);
        expect(manifest.runtimeProfile).toBe("node24-slim");
        releaseId = manifest.releaseId;
        return Response.json({ releaseId });
      }
      if (path === "/v1/runs") {
        const body = JSON.parse(String(init.body));
        expect(body).toMatchObject({ preferredReleaseId: releaseId, input: { value: 21 } });
        submitted.push(body.idempotencyKey);
        if (submitted.length === 1) return new Response("private upstream failure", { status: 503 });
        return Response.json({ runId, releaseId, status: "queued", deduplicated: false });
      }
      expect(path).toBe("/v1/runs/" + runId + "/wait");
      return Response.json({ runId, releaseId, taskId: "flaretask.smoke", projectId: state.names.project,
        environment: "production", status: "succeeded", output: { kind: "inline", json: 42, sizeBytes: 2 },
        error: null, createdAtMs: 0, updatedAtMs: 1, attemptCount: 1, maxAttempts: 1, pool: "cloudflare",
        concurrencyKey: null, scheduledForMs: null });
    },
  });
  expect(await provider.smoke("test-only", dir, () => {})).toEqual({ runId, output: 42 });
  expect(submitted).toEqual([expect.any(String), submitted[0]]);
  expect(readdirSync(dir)).toEqual([]);
});
