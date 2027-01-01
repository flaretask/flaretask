import { existsSync } from "node:fs";
import { Script } from "node:vm";
import { expect, test } from "vitest";
import { ExecutePayloadSchema, RunStatusSchema, TriggerTaskResponseSchema } from "@flaretask/protocol";
import { renderConsoleHtml } from "../apps/control-plane/src/lib/console-html.js";
import { messages } from "../apps/control-plane/src/lib/console-messages.js";
import { startLocalControlPlane } from "./helpers/local-miniflare.js";

test("console is a self-contained English shell and never embeds key hints", () => {
  const html = renderConsoleHtml('"><script>injected()</script>');
  expect(html).toContain('<html lang="en">');
  expect(html).toContain("FlareTask");
  expect(html).toContain("后台任务平台控制台");
  expect(html).not.toMatch(/injected|\.innerHTML|<script src|<link |onclick=/);
  expect(html).toContain("connect-src 'self'");
  const scripts = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)];
  expect(scripts).toHaveLength(1);
  expect(() => new Script(scripts[0]![1]!)).not.toThrow();
  const keys = [...html.matchAll(/data-(?:i|hint|label)="([^"]+)"/g)].map(match => match[1]!);
  for (const key of [...keys, ...RunStatusSchema.options]) {
    expect(messages[key as keyof typeof messages], key).toEqual([expect.any(String), expect.any(String)]);
  }
});

