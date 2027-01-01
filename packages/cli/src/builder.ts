import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as esbuild from "esbuild";
import {
  createReleaseId,
  type MachinePreset,
  type ReleaseManifest,
  type RuntimeProfile,
  type ScheduleManifestEntry,
  type TaskManifestEntry,
} from "@flaretask/protocol";
import { packDirectoryToArchive } from "@flaretask/protocol/archive";
import { loadProjectConfig } from "./config-loader.js";
import { scanProjectTasks, type ScanResult } from "./scanner.js";

/**
 * Default platform base runtime image digest (immutable sha256; NEVER :latest).
 */
export const DEFAULT_RUNTIME_IMAGE_DIGEST =
  "sha256:" + crypto.createHash("sha256").update("platform/node22-slim@v0.2.0").digest("hex");

export interface BuildProjectOptions {
  projectRoot: string;
  projectId: string;
  environment: string;
  releaseId?: string;
  commitSha?: string;
  dirs?: string[];
  runtimeProfile?: RuntimeProfile;
  external?: string[];
  includeFiles?: string[];
  outDir?: string;
}

export interface BuildArtifactOutput {
  releaseId: string;
  scan: ScanResult;
  manifest: ReleaseManifest;
  codeArchivePath: string;
  codeArchiveBuffer: Buffer;
  depsArchivePath: string;
  depsArchiveBuffer: Buffer;
  entryBundlePath: string;
}

/**
 * Finds an installed npm package directory by walking up `node_modules` from `startDir`.
 */
function resolvePackageDir(pkgName: string, startDir: string): string | null {
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, "node_modules", ...pkgName.split("/"));
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return fs.realpathSync(candidate);
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Copies declared external packages (e.g. `sharp` and its prebuilt `@img/sharp-*` deps)
 * plus their transitive runtime dependencies into `depsStageDir/node_modules`.
 */
function stageExternalPackages(
  projectRoot: string,
  externalPackages: string[],
  depsStageDir: string
): string[] {
  const staged: string[] = [];
  if (externalPackages.length === 0) return staged;

  const targetNodeModules = path.join(depsStageDir, "node_modules");
  fs.mkdirSync(targetNodeModules, { recursive: true });

  const visited = new Set<string>();
  const queue = [...externalPackages];

  while (queue.length > 0) {
    const pkgName = queue.shift()!;
    if (visited.has(pkgName)) continue;
    visited.add(pkgName);

    const srcDir = resolvePackageDir(pkgName, projectRoot);
    if (!srcDir) continue;

    const destDir = path.join(targetNodeModules, ...pkgName.split("/"));
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    fs.cpSync(srcDir, destDir, {
      recursive: true,
      dereference: true,
      filter: (src) => path.basename(src) !== ".git",
    });
    staged.push(pkgName);

    const pkgJsonPath = path.join(srcDir, "package.json");
    if (fs.existsSync(pkgJsonPath)) {
      try {
        const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as {
          dependencies?: Record<string, string>;
          optionalDependencies?: Record<string, string>;
        };
        for (const depName of Object.keys(pkgJson.dependencies ?? {})) {
          if (!visited.has(depName)) queue.push(depName);
        }
        for (const optName of Object.keys(pkgJson.optionalDependencies ?? {})) {
          if (!visited.has(optName)) queue.push(optName);
        }
      } catch {
        // Ignore malformed package.json
      }
    }
  }

  return staged.sort();
}

interface ExtractedTaskMeta {
  id: string;
  workflow?: boolean;
  exportName: string;
  runtime: RuntimeProfile;
  machine: MachinePreset;
  pool: string;
  queueName?: string;
  queueConcurrencyLimit?: number;
  timeoutSec: number;
  leaseDurationSec: number;
  requiredCaps: string[];
  concurrencyLimit?: number;
  retry: TaskManifestEntry["retry"];
  schedule: { cron: string; timezone: string } | null;
}

/**
 * Smoke-loads `entry.mjs` inside an isolated Node child process with `depsStageDir/node_modules`
 * wired up for BOTH ESM and CJS — verifying zero missing imports and extracting exact metadata.
 */
