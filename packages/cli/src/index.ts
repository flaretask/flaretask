#!/usr/bin/env node
import "create-flaretask/require-node.mjs";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { taskTarget, endpoint, handleOperation, safeFetch } from "./operations.js";
import { loadProjectConfig } from "./config-loader.js";
import { scanProjectTasks } from "./scanner.js";
import { buildProjectRelease } from "./builder.js";
import { deployProjectRelease } from "./deployer.js";
import { DevPullRunner } from "./dev-runner.js";
import { syncSecretsFromEnvFile } from "./secrets-sync.js";

async function invoke(entry: string, args: string[], cwd: string) {
  const child = spawn(process.execPath, [entry, ...args], { cwd, stdio: "inherit", windowsHide: true });
  const [code] = await once(child, "close");
  process.exitCode = code ?? 1;
}

function readFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1]!.startsWith("--")) {
    return args[idx + 1];
  }
  return undefined;
}

function checkFlags(args: string[], text: string[], switches: string[] = []): void {
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (seen.has(flag)) throw new Error("Duplicate option " + flag);
    seen.add(flag);
    if (switches.includes(flag)) continue;
    if (!text.includes(flag) || !args[i + 1]?.trim() || args[i + 1]?.startsWith("--")) {
      throw new Error("Invalid options. Run flaretask help before retrying.");
    }
    i++;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0] ?? "help";
  const invokeBaseDir = process.env.INIT_CWD || process.cwd();
  const cwdFlag = readFlag(args, "--cwd");
  const projectRoot = cwdFlag ? path.resolve(invokeBaseDir, cwdFlag) : invokeBaseDir;

  if (command === "scan" || command === "deploy") checkFlags(args.slice(1), ["--cwd"]);
  if (command === "build") checkFlags(args.slice(1), ["--cwd", "--out"]);
  if (command === "secrets" && args[1] === "sync") {
    checkFlags(args.slice(2), ["--cwd", "--env-file", "--pools"], ["--dry-run"]);
  }
  switch (command) {
    case "init":
      return invoke(fileURLToPath(import.meta.resolve("create-flaretask/index.mjs")), args.slice(1), invokeBaseDir);
    case "agent":
      if (!["start","status"].includes(args[1] ?? "")) throw new Error("Use flaretask agent start or status.");
      return invoke(fileURLToPath(import.meta.resolve("@flaretask/agent/dist/cli.js")), args.slice(1), invokeBaseDir);
    case "doctor":
      if (!args.includes("--name")) {
        if (args.length !== 1 && !(args.length === 3 && args[1] === "--cwd" && cwdFlag)) {
          throw new Error("Use flaretask doctor [--cwd DIR] or flaretask doctor --name DEPLOYMENT.");
        }
        if (fs.existsSync(path.join(projectRoot, "packages/create-flaretask/package.json"))) {
          console.log("FlareTask source checkout. Use npm run demo or npm run create -- my-jobs --yes. For task diagnostics use flaretask doctor --cwd examples/nextjs-invoice.");
          return;
        }
        const { config, configPath } = await loadProjectConfig(projectRoot);
        const result = scanProjectTasks({ projectRoot, dirs: config.dirs, includeFiles: config.build.includeFiles });
        console.log(JSON.stringify({ node: process.version, projectRoot, configPath,
          tasks: result.allTaskIds, duplicates: result.duplicateTaskIds, diagnostics: result.diagnostics,
          remoteConfigured: Boolean(process.env.TASK_PLATFORM_API_URL && process.env.TASK_PLATFORM_API_KEY),
        }, null, 2));
        if (!result.allTaskIds.length || result.duplicateTaskIds.length || result.diagnostics.length) {
          console.error("Check task.config.ts and export at least one task. Run flaretask scan for details.");
          process.exitCode = 1;
        }
        return;
      }
      // Named deployments use the provisioning tools from the source checkout.
    case "plan": case "setup": case "upgrade": case "destroy": case "rotate-key": case "revoke-key": {
      const entry = fileURLToPath(new URL("../../../scripts/cloud.mjs", import.meta.url));
      if (!fs.existsSync(new URL("../../../apps/control-plane/wrangler.jsonc", import.meta.url)) || !fs.existsSync(entry)) throw new Error("Run npm run cloud -- " + command + " in the FlareTask source checkout.");
      return invoke(entry, args, invokeBaseDir);
    }
    case "runs": case "logs": case "trigger":
      return handleOperation(args);
    case "scan": {
      const { config } = await loadProjectConfig(projectRoot);
      const result = scanProjectTasks({
        projectRoot,
        dirs: config.dirs,
        includeFiles: config.build.includeFiles,
      });
      console.log(JSON.stringify(result, null, 2));
      if (result.duplicateTaskIds.length > 0) {
        console.error(`Duplicate task IDs detected: ${result.duplicateTaskIds.join(", ")}`);
        process.exit(1);
      }
      if (result.diagnostics.length > 0) {
        console.error(`Found ${result.diagnostics.length} forbidden Next.js runtime import(s).`);
        process.exit(1);
      }
      break;
    }
    case "build": {
      const { config } = await loadProjectConfig(projectRoot);
      const projectId = process.env.TASK_PLATFORM_PROJECT_ID ?? config.project ?? "proj_demo";
      const environment = process.env.TASK_PLATFORM_ENV ?? "staging";
      const outFlag = readFlag(args, "--out");
      const outDir = outFlag ? path.resolve(invokeBaseDir, outFlag) : undefined;
      const built = await buildProjectRelease({
        projectRoot,
        projectId,
        environment,
        outDir,
      });
      console.log(
        JSON.stringify(
          {
            releaseId: built.releaseId,
            taskContentHash: built.scan.taskContentHash,
            tasks: built.manifest.tasks.map((t) => ({
              id: t.id,
              queue: t.queueName ?? null,
              machine: t.machine,
              pool: t.pool,
            })),
            schedules: built.manifest.schedules.map((s) => `${s.taskId} (${s.cron} ${s.timezone})`),
            codeArchivePath: built.codeArchivePath,
            codeBytes: built.manifest.codeBundle.sizeBytes,
            depsBytes: built.manifest.depsBundles["linux/amd64"]?.sizeBytes,
          },
          null,
          2
        )
      );
      break;
    }
    case "deploy": {
      const { config } = await loadProjectConfig(projectRoot);
      const { apiUrl, apiKey, local } = taskTarget();
      if (!local && (!process.env.TASK_PLATFORM_PROJECT_ID || !process.env.TASK_PLATFORM_ENV)) {
        throw new Error("Set TASK_PLATFORM_PROJECT_ID and TASK_PLATFORM_ENV explicitly for a remote deployment.");
      }
      const projectId = process.env.TASK_PLATFORM_PROJECT_ID ?? config.project ?? "proj_demo";
      const environment = process.env.TASK_PLATFORM_ENV ?? "staging";
      const res = await deployProjectRelease({
        projectRoot,
        projectId,
        environment,
        apiUrl,
        apiKey,
        setAsDefault: true,
        fetchImpl: safeFetch,
      });
      console.log(JSON.stringify(res, null, 2));
      break;
    }
    case "dev": {
      const flags = ["--no-open", "--no-watch", "--once"];
      checkFlags(args.slice(1), ["--cwd"], [...flags, "--pull"]);
      const launcher = path.join(projectRoot, "packages/local/dist/index.mjs");
      if (!args.includes("--pull") && fs.existsSync(launcher) && fs.existsSync(path.join(projectRoot, "trigger.ts"))) {
        return invoke(launcher, ["dev", ...flags.filter(f => args.includes(f))], projectRoot);
      }
      if (flags.some(f => args.includes(f))) throw new Error("Local flags require a generated starter project.");
      const { config } = await loadProjectConfig(projectRoot);
      const wsUrl =
        process.env.TASK_PLATFORM_WS_URL ??
        "ws://127.0.0.1:8787/v1/pools/dev:local/connect";
      const { local } = endpoint(wsUrl, true);
      if (!local && !process.env.TASK_PLATFORM_DEV_TOKEN) throw new Error("Set TASK_PLATFORM_DEV_TOKEN for a remote development pool.");
      const devToken = process.env.TASK_PLATFORM_DEV_TOKEN ?? "dev-local-token";
      const projectId = process.env.TASK_PLATFORM_PROJECT_ID ?? config.project ?? "proj_demo";
      const environment = process.env.TASK_PLATFORM_ENV ?? "dev";

      const runner = new DevPullRunner({
        projectRoot,
        controlPlaneWsUrl: wsUrl,
        devToken,
        projectId,
        environment,
      });
      process.on("SIGINT", () => {
        runner.stop();
        process.exit(0);
      });
      await runner.start();
      break;
    }
    case "secrets": {
      const sub = args[1];
      if (sub !== "sync") return handleOperation(args);
      const { apiUrl, apiKey } = args.includes("--dry-run") ? { apiUrl: "", apiKey: "" } : taskTarget();
      const envFileFlag = readFlag(args, "--env-file") ?? ".env";
      const poolsFlag = readFlag(args, "--pools");
      const allowedPools = poolsFlag
        ? poolsFlag
            .split(",")
            .map((p) => p.trim())
            .filter(Boolean)
        : null;
      const dryRun = args.includes("--dry-run");
      const res = await syncSecretsFromEnvFile({
        apiUrl,
        apiKey,
        envFilePath: path.resolve(projectRoot, envFileFlag),
        fetchImpl: safeFetch,
        allowedPools,
        dryRun,
      });
      console.log(JSON.stringify(res, null, 2));
      break;
    }
    default: {
      if (!["help", "--help", "-h"].includes(command)) throw new Error("Unknown command. Use flaretask help.");
      console.log(`flaretask v0.2.1

Usage:
  flaretask init [directory] [--template basic|tour] [--yes] [--no-install]
  flaretask doctor                                             Inspect local project configuration
  flaretask trigger TASK [--input JSON] [--release ID]
  flaretask runs list [--limit N] | runs inspect ID | runs cancel ID
  flaretask runs retry ID --yes [--input JSON] [--latest]      Start a new run, possibly repeating external effects
  flaretask logs ID [--follow]
  flaretask secrets list | secrets set NAME --from-env VARIABLE [--pools LIST]
  flaretask agent start | agent status                         Status checks configuration and service health
  flaretask plan|setup|doctor|upgrade|destroy --name NAME       Infrastructure commands from a source checkout
  flaretask scan   [--cwd <dir>]                               Scan task dirs (task.config.ts), detect Next.js imports, compute taskContentHash
  flaretask build  [--cwd <dir>] [--out <dir>]                 Build two-layer R2 code/deps bundles (with externals) & smoke-verify tasks
  flaretask deploy [--cwd <dir>]                               Build, upload content-addressed bundles to R2, and publish release
  flaretask dev    [--cwd <dir>]                               Launch the starter locally or join an existing development pool (--pull)
  flaretask secrets sync --env-file <path> [--pools p1,p2]     Bulk-encrypt & upload .env secrets to Control Plane vault
`);
    }
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  const key = process.env.TASK_PLATFORM_API_KEY;
  console.error("FlareTask: " + (key ? message.replaceAll(key, "[redacted]") : message));
  if (message.includes("fetch failed")) console.error("Check TASK_PLATFORM_API_URL and verify the control plane is running.");
  process.exit(1);
});
