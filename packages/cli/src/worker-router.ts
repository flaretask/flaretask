import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import * as esbuild from "esbuild";
import type { MachinePreset, RuntimeProfile, TaskRuntimeOption } from "@flaretask/protocol";

const resolveFromCli = createRequire(import.meta.url).resolve;

/**
 * Node built-in modules NOT supported in Cloudflare Workers (`workerd` + `nodejs_compat`, 2026+).
 * Modern `workerd` with `nodejs_compat` natively supports `node:crypto`, `node:buffer`, `node:stream`,
 * `node:util`, `node:url`, `node:path`, `node:events`, `node:async_hooks`, `node:timers`, `node:zlib`,
 * `node:net`, `node:tls`, `node:http`, `node:https`, `node:perf_hooks`, `node:tty`, and virtual `node:fs`.
 */
export const WORKERD_INCOMPATIBLE_BUILTINS = new Set([
  "child_process",
  "worker_threads",
  "cluster",
  "vm",
  "inspector",
  "inspector/promises",
  "v8",
  "repl",
  "readline",
  "readline/promises",
  "dgram",
  "module",
  "sqlite",
  "trace_events",
  "wasi",
  "domain",
]);

/**
 * Well-known npm packages that rely on native binaries, local filesystem, or headless browsers
 * and must always run inside a Cloudflare Container rather than a V8 Isolate.
 */
export const CONTAINER_ONLY_PACKAGES = new Set([
  "sharp",
  "canvas",
  "@napi-rs/canvas",
  "playwright",
  "playwright-core",
  "puppeteer",
  "puppeteer-core",
  "better-sqlite3",
  "sqlite3",
  "bcrypt",
  "argon2",
  "tesseract.js",
  "ffmpeg-static",
  "fluent-ffmpeg",
  "re2",
  "esbuild",
  "fsevents",
]);

const MAX_AUTO_WORKER_TIMEOUT_SEC = 900; // 15 minutes
const HEAVY_MACHINES = new Set<MachinePreset>([
  "standard-1",
  "standard-2",
  "standard-3",
  "standard-4",
]);

export interface WorkerCompatFinding {
  compatible: boolean;
  blockers: string[];
}

export interface TaskRoutingDecision {
  runtime: RuntimeProfile;
  machine: MachinePreset;
  reason: string;
}

function normalizeBuiltinName(spec: string): string | null {
  const bare = spec.startsWith("node:") ? spec.slice(5) : spec;
  return WORKERD_INCOMPATIBLE_BUILTINS.has(bare) ? bare : null;
}

function extractNpmPackageName(spec: string): string | null {
  if (
    spec.startsWith(".") ||
    spec.startsWith("/") ||
    spec.startsWith("node:") ||
    spec.startsWith("cloudflare:")
  ) {
    return null;
  }
  const parts = spec.split("/");
  if (spec.startsWith("@") && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0] ?? null;
}