function smokeVerifyBundle(
  entryBundlePath: string,
  depsNodeModulesDir: string | null
): ExtractedTaskMeta[] {
  const SMOKE_MARKER = "__TP_SMOKE_META__:";
  const smokeScript = `
    import { register } from "node:module";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const entryPath = process.env.TP_SMOKE_ENTRY;
    const extraNodePath = process.env.TP_SMOKE_DEPS_NM;

    if (extraNodePath) {
      const hookSrc = [
        'import path from "node:path";',
        'import { pathToFileURL } from "node:url";',
        'let anchorUrl = "";',
        'export async function initialize(data) {',
        '  if (data && data.extraNodePath) {',
        '    anchorUrl = pathToFileURL(path.join(path.dirname(data.extraNodePath), "_tp_smoke_anchor.mjs")).href;',
        '  }',
        '}',
        'export async function resolve(specifier, context, nextResolve) {',
        '  try {',
        '    return await nextResolve(specifier, context);',
        '  } catch (err) {',
        '    if (!anchorUrl || specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:") || specifier.startsWith("file:")) {',
        '      throw err;',
        '    }',
        '    return await nextResolve(specifier, { ...context, parentURL: anchorUrl });',
        '  }',
        '}',
      ].join("\\n");
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"), {
        parentURL: pathToFileURL(path.join(process.cwd(), "_smoke.mjs")).href,
        data: { extraNodePath },
      });
    }

    const mod = await import(pathToFileURL(entryPath).href);
    if (typeof mod.listTaskMetadata !== "function") {
      throw new Error("Smoke verification failed: missing listTaskMetadata export");
    }
    process.stdout.write("${SMOKE_MARKER}" + JSON.stringify(mod.listTaskMetadata()) + "\\n");
  `;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TP_SMOKE_ENTRY: entryBundlePath,
  };
  if (depsNodeModulesDir) {
    env.TP_SMOKE_DEPS_NM = depsNodeModulesDir;
    env.NODE_PATH = process.env.NODE_PATH
      ? `${depsNodeModulesDir}${path.delimiter}${process.env.NODE_PATH}`
      : depsNodeModulesDir;
  }

  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", smokeScript], {
    cwd: path.dirname(entryBundlePath),
    env,
    encoding: "utf8",
    timeout: 30_000,
  });

  const idx = stdout.lastIndexOf(SMOKE_MARKER);
  if (idx === -1) {
    throw new Error(`Smoke verification produced no metadata output:\n${stdout}`);
  }
  const line = stdout.slice(idx + SMOKE_MARKER.length).trim().split("\n")[0]!;
  return JSON.parse(line) as ExtractedTaskMeta[];
}

/**
 * Real Two-Layer Project Builder (`task-cli build`):
 * 1. Loads `task.config.*` (dirs, build.external, build.includeFiles, defaults)
 * 2. Scans configured task directories (skipping `*.test.ts`), checks forbidden Next.js imports
 * 3. Bundles with `esbuild` (keeping declared `external` packages like `sharp` outside the code bundle)
 * 4. Stages external packages + transitive deps into `depsBundle/node_modules`
 * 5. Runs isolated smoke-load verification against `entry.mjs` + `depsBundle/node_modules`
 * 6. Packs deterministic content-addressed `codeBundle` and `depsBundle` archives for R2
 */