// Use a locally installed Chrome when available. No downloads or deployed services are involved.
const chrome = process.env.CHROME_PATH ?? [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find(path => existsSync(path));

test.skipIf(!chrome)("local console connects, inspects and cancels a run, then clears its session", async () => {
  const { chromium } = await import("playwright-core");
  const cp = await startLocalControlPlane();
  try {
    const apiKey = "local+&=%" + crypto.randomUUID();
    await cp.seedProjectAndKey({ tenantId: "test", projectId: "console", environment: "local", apiKey });
    const db = await cp.mf.getD1Database("CATALOG_DB");
    const hash = "a".repeat(64);
    const manifest = {
      schemaVersion: 2, releaseId: "rel_local", projectId: "console", environment: "local",
      taskContentHash: hash, runtimeProfile: "node22-slim", runtimeImageDigest: "sha256:" + hash,
      codeBundle: { sha256: hash, r2Key: "local", sizeBytes: 0 }, depsBundles: {},
      tasks: [
        { id: "report.summary", pool: "dev:local", entrypoint: "test.js", exportName: "summary" },
        { id: "test.task", pool: "dev:local", entrypoint: "test.js", exportName: "test" },
        { id: "test.review", pool: "dev:local", entrypoint: "test.js", exportName: "review", workflow: true },
      ],
      createdAt: new Date().toISOString(),
    };
    await db.prepare(`INSERT INTO releases (release_id, project_id, environment, task_content_hash, status,
      runtime_profile, runtime_image_digest, manifest_json, created_at_ms, updated_at_ms)
      VALUES ('rel_local', 'console', 'local', ?, 'ready', 'node22-slim', ?, ?, 1, 1)`)
      .bind(hash, manifest.runtimeImageDigest, JSON.stringify(manifest)).run();
    await db.prepare("UPDATE environments SET default_release_id='rel_local' WHERE project_id='console'").run();

    const browser = await chromium.launch({ executablePath: chrome, args: ["--disable-background-networking"] });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      const errors: string[] = [];
      let requestsForInput = 0;
      page.on("request", req => { if (req.url().endsWith("/input")) requestsForInput++; });
      page.on("pageerror", error => errors.push(error.message));
      await page.route("**/*", route => {
        if (new URL(route.request().url()).origin === cp.baseUrl) return route.continue();
        errors.push("Unexpected external request");
        return route.abort();
      });
      await page.goto(cp.baseUrl + "/console");
      await page.fill("#apiKey", "invalid");
      await page.click("#connect");
      await page.waitForSelector("#loginError");
      await page.selectOption("#language", "zh-CN");
      expect(await page.innerText("#loginError")).toContain("无效");
      await page.fill("#apiKey", apiKey);
      await page.check("#remember");
      await page.click("#connect");
      await page.waitForSelector("#dashboard");
      await page.reload();
      await page.waitForSelector("#dashboard");
      expect(await page.innerText("#title")).toBe("任务运行");
      expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(apiKey);
      await page.selectOption("#language", "en");
      await page.getByRole("button", { name: "Try report.summary" }).click();
      expect(await page.inputValue("#taskId")).toBe("report.summary");
      expect(JSON.parse(await page.inputValue("#taskInput"))).toEqual({ rows: [10, 20, 30] });
      await page.keyboard.press("Escape");
      await page.click("#trigger");
      await page.fill("#taskId", "test.task");
      const originalInput = { rows: [2, 3], secret: "<img src=x> private-record" };
      await page.fill("#taskInput", JSON.stringify(originalInput));
      await page.click("#triggerForm button");
      await page.waitForSelector("#summary .danger");
      const runId = await page.innerText("#summary .id span");
      expect(runId).toMatch(/^run_s0_/);
      const bucket = await cp.mf.getR2Bucket("ARTIFACTS_BUCKET");
      const prefix = "tenants/test/projects/console/logs/" + runId;
      await bucket.put(prefix + "/test.ndjson", JSON.stringify({
        ts: Date.now(), level: "info", stream: "sdk",
        message: "<img src=x> Bearer " + apiKey, meta: { password: "do-not-render" },
      }));
      await page.click('[data-tab="logs"]');
      await page.waitForSelector(".logs");
      expect(await page.innerText(".logs")).toContain("<img src=x>");
      expect(await page.locator(".logs img").count()).toBe(0);
      expect(await page.innerText(".logs")).not.toContain(apiKey);
      expect(await page.innerText(".logs")).not.toContain("do-not-render");
      await page.click("#summary .danger");
      await page.click("#confirm");
      await page.waitForSelector("#summary .badge.cancelled");
      await page.keyboard.press("Escape");
      await page.waitForSelector("#runsBody");
      await page.setViewportSize({ width: 360, height: 800 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
      await page.keyboard.press("/");
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("q");
      await page.fill("#q", runId);
      await page.keyboard.press("Enter");
      await page.waitForSelector("#summary .badge.cancelled");
      await page.keyboard.press("Escape");
      // Drive a real run to a review, then use the mobile dashboard to decide it.
      const ns = await cp.mf.getDurableObjectNamespace("SCHEDULER_DO");
      const stub = ns.get(ns.idFromName("console:local:s0"));
      async function post(path: string, body: object) {
        const res = await stub.fetch("https://scheduler.internal/" + path, {
          method: "POST", body: JSON.stringify(body),
        });
        expect(res.status).toBe(200);
        const result = await res.json() as { executePayload?: unknown };
        if (path === "grant-lease") return ExecutePayloadSchema.parse(result.executePayload);
        return undefined;
      }
      for (const approved of [true, false]) {
        const triggered = await fetch(cp.baseUrl + "/v1/runs", {
          method: "POST", body: JSON.stringify({ taskId: "test.review", input: {} }),
          headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
        });
        expect(triggered.status).toBe(202);
        const { runId: reviewId } = TriggerTaskResponseSchema.parse(await triggered.json());
        const lease = { runId: reviewId, runnerId: "demo", slotId: "s", runnerKind: "dev" };
        const start = await post("grant-lease", lease);
        const { attemptId, leaseId } = start!;
        const ids = { runId: reviewId, attemptId, leaseId };
        await post("ack", ids);
        const suspend = { kind: "event", key: "0:event", name: "publish", approval: true };
        await post("complete", { ...ids, ok: true, suspend });
        await page.fill("#q", reviewId);
        await page.keyboard.press("Enter");
        await page.waitForSelector("#summary .badge.pending:has-text('Workflow waiting')");
        expect(await page.innerText(".review")).toContain("publish");
        await page.getByRole("button", { name: approved ? "Approve" : "Reject", exact: true }).click();
        const sent = page.waitForRequest(r => r.url().endsWith("/" + reviewId + "/events"));
        await page.click("#confirm");
        expect((await sent).postDataJSON()).toMatchObject({ waitKey: suspend.key, name: "publish", data: approved });
        await page.waitForSelector("#summary .badge.pending:has-text('Queued')");
        expect(await page.locator(".review").count()).toBe(0);
        const resumed = await post("grant-lease", lease);
        expect(resumed?.workflowResumes?.[suspend.key]?.data).toBe(approved);
        await post("cancel", { runId: reviewId });
        await page.keyboard.press("Escape");
      }
      await page.click("#logout");
      await page.waitForSelector("#login");
      expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
      expect(await page.content()).not.toContain(runId);
      // Open the CLI's one-time link. A full run ID survives, the credential does not.
      const link = cp.baseUrl + "/console?runId=" + runId;
      await page.goto(link + "#flaretask-local=" + encodeURIComponent(apiKey));
      await page.waitForSelector("#summary .badge.cancelled");
      expect(page.url()).toBe(link);
      expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(apiKey);
      expect(await page.content()).not.toContain(apiKey);
      expect(requestsForInput).toBe(0);
      expect(await page.content()).not.toContain("private-record");
      await page.getByRole("button", { name: "Inspect original input" }).click();
      expect(await page.innerText("#inputWarning")).toContain("unmasked");
      expect(requestsForInput).toBe(0);
      await page.click("#revealInput");
      await page.waitForSelector("#revealedInput");
      expect(requestsForInput).toBe(1);
      expect(JSON.parse(await page.innerText("#revealedInput"))).toEqual(originalInput);
      expect(await page.locator("#revealedInput img").count()).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
      await page.click("#editInput");
      expect(JSON.parse(await page.inputValue("#replacementJson"))).toEqual(originalInput);
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !(document.querySelector("#replacementJson") as HTMLTextAreaElement).value);
      expect(await page.content()).not.toContain("private-record");
      expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain("private-record");
      await page.getByRole("button", { name: "Rerun", exact: true }).click();
      expect(await page.innerText("#confirmHelp")).toContain("side effects");
      expect(await page.inputValue("#interval")).toBe("5");
      expect(await page.inputValue("#replayMode")).toBe("original");
      await page.selectOption("#replayRelease", "latest");
      await page.click("#loadOriginal");
      expect(requestsForInput).toBe(1);
      await page.click("#revealInput");
      await page.click("#editInput");
      expect(await page.inputValue("#replayRelease")).toBe("latest");
      expect(JSON.parse(await page.inputValue("#replacementJson"))).toEqual(originalInput);
      await page.fill("#replacementJson", "{");
      await page.click("#confirm");
      await page.waitForSelector("#confirmError");
      await page.fill("#replacementJson", '{"rows":[1,3]}');
      const rerun = page.waitForRequest(r => r.url().endsWith("/" + runId + "/replay"));
      await page.click("#confirm");
      expect((await rerun).postDataJSON()).toEqual({ input: { rows: [1, 3] }, releaseMode: "latest" });
      await page.waitForSelector("#summary .badge.pending");
      expect(await page.innerText(".diagnostic")).toContain("development runner");
      const newId = await page.innerText("#summary .id span");
      expect(newId).not.toBe(runId);
      expect(new URL(page.url()).searchParams.get("runId")).toBe(newId);
      await page.getByRole("button", { name: runId, exact: true }).click();
      await page.waitForSelector("#summary .badge.cancelled");
      await page.getByRole("button", { name: "Task history" }).click();
      expect(await page.inputValue("#q")).toBe("test.task");
      await page.waitForFunction(() => !window.location.search);
      const sample = await fetch(cp.baseUrl + "/v1/runs", {
        method: "POST", headers: { authorization: "Bearer " + apiKey },
        body: JSON.stringify({ taskId: "report.summary", poolOverride: "cloudflare", input: { rows: [2, 3] }, delay: "1h" }),
      });
      const report = TriggerTaskResponseSchema.parse(await sample.json());
      await page.fill("#q", report.runId);
      await page.keyboard.press("Enter");
      await page.waitForSelector(".local-path");
      const explanation = await page.innerText(".local-path");
      for (const part of ["How this ran locally", "trigger.ts", "Scheduler Durable Object", "Node.js", "Cloudflare Containers"]) {
        expect(explanation).toContain(part);
      }
      expect(requestsForInput).toBe(2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
      await page.keyboard.press("Escape");
      await page.reload();
      await page.waitForSelector("#login");
      expect(await page.locator("#dashboard").isVisible()).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  } finally {
    await cp.dispose();
  }
});
