/** End-to-end demo for the repository checkout. All control plane resources are ephemeral. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createTasksClient } from "@flaretask/sdk";
import { SelfHostedAgent } from "../../apps/self-hosted-agent/src/index.js";
import { deployProjectRelease } from "../../packages/cli/src/deployer.js";
import { startLocalControlPlane } from "../../tests/helpers/local-miniflare.js";

async function main() {
  const projectRoot = path.dirname(path.resolve(process.argv[1]!));
  const projectId = "trail_guide";
  const environment = "test";
  const tenantId = "local";
  const runnerId = "chromium-test";
  const poolId = "self-hosted:screenshots";
  const apiKey = randomUUID();
  const runnerToken = randomUUID();
  const cp = await startLocalControlPlane({ LOCAL_RUNNER_AUTH_BYPASS: "0" });
  const agent = new SelfHostedAgent({
    poolWsUrl: cp.wsBaseUrl + "/v1/pools/" + encodeURIComponent(poolId) + "/connect",
    controlPlaneHttpUrl: cp.baseUrl,
    runnerId, runnerToken,
    totalSlots: 1,
    capabilities: [],
    executionMode: "process",
    cacheDir: path.join(cp.tempDir, "browser-cache"),
  });

  try {
    await cp.seedProjectAndKey({ tenantId, projectId, environment, apiKey });
    await cp.seedPoolAndRunner({
      poolId, tenantId, runnerId, kind: "self-hosted", allowedProjects: [projectId],
      arch: process.arch === "arm64" ? "linux/arm64" : "linux/amd64",
    });
    const db = await cp.mf.getD1Database("CATALOG_DB");
    await db.prepare("UPDATE runners SET token_hash = ? WHERE runner_id = ?")
      .bind(createHash("sha256").update(runnerToken).digest("hex"), runnerId).run();
    const release = await deployProjectRelease({
      projectRoot, projectId, environment, apiKey, apiUrl: cp.baseUrl, outDir: path.join(cp.tempDir, "build"),
    });
    const task = release.manifest.tasks[0]!;
    assert.equal(task.id, "website.screenshot");
    assert.equal(task.pool, poolId);
    await agent.start();
    const client = createTasksClient({ apiUrl: cp.baseUrl, apiKey });
    const blocked = await client.triggerAndWait(task.id, { url: "unsupported", html: "<p>unsupported</p>" },
      { maxWaitMs: 20_000 });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, "SCHEMA_VALIDATION_ERROR");

    const result = await client.triggerAndWait(task.id, { theme: "forest" }, { maxWaitMs: 60_000 });
    if (!result.ok) throw new Error(result.error.code + " " + result.error.message);
    const list = await fetch(cp.baseUrl + "/v1/runs/" + result.runId + "/artifacts", {
      headers: { authorization: "Bearer " + apiKey }, redirect: "error",
    });
    assert.equal(list.status, 200);
    const { artifacts } = await list.json() as { artifacts: { name: string; downloadUrl: string }[] };
    assert.equal(artifacts.length, 1);
    const file = artifacts[0]!;
    assert.equal(file.name, "trail-guide.png");
    assert.equal(new URL(file.downloadUrl).origin, cp.baseUrl);
    const download = await fetch(file.downloadUrl, { redirect: "error" });
    assert.equal(download.status, 200);
    const png = Buffer.from(await download.arrayBuffer());
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(png.readUInt32BE(16), 1280);
    assert.equal(png.readUInt32BE(20), 800);
    const sha256 = createHash("sha256").update(png).digest("hex");
    assert.deepEqual(result.output, { name: file.name, width: 1280, height: 800, sizeBytes: png.length, sha256 });
    if (process.argv.includes("--save")) await writeFile(path.join(projectRoot, file.name), png);
    console.log("Verified input validation and downloaded PNG", result.output);
  } finally {
    await agent.stop();
    await cp.dispose();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
