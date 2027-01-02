import { readFile } from "node:fs/promises";
import path from "node:path";
import { createTasksClient, type TasksClient, type TriggerHandle } from "@flaretask/sdk";
import { endpoint } from "./operations.js";

interface ReleasePointer {
  apiUrl: string;
  projectId: string;
  environment: string;
  releaseId: string;
}

interface RemoteTarget {
  apiUrl: string;
  apiKey: string;
  projectId: string;
  environment: string;
}

function hasExplicitEnvConfig(): boolean {
  return ["API_URL", "API_KEY", "ENV", "PROJECT_ID"].some(
    (key) => process.env["TASK_PLATFORM_" + key] !== undefined
  );
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} in your shell before contacting a control plane.`);
  return value;
}

async function resolveExampleTarget(projectRoot: string): Promise<RemoteTarget> {
  if (!hasExplicitEnvConfig()) {
    const modUrl = new URL(
      import.meta.url.endsWith(".ts") ? "../../../scripts/cloud-deploy.mjs" : "./cloud/cloud-deploy.mjs",
      import.meta.url
    );
    const { savedTarget } = (await import(modUrl.href)) as {
      savedTarget: (root: string) => RemoteTarget;
    };
    return savedTarget(projectRoot);
  }
  const address = requiredEnv("TASK_PLATFORM_API_URL");
  const apiKey = requiredEnv("TASK_PLATFORM_API_KEY");
  const projectId = requiredEnv("TASK_PLATFORM_PROJECT_ID");
  const environment = requiredEnv("TASK_PLATFORM_ENV");
  const { url } = endpoint(address);
  return { apiUrl: url.origin, apiKey, projectId, environment };
}

/**
 * Shared helper for starter `trigger.ts` files.
 * Works identically in local `npm run dev` sessions (`FLARETASK_DEMO=1`),
 * guided Cloudflare deployments, and explicit `TASK_PLATFORM_*` environments.
 */
export async function runExample(
  submit: (client: TasksClient) => Promise<TriggerHandle>
): Promise<void> {
  const projectRoot = process.cwd();
  const isLocalDemo = process.env.FLARETASK_DEMO === "1";
  const releaseFile = isLocalDemo ? "local-release.json" : "release.json";
  const explicit = hasExplicitEnvConfig();
  let hint = "Run npm run deploy first, in this project folder.";
  try {
    const pointerPath = path.join(projectRoot, ".flaretask", releaseFile);
    const release = JSON.parse(await readFile(pointerPath, "utf8")) as Partial<ReleasePointer>;
    hint = "Check your project settings. Deploy to this environment before triggering.";
    const target = await resolveExampleTarget(projectRoot);
    if (
      release.apiUrl !== target.apiUrl ||
      release.projectId !== target.projectId ||
      release.environment !== target.environment ||
      typeof release.releaseId !== "string" ||
      !release.releaseId.trim()
    ) {
      throw new Error("Release pointer mismatch.");
    }

    const client = createTasksClient({
      apiUrl: target.apiUrl,
      apiKey: target.apiKey,
      preferredReleaseId: release.releaseId,
      defaultReleaseMode: "strict",
      fetchImpl: (url, init) => fetch(url, { ...init, redirect: "error" }),
    });
    hint = "Could not confirm submission. Check the Dashboard before sending the task again.";
    const run = await submit(client);
    console.log(JSON.stringify({ runId: run.id, status: run.status, releaseId: run.releaseId }));
    if (explicit) return;
    console.log("See this run: " + target.apiUrl + "/console?runId=" + run.id);
    hint = "The run has no confirmed result. Use npm run dashboard to check it before trying again.";
    const result = await client.waitForRun(run.id, { maxWaitMs: 120_000 });
    if (!result.ok) throw new Error("Run did not succeed.");
    console.log("Succeeded on Cloudflare", JSON.stringify(result.output));
  } catch {
    console.error("FlareTask: " + hint);
    process.exitCode = 1;
  }
}