function enclosingPackageFromPath(posixPath: string): string | null {
  const idx = posixPath.lastIndexOf("/node_modules/");
  if (idx === -1) return null;
  const rest = posixPath.slice(idx + "/node_modules/".length);
  const parts = rest.split("/");
  if (parts[0]?.startsWith("@") && parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  return parts[0] || null;
}

/**
 * Walks ONLY the transitive import subgraph reachable from `taskSourceAbs` inside esbuild's
 * metafile to determine whether that specific task can run natively on Cloudflare Workers (`workerd`).
 *
 * Isolating per task file ensures that importing `sharp` in `generate-thumbnails.ts` NEVER
 * prevents `send-email.ts` in the same project from running on a $0-I/O-wait Worker!
 */
export function analyzeTaskWorkerCompatibility(params: {
  taskSourceAbs: string;
  metafile: esbuild.Metafile | undefined;
  externalPackages: ReadonlySet<string>;
  autoExternalizedNativePackages: ReadonlySet<string>;
  cwd?: string;
}): WorkerCompatFinding {
  const { taskSourceAbs, metafile, externalPackages, autoExternalizedNativePackages } = params;
  const baseCwd = params.cwd ?? process.cwd();
  if (!metafile) return { compatible: true, blockers: [] };

  const targetAbs = path.resolve(taskSourceAbs);
  const inputMap = new Map<string, { key: string; entry: esbuild.Metafile["inputs"][string] }>();
  for (const [key, entry] of Object.entries(metafile.inputs)) {
    const cleaned = key.replace(/^[a-z]+:/i, "");
    const abs = path.resolve(baseCwd, cleaned);
    inputMap.set(abs, { key, entry });
  }

  const startNode = inputMap.get(targetAbs);
  if (!startNode) {
    return { compatible: true, blockers: [] };
  }

  const blockers = new Set<string>();
  const visited = new Set<string>();
  const queue: string[] = [targetAbs];

  while (queue.length > 0) {
    const curAbs = queue.shift()!;
    if (visited.has(curAbs)) continue;
    visited.add(curAbs);

    const node = inputMap.get(curAbs);
    if (!node) continue;

    const curPosix = curAbs.split(path.sep).join("/");
    // Skip checking internals of @flaretask/sdk & @flaretask/protocol (already workerd-safe)
    const curPkg = enclosingPackageFromPath(curPosix);
    if (curPkg === "@flaretask/sdk" || curPkg === "@flaretask/protocol") continue;

    for (const imp of node.entry.imports) {
      const orig = imp.original ?? imp.path;
      const impPosix = imp.path.split(path.sep).join("/");

      // 1. Native .node addons
      if (/\.node$/i.test(orig) || /\.node$/i.test(imp.path)) {
        blockers.add(`native addon (${orig})`);
        continue;
      }

      // 2. Declared externals / auto-externalized native packages
      const pkgName = extractNpmPackageName(orig) ?? enclosingPackageFromPath(impPosix);
      if (pkgName) {
        if (autoExternalizedNativePackages.has(pkgName)) {
          blockers.add(`native package (${pkgName})`);
          continue;
        }
        if (externalPackages.has(pkgName)) {
          blockers.add(`external package (${pkgName})`);
          continue;
        }
        if (CONTAINER_ONLY_PACKAGES.has(pkgName)) {
          blockers.add(`container-only package (${pkgName})`);
          continue;
        }
      }

      // 3. Workerd-incompatible Node built-ins (only flag if actually external/unresolved by bundler)
      const badBuiltin = normalizeBuiltinName(orig) ?? normalizeBuiltinName(imp.path);
      if (badBuiltin && (imp.external || !inputMap.has(path.resolve(baseCwd, imp.path)))) {
        blockers.add(`node:${badBuiltin}`);
        continue;
      }

      // 4. Continue BFS through bundled local/npm modules
      if (!imp.external && imp.path) {
        const nextAbs = path.resolve(baseCwd, imp.path.replace(/^[a-z]+:/i, ""));
        if (!visited.has(nextAbs) && inputMap.has(nextAbs)) {
          queue.push(nextAbs);
        }
      }
    }
  }

  return {
    compatible: blockers.size === 0,
    blockers: [...blockers].sort(),
  };
}

/**
 * Resolves the concrete execution engine (`"worker"` vs Container runtime) for one task.
 */
export function resolveTaskExecutionTarget(params: {
  taskId: string;
  requestedRuntime: TaskRuntimeOption;
  containerRuntime: Exclude<RuntimeProfile, "worker">;
  pool: string;
  machine: MachinePreset;
  explicitMachine: boolean;
  timeoutSec: number;
  compat: WorkerCompatFinding;
}): TaskRoutingDecision {
  const {
    taskId,
    requestedRuntime,
    containerRuntime,
    pool,
    machine,
    explicitMachine,
    timeoutSec,
    compat,
  } = params;

  // Self-hosted pools always run on the user's self-hosted Node/Docker runner
  if (pool.startsWith("self-hosted:")) {
    return {
      runtime: requestedRuntime === "worker" || requestedRuntime === "auto" ? containerRuntime : requestedRuntime,
      machine,
      reason: `self-hosted pool (${pool})`,
    };
  }

  // Explicit Container runtime
  if (requestedRuntime !== "worker" && requestedRuntime !== "auto") {
    return {
      runtime: requestedRuntime,
      machine,
      reason: `explicit:${requestedRuntime}`,
    };
  }

  // Explicit Worker runtime — fail fast with actionable diagnostic if incompatible!
  if (requestedRuntime === "worker") {
    if (!compat.compatible) {
      throw new Error(
        `Task "${taskId}" explicitly requested runtime "worker" (Cloudflare Workers V8 Isolate), ` +
          `but imports incompatible dependencies: ${compat.blockers.join(", ")}. ` +
          `Switch this task to runtime: "${containerRuntime}" (Cloudflare Container) or runtime: "auto".`
      );
    }
    return {
      runtime: "worker",
      machine: explicitMachine ? machine : "io",
      reason: "explicit:worker ($0 I/O wait)",
    };
  }

  // Automatic dual-engine routing (`runtime: "auto"`)
  if (explicitMachine && HEAVY_MACHINES.has(machine)) {
    return {
      runtime: containerRuntime,
      machine,
      reason: `auto:container (machine: ${machine})`,
    };
  }
  if (timeoutSec > MAX_AUTO_WORKER_TIMEOUT_SEC) {
    return {
      runtime: containerRuntime,
      machine,
      reason: `auto:container (maxDuration ${timeoutSec}s > ${MAX_AUTO_WORKER_TIMEOUT_SEC}s)`,
    };
  }
  if (!compat.compatible) {
    return {
      runtime: containerRuntime,
      machine,
      reason: `auto:container (requires ${compat.blockers.slice(0, 3).join(", ")})`,
    };
  }

  return {
    runtime: "worker",
    machine: explicitMachine ? machine : "io",
    reason: "auto:worker ($0 I/O wait)",
  };
}

export interface BuildWorkerBundleOptions {
  projectRoot: string;
  buildRoot: string;
  releaseId: string;
  workerTasks: Array<{ id: string; sourceFileAbs: string }>;
  tsconfigPath?: string;
}

export interface BuiltWorkerBundle {
  bundlePath: string;
  bundleBuffer: Buffer;
  sha256: string;
  taskIds: string[];
}

/**
 * Compiles all Worker-routed tasks into a standalone `workerd`-compatible ESM bundle
 * powered by `createWorkerExecutorHandler` from `@flaretask/sdk`.
 */
export async function buildCompanionWorkerBundle(
  options: BuildWorkerBundleOptions
): Promise<BuiltWorkerBundle> {
  const { projectRoot, buildRoot, releaseId, workerTasks, tsconfigPath } = options;
  const uniqueFiles = [...new Set(workerTasks.map((t) => path.resolve(t.sourceFileAbs)))].sort();
  const allowedIds = [...new Set(workerTasks.map((t) => t.id))].sort();
  const sdkEntry = resolveFromCli("@flaretask/sdk").split(path.sep).join("/");

  const importLines = uniqueFiles.map((absFile, idx) => {
    const posix = absFile.split(path.sep).join("/");
    return `import * as mod_${idx} from ${JSON.stringify(posix)};`;
  });

  const placeholderSha = "0".repeat(64);
  const syntheticWorkerEntry = path.join(buildRoot, "_worker_registry_entry.ts");
  const source = `
import { createWorkerExecutorHandler } from ${JSON.stringify(sdkEntry)};
${importLines.join("\n")}

const __allowed = new Set(${JSON.stringify(allowedIds)});
const __modules = [${uniqueFiles.map((_, idx) => `mod_${idx}`).join(", ")}];
const __workerTasks = new Map();
for (const mod of __modules) {
  for (const val of Object.values(mod)) {
    if (val && typeof val === "object" && val.__kind === "task_platform_task" && typeof val.id === "string" && __allowed.has(val.id)) {
      __workerTasks.set(val.id, val);
    }
  }
}

export default createWorkerExecutorHandler({
  releaseId: ${JSON.stringify(releaseId)},
  workerBundleSha256: ${JSON.stringify(placeholderSha)},
  tasks: __workerTasks,
});
`;
  fs.writeFileSync(syntheticWorkerEntry, source, "utf8");

  const bundlePath = path.join(buildRoot, "worker-entry.mjs");
  const result = await esbuild.build({
    entryPoints: [syntheticWorkerEntry],
    absWorkingDir: projectRoot,
    bundle: true,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser"],
    target: "es2022",
    outfile: bundlePath,
    external: ["node:*", "cloudflare:*"],
    tsconfig: tsconfigPath && fs.existsSync(tsconfigPath) ? tsconfigPath : undefined,
    logLevel: "silent",
    define: {
      "process.env.NODE_ENV": '"production"',
    },
  });

  if (result.errors.length > 0) {
    throw new Error(
      `Failed building Cloudflare Worker bundle: ${result.errors.map((e) => e.text).join("; ")}`
    );
  }

  const bundleBuffer = fs.readFileSync(bundlePath);
  const sha256 = crypto.createHash("sha256").update(bundleBuffer).digest("hex");

  return {
    bundlePath,
    bundleBuffer,
    sha256,
    taskIds: allowedIds,
  };
}