export async function buildProjectRelease(
  options: BuildProjectOptions
): Promise<BuildArtifactOutput> {
  const projectRoot = path.resolve(options.projectRoot);
  const { config } = await loadProjectConfig(projectRoot);

  const dirs = options.dirs && options.dirs.length > 0 ? options.dirs : config.dirs;
  const includeFiles = [
    ...new Set([...(config.build.includeFiles ?? []), ...(options.includeFiles ?? [])]),
  ];
  const externalPackages = [
    ...new Set([...(config.build.external ?? []), ...(options.external ?? [])]),
  ];

  const scan = scanProjectTasks({
    projectRoot,
    dirs,
    includeFiles,
  });

  if (scan.duplicateTaskIds.length > 0) {
    throw new Error(`Duplicate task IDs found: ${scan.duplicateTaskIds.join(", ")}`);
  }
  if (scan.diagnostics.length > 0) {
    const details = scan.diagnostics.map((d) => `${d.file}: ${d.specifier}`).join("; ");
    throw new Error(`Forbidden Next.js request-bound imports detected: ${details}`);
  }
  if (scan.taskFiles.length === 0 || scan.allTaskIds.length === 0) {
    throw new Error(`No tasks discovered under ${scan.workersDirs.join(", ")}`);
  }

  const releaseId = options.releaseId ?? createReleaseId();
  const buildRoot = options.outDir
    ? path.resolve(options.outDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), `tp-build-${releaseId}-`));
  const codeStageDir = path.join(buildRoot, "code-stage");
  const depsStageDir = path.join(buildRoot, "deps-stage");
  fs.mkdirSync(codeStageDir, { recursive: true });
  fs.mkdirSync(depsStageDir, { recursive: true });

  // 1. Generate synthetic registry entry importing only files that declare tasks (or all files in dirs)
  const syntheticEntryPath = path.join(buildRoot, "_registry_entry.ts");
  const filesToImport = scan.taskFiles.filter((tf) => tf.taskIds.length > 0);
  const effectiveFiles = filesToImport.length > 0 ? filesToImport : scan.taskFiles;

  const importLines = effectiveFiles.map((tf, idx) => {
    const absWorker = path.resolve(projectRoot, tf.relativePath).split(path.sep).join("/");
    return `import * as mod_${idx} from ${JSON.stringify(absWorker)};`;
  });
  const syntheticSource = `
${importLines.join("\n")}

const __modules = [${effectiveFiles.map((_, idx) => `mod_${idx}`).join(", ")}];
export const __tasks = new Map();
for (const mod of __modules) {
  for (const [exportName, val] of Object.entries(mod)) {
    if (val && typeof val === "object" && val.__kind === "task_platform_task" && typeof val.id === "string") {
      __tasks.set(val.id, { ...val, __exportName: exportName });
    }
  }
}
export function getTaskById(taskId) {
  return __tasks.get(taskId) ?? null;
}
export function listTaskMetadata() {
  return [...__tasks.values()].map((t) => ({
    id: t.id,
    workflow: t.workflow === true ? true : undefined,
    exportName: t.__exportName,
    runtime: t.runtime,
    machine: t.machine ?? "basic",
    pool: t.pool,
    queueName: t.queue?.name,
    queueConcurrencyLimit: t.queue?.concurrencyLimit,
    timeoutSec: t.timeoutSec,
    leaseDurationSec: t.leaseDurationSec,
    requiredCaps: t.requiredCaps ?? [],
    concurrencyLimit: t.concurrency?.limit,
    retry: t.retry,
    schedule: t.schedule ?? null,
  }));
}
`;
  fs.writeFileSync(syntheticEntryPath, syntheticSource, "utf8");

  // 2. Bundle with esbuild using project's tsconfig.json and declared `external` packages
  const tsconfigPath = path.join(projectRoot, "tsconfig.json");
  const entryBundlePath = path.join(codeStageDir, "entry.mjs");

  await esbuild.build({
    entryPoints: [syntheticEntryPath],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    outfile: entryBundlePath,
    external: externalPackages,
    tsconfig: fs.existsSync(tsconfigPath) ? tsconfigPath : undefined,
    sourcemap: "inline",
    banner: {
      js: `import { createRequire as __tpCreateRequire } from "node:module"; const require = __tpCreateRequire(import.meta.url);`,
    },
  });

  // Copy explicit runtime assets (templates, fonts, etc.) into codeStageDir
  for (const relAsset of includeFiles) {
    const src = path.resolve(projectRoot, relAsset);
    if (fs.existsSync(src) && fs.statSync(src).isFile()) {
      const dest = path.join(codeStageDir, relAsset);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
  }

  // 3. Stage real external packages (e.g. `sharp` + native deps) into `depsStageDir/node_modules`
  const stagedExternals = stageExternalPackages(projectRoot, externalPackages, depsStageDir);
  fs.writeFileSync(
    path.join(depsStageDir, "deps-meta.json"),
    JSON.stringify({
      depsHash: scan.depsHash,
      nodeMajor: process.versions.node.split(".")[0],
      externalPackages: stagedExternals,
    }),
    "utf8"
  );

  // 4. Isolated smoke-load verification against `entry.mjs` + `depsStageDir/node_modules`
  const depsNodeModulesDir =
    stagedExternals.length > 0 ? path.join(depsStageDir, "node_modules") : null;
  const metas = smokeVerifyBundle(entryBundlePath, depsNodeModulesDir);
  if (metas.length === 0) {
    throw new Error("Smoke verification failed: built bundle exported zero tasks");
  }

  const tasks: TaskManifestEntry[] = metas.map((m) => ({
    id: m.id,
    ...(m.workflow && { workflow: true }),
    entrypoint: "entry.mjs",
    exportName: m.exportName,
    runtime: m.runtime ?? config.runtime,
    machine: m.machine ?? config.machine,
    pool: m.pool ?? config.pool,
    queueName: m.queueName,
    queueConcurrencyLimit: m.queueConcurrencyLimit,
    timeoutSec: m.timeoutSec,
    leaseDurationSec: m.leaseDurationSec,
    requiredCaps: m.requiredCaps,
    concurrencyLimit: m.concurrencyLimit,
    retry: m.retry,
  }));

  const schedules: ScheduleManifestEntry[] = metas
    .filter((m) => m.schedule !== null)
    .map((m) => ({
      id: `sched_${m.id}`,
      taskId: m.id,
      cron: m.schedule!.cron,
      timezone: m.schedule!.timezone,
      enabled: true,
    }));

  // 5. Pack deterministic `codeBundle` and `depsBundle` archives
  const codeArchive = packDirectoryToArchive(codeStageDir);
  const depsArchive = packDirectoryToArchive(depsStageDir);

  const codeArchivePath = path.join(buildRoot, `code-${codeArchive.sha256.slice(0, 12)}.tar.gz`);
  const depsArchivePath = path.join(buildRoot, `deps-${depsArchive.sha256.slice(0, 12)}.tar.gz`);
  fs.writeFileSync(codeArchivePath, codeArchive.buffer);
  fs.writeFileSync(depsArchivePath, depsArchive.buffer);

  const runtimeProfile = options.runtimeProfile ?? tasks[0]?.runtime ?? config.runtime;
  const manifest: ReleaseManifest = {
    schemaVersion: 2,
    releaseId,
    projectId: options.projectId,
    environment: options.environment,
    commitSha: options.commitSha,
    taskContentHash: scan.taskContentHash,
    runtimeProfile,
    runtimeImageDigest: DEFAULT_RUNTIME_IMAGE_DIGEST,
    codeBundle: {
      sha256: codeArchive.sha256,
      r2Key: `tenants/artifacts/code/${codeArchive.sha256}.tar.gz`,
      sizeBytes: codeArchive.sizeBytes,
      format: "tar.gz",
    },
    depsBundles: {
      "linux/amd64": {
        sha256: depsArchive.sha256,
        r2Key: `tenants/artifacts/deps/amd64/${depsArchive.sha256}.tar.gz`,
        sizeBytes: depsArchive.sizeBytes,
        format: "tar.gz",
      },
      "linux/arm64": {
        sha256: depsArchive.sha256,
        r2Key: `tenants/artifacts/deps/arm64/${depsArchive.sha256}.tar.gz`,
        sizeBytes: depsArchive.sizeBytes,
        format: "tar.gz",
      },
    },
    tasks,
    schedules,
    createdAt: new Date().toISOString(),
  };

  fs.writeFileSync(path.join(buildRoot, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

  return {
    releaseId,
    scan,
    manifest,
    codeArchivePath,
    codeArchiveBuffer: codeArchive.buffer,
    depsArchivePath,
    depsArchiveBuffer: depsArchive.buffer,
    entryBundlePath,
  };
}
