import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as esbuild from "esbuild";
import {
  createReleaseId,
  TaskManifestEntrySchema,
  type BundleRef,
  type MachinePreset,
  type ReleaseManifest,
  type RetryPolicy,
  type RuntimeProfile,
  type ScheduleCircuitBreaker,
  type ScheduleManifestEntry,
  type TargetArch,
  type TaskManifestEntry,
  type TaskRuntimeOption,
} from "@flaretask/protocol";
import { extractArchiveToDirectory, packDirectoryToArchive } from "@flaretask/protocol/archive";
import type { TaskExplicitOverrides, TaskRetryDefaults } from "@flaretask/sdk";
import { findConfigFile, loadProjectConfig } from "./config-loader.js";
import { computeCodeHashForFiles, scanProjectTasks, type ScanResult } from "./scanner.js";
import {
  analyzeTaskWorkerCompatibility,
  buildCompanionWorkerBundle,
  resolveTaskExecutionTarget,
} from "./worker-router.js";

/**
 * Default platform base runtime image digest (immutable sha256; NEVER :latest).
 */
export const DEFAULT_RUNTIME_IMAGE_DIGEST =
  "sha256:" + crypto.createHash("sha256").update("platform/node22-slim@v0.2.0").digest("hex");

export type LinuxTarballFetcher = (pkgName: string, versionSpec: string) => Buffer | null;

export interface BuildProjectOptions {
  projectRoot: string;
  projectId: string;
  environment: string;
  releaseId?: string;
  commitSha?: string;
  dirs?: string[];
  runtimeProfile?: TaskRuntimeOption;
  containerRuntime?: Exclude<RuntimeProfile, "worker">;
  external?: string[];
  includeFiles?: string[];
  excludeEntry?: string;
  /** Enforce Linux native optionalDependencies check and strip darwin/win32 native binaries for remote cloud deploys. */
  targetPlatform?: "host" | "linux";
  /** Automatically fetch missing Linux native optionalDependencies into `.flaretask/cache/linux-deps` on macOS/Windows. */
  autoFetchLinuxExternals?: boolean;
  /** Optional custom tarball fetcher for deterministic offline cross-OS tests. */
  linuxTarballFetcher?: LinuxTarballFetcher;
  outDir?: string;
}

export interface BuildArtifactOutput {
  releaseId: string;
  scan: ScanResult;
  manifest: ReleaseManifest;
  codeArchivePath: string;
  codeArchiveBuffer: Buffer;
  workerBundlePath?: string;
  workerBundleBuffer?: Buffer;
  depsArchivePath: string;
  depsArchiveBuffer: Buffer;
  depsArchivesByArch?: Partial<Record<TargetArch, Buffer>>;
  entryBundlePath: string;
  warnings: string[];
}

/**
 * Finds an installed npm package directory by walking up `node_modules` from each directory
 * in `searchStartDirs` (crucial for pnpm's non-hoisted `.pnpm/<pkg>@ver/node_modules/<dep>` layout!).
 */
function resolvePackageDir(pkgName: string, searchStartDirs: string[]): string | null {
  for (const startDir of searchStartDirs) {
    let current = path.resolve(startDir);
    while (true) {
      const candidate = path.join(current, "node_modules", ...pkgName.split("/"));
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        return fs.realpathSync(candidate);
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return null;
}

function matchesConstraint(list: string[] | undefined, value: string): boolean {
  if (!Array.isArray(list) || list.length === 0) return true;
  const blocked = list.filter((item) => item.startsWith("!")).map((item) => item.slice(1));
  if (blocked.includes(value)) return false;
  const allowed = list.filter((item) => !item.startsWith("!"));
  return allowed.length === 0 || allowed.includes(value);
}

function looksLikeLinuxX64Optional(name: string): boolean {
  return /(?:^|[-@/])linux(?:[-/]|$)/i.test(name) &&
    /(?:x64|amd64)/i.test(name) &&
    !/musl/i.test(name);
}

function looksLikeLinuxArm64Optional(name: string): boolean {
  return /(?:^|[-@/])linux(?:[-/]|$)/i.test(name) &&
    /arm64/i.test(name) &&
    !/musl/i.test(name);
}

interface MissingLinuxRequirement {
  parent: string;
  linuxCandidates: string[];
  candidateSpecs: Record<string, string>;
}

interface StageDepsResult {
  staged: string[];
  missingLinuxPackages: MissingLinuxRequirement[];
  missingRequiredPackages: Array<{ parent: string; missing: string }>;
}

/**
 * Copies declared external packages (e.g. `sharp` and its prebuilt `@img/sharp-*` deps)
 * plus their transitive runtime dependencies into `depsStageDir/node_modules`.
 * Resolves transitive dependencies relative to each parent package's `realpath` first so
 * pnpm virtual-store dependencies are never lost.
 */
function stageExternalPackages(
  projectRoot: string,
  externalPackages: string[],
  depsStageDir: string,
  filter?: { targetOs: "linux"; targetCpu: "x64" | "arm64" },
  extraSearchRoots: string[] = []
): StageDepsResult {
  const staged: string[] = [];
  const missingLinuxPackages: MissingLinuxRequirement[] = [];
  const missingRequiredPackages: Array<{ parent: string; missing: string }> = [];
  if (externalPackages.length === 0) {
    return { staged, missingLinuxPackages, missingRequiredPackages };
  }

  const targetNodeModules = path.join(depsStageDir, "node_modules");
  fs.mkdirSync(targetNodeModules, { recursive: true });

  const visited = new Set<string>();
  const queue: Array<{ pkgName: string; fromDir: string; required: boolean; parent: string }> =
    externalPackages.map((pkgName) => ({
      pkgName,
      fromDir: projectRoot,
      required: true,
      parent: "task.config",
    }));

  while (queue.length > 0) {
    const item = queue.shift()!;
    if (visited.has(item.pkgName)) continue;

    const srcDir = resolvePackageDir(item.pkgName, [item.fromDir, projectRoot, ...extraSearchRoots]);
    if (!srcDir) {
      if (item.required && item.parent !== "task.config") {
        missingRequiredPackages.push({ parent: item.parent, missing: item.pkgName });
      }
      continue;
    }
    visited.add(item.pkgName);

    const pkgJsonPath = path.join(srcDir, "package.json");
    let pkgJson: {
      os?: string[];
      cpu?: string[];
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    } | null = null;
    if (fs.existsSync(pkgJsonPath)) {
      try {
        pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      } catch {
        pkgJson = null;
      }
    }

    if (pkgJson && filter) {
      if (!matchesConstraint(pkgJson.os, filter.targetOs) || !matchesConstraint(pkgJson.cpu, filter.targetCpu)) {
        continue;
      }
    }

    const destDir = path.join(targetNodeModules, ...item.pkgName.split("/"));
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    fs.cpSync(srcDir, destDir, {
      recursive: true,
      dereference: true,
      filter: (src) => {
        const base = path.basename(src);
        if (base === ".git" || base === "node_modules") return false;
        // Strip host-only macOS/Windows dynamic libraries when targeting Linux containers
        if (filter?.targetOs === "linux" && /\.(?:dylib|dll|pdb)$/i.test(base)) return false;
        return true;
      },
    });
    staged.push(item.pkgName);

    if (pkgJson) {
      for (const depName of Object.keys(pkgJson.dependencies ?? {})) {
        if (!visited.has(depName)) {
          queue.push({ pkgName: depName, fromDir: srcDir, required: true, parent: item.pkgName });
        }
      }
      const optMap = pkgJson.optionalDependencies ?? {};
      const optNames = Object.keys(optMap);
      const linuxX64Candidates = optNames.filter(looksLikeLinuxX64Optional);
      if (linuxX64Candidates.length > 0) {
        const searchRoots = [srcDir, projectRoot, ...extraSearchRoots];
        const hasAnyLinuxX64 = linuxX64Candidates.some((cand) => resolvePackageDir(cand, searchRoots) !== null);
        if (!hasAnyLinuxX64) {
          const candidateSpecs: Record<string, string> = {};
          for (const cand of optNames.filter((n) => looksLikeLinuxX64Optional(n) || looksLikeLinuxArm64Optional(n))) {
            candidateSpecs[cand] = optMap[cand] ?? "latest";
          }
          missingLinuxPackages.push({
            parent: item.pkgName,
            linuxCandidates: linuxX64Candidates,
            candidateSpecs,
          });
        }
      }
      for (const optName of optNames) {
        if (!visited.has(optName)) {
          queue.push({ pkgName: optName, fromDir: srcDir, required: false, parent: item.pkgName });
        }
      }
    }
  }

  return { staged: staged.sort(), missingLinuxPackages, missingRequiredPackages };
}

function defaultNpmPackFetcher(pkgName: string, versionSpec: string): Buffer | null {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tp-linux-pack-"));
  try {
    const npmExec = process.env.npm_execpath;
    const direct = Boolean(npmExec && /npm-cli\.js$/i.test(npmExec) && fs.existsSync(npmExec));
    const cmd = direct ? process.execPath : process.platform === "win32" ? "npm.cmd" : "npm";
    const args = [
      ...(direct ? [npmExec!] : []),
      "pack",
      `${pkgName}@${versionSpec}`,
      "--ignore-scripts",
      "--silent",
    ];
    const out = execFileSync(cmd, args, {
      cwd: tmp,
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const filename = out.split(/\r?\n/).pop()?.trim();
    if (!filename) return null;
    const archiveFile = path.join(tmp, filename);
    return fs.existsSync(archiveFile) ? fs.readFileSync(archiveFile) : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Populates an isolated `.flaretask/cache/linux-deps/node_modules/` directory with
 * prebuilt Linux `optionalDependencies` tarballs so macOS/Windows developers can deploy
 * native packages like `sharp` to Linux containers without Docker and without mutating
 * their local `node_modules`.
 */
function ensureLinuxOptionalPackagesCached(
  projectRoot: string,
  missing: MissingLinuxRequirement[],
  fetcher: LinuxTarballFetcher
): string {
  const cacheRoot = path.join(projectRoot, ".flaretask", "cache", "linux-deps");
  const nmRoot = path.join(cacheRoot, "node_modules");
  fs.mkdirSync(nmRoot, { recursive: true });

  for (const req of missing) {
    for (const [cand, spec] of Object.entries(req.candidateSpecs)) {
      const targetPkgDir = path.join(nmRoot, ...cand.split("/"));
      if (fs.existsSync(path.join(targetPkgDir, "package.json"))) continue;

      const tgz = fetcher(cand, spec);
      if (!tgz) continue;

      const extractTmp = fs.mkdtempSync(path.join(os.tmpdir(), "tp-tgz-ext-"));
      try {
        extractArchiveToDirectory(tgz, extractTmp);
        // npm pack archives place package contents under `package/`
        const unpackedRoot = fs.existsSync(path.join(extractTmp, "package", "package.json"))
          ? path.join(extractTmp, "package")
          : extractTmp;
        fs.mkdirSync(path.dirname(targetPkgDir), { recursive: true });
        fs.rmSync(targetPkgDir, { recursive: true, force: true });
        fs.cpSync(unpackedRoot, targetPkgDir, { recursive: true });
      } finally {
        fs.rmSync(extractTmp, { recursive: true, force: true });
      }
    }
  }

  return cacheRoot;
}

function enclosingNodeModulesPackage(filePath: string): string | null {
  const posix = filePath.split(path.sep).join("/");
  const idx = posix.lastIndexOf("/node_modules/");
  if (idx === -1) return null;
  const rest = posix.slice(idx + "/node_modules/".length);
  const parts = rest.split("/");
  if (parts[0]?.startsWith("@") && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0] || null;
}

interface ExtractedTaskMeta {
  id: string;
  workflow?: boolean;
  exportName: string;
  sourceFile: string;
  runtime: TaskRuntimeOption;
  machine: MachinePreset;
  pool: string;
  queueName?: string;
  queueConcurrencyLimit?: number;
  timeoutSec: number;
  leaseDurationSec: number;
  requiredCaps: string[];
  concurrencyLimit?: number;
  hasConcurrencyKey?: boolean;
  retry: TaskManifestEntry["retry"];
  explicit?: TaskExplicitOverrides;
  schedule: {
    cron: string;
    timezone: string;
    environments?: string[];
    circuitBreaker?: ScheduleCircuitBreaker;
  } | null;
}

function mergeRetryPolicy(
  base: RetryPolicy,
  override?: TaskRetryDefaults
): RetryPolicy {
  const initialDelayMs = override?.initialDelayMs ?? override?.minTimeoutInMs ?? base.initialDelayMs;
  const maxDelayMs = Math.max(
    initialDelayMs,
    override?.maxDelayMs ?? override?.maxTimeoutInMs ?? base.maxDelayMs
  );
  return TaskManifestEntrySchema.shape.retry.parse({
    maxAttempts: override?.maxAttempts ?? base.maxAttempts,
    backoff: override?.backoff ?? base.backoff,
    factor: override?.factor ?? base.factor,
    initialDelayMs,
    maxDelayMs,
    randomize: override?.randomize ?? base.randomize,
    disconnectGraceSec: override?.disconnectGraceSec ?? base.disconnectGraceSec,
  });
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
 * 3. Bundles with `esbuild` (`metafile: true`), auto-externalizing native `.node` addon packages if encountered
 * 4. Stages external packages + pnpm/monorepo transitive deps into `depsBundle/node_modules` (fetching missing Linux prebuilts on Mac/Windows)
 * 5. Runs isolated smoke-load verification against `entry.mjs` + `depsBundle/node_modules`
 * 6. Packs deterministic POSIX `.tar.gz` content-addressed `codeBundle` and `depsBundle` archives for R2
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
    excludeEntry: options.excludeEntry,
  });

  if (scan.duplicateTaskIds.length > 0) {
    throw new Error(`Duplicate task IDs found: ${scan.duplicateTaskIds.join(", ")}`);
  }
  if (scan.diagnostics.length > 0) {
    const details = scan.diagnostics.map((d) => `${d.file}: ${d.specifier}`).join("; ");
    throw new Error(`Forbidden Next.js request-bound imports detected: ${details}`);
  }
  if (scan.taskFiles.length === 0) {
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

  // 1. Import ALL discovered non-test files in configured task dirs so tasks defined via
  // helper functions, constants, or re-exports are never dropped by regex pre-filtering!
  const syntheticEntryPath = path.join(buildRoot, "_registry_entry.ts");
  const effectiveFiles = scan.taskFiles;

  const importLines = effectiveFiles.map((tf, idx) => {
    const absWorker = path.resolve(projectRoot, tf.relativePath).split(path.sep).join("/");
    return `import * as mod_${idx} from ${JSON.stringify(absWorker)};`;
  });
  const moduleEntries = effectiveFiles.map((tf, idx) => {
    const absWorker = path.resolve(projectRoot, tf.relativePath).split(path.sep).join("/");
    return `{ mod: mod_${idx}, sourceFile: ${JSON.stringify(absWorker)} }`;
  });
  const syntheticSource = `
${importLines.join("\n")}

const __modules = [${moduleEntries.join(", ")}];
export const __tasks = new Map();
for (const { mod, sourceFile } of __modules) {
  for (const [exportName, val] of Object.entries(mod)) {
    if (val && typeof val === "object" && val.__kind === "task_platform_task" && typeof val.id === "string") {
      if (__tasks.has(val.id)) {
        throw new Error("Duplicate task IDs found: " + val.id);
      }
      __tasks.set(val.id, { ...val, __exportName: exportName, __sourceFile: sourceFile });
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
    sourceFile: t.__sourceFile,
    runtime: t.runtime,
    machine: t.machine ?? "basic",
    pool: t.pool,
    queueName: t.queue?.name,
    queueConcurrencyLimit: t.queue?.concurrencyLimit,
    timeoutSec: t.timeoutSec,
    leaseDurationSec: t.leaseDurationSec,
    requiredCaps: t.requiredCaps ?? [],
    concurrencyLimit: t.concurrency?.limit,
    hasConcurrencyKey: typeof t.concurrency?.key === "function",
    retry: t.retry,
    explicit: t.__explicit ?? undefined,
    schedule: t.schedule ?? null,
  }));
}
`;
  fs.writeFileSync(syntheticEntryPath, syntheticSource, "utf8");

  // 2. Bundle with esbuild (`metafile: true`), automatically externalizing packages that load `.node` addons
  const tsconfigPath = path.join(projectRoot, "tsconfig.json");
  const entryBundlePath = path.join(codeStageDir, "entry.mjs");
  const warnings: string[] = [];
  const autoExternalized = new Set<string>();

  const runEsbuild = (externals: string[]) =>
    esbuild.build({
      entryPoints: [syntheticEntryPath],
      bundle: true,
      metafile: true,
      format: "esm",
      platform: "node",
      target: "node22",
      outfile: entryBundlePath,
      external: externals,
      tsconfig: fs.existsSync(tsconfigPath) ? tsconfigPath : undefined,
      sourcemap: "inline",
      banner: {
        js: `import { createRequire as __tpCreateRequire } from "node:module"; const require = __tpCreateRequire(import.meta.url);`,
      },
      plugins: [
        {
          name: "flaretask-native-addon-detector",
          setup(b) {
            b.onResolve({ filter: /\.node$/ }, (args) => {
              const owner = enclosingNodeModulesPackage(args.resolveDir || args.importer);
              if (owner && !externals.includes(owner)) {
                autoExternalized.add(owner);
              }
              return { path: args.path, external: true };
            });
          },
        },
      ],
    });

  let buildResult = await runEsbuild(externalPackages);
  if (autoExternalized.size > 0) {
    for (const pkg of autoExternalized) {
      externalPackages.push(pkg);
      warnings.push(`Automatically externalized native addon package "${pkg}" into depsBundle.`);
    }
    buildResult = await runEsbuild(externalPackages);
  }

  // Reconcile ground-truth esbuild module graph into scan.trackedSourceFiles & taskContentHash
  // so edits in monorepo packages (`@repo/db`), JSON files, or tsconfig baseUrl/extends NEVER skip deploys!
  if (buildResult.metafile) {
    const resolvedBuildRoot = path.resolve(buildRoot);
    const allTrackedAbs = new Set<string>(
      scan.trackedSourceFiles.map((rel) => path.resolve(projectRoot, rel))
    );
    const cfgFile = findConfigFile(projectRoot);
    if (cfgFile) allTrackedAbs.add(cfgFile);
    for (const extra of includeFiles) {
      const absExtra = path.resolve(projectRoot, extra);
      if (fs.existsSync(absExtra) && fs.statSync(absExtra).isFile()) allTrackedAbs.add(absExtra);
    }

    for (const inputKey of Object.keys(buildResult.metafile.inputs)) {
      const cleanedKey = inputKey.replace(/^[a-z]+:/i, "");
      const absInput = path.resolve(process.cwd(), cleanedKey);
      if (absInput.startsWith(resolvedBuildRoot)) continue;
      const posixInput = absInput.split(path.sep).join("/");
      if (posixInput.includes("/node_modules/") || posixInput.includes("/packages/sdk/dist/") || posixInput.includes("/packages/protocol/dist/")) {
        continue;
      }
      if (fs.existsSync(absInput) && fs.statSync(absInput).isFile()) {
        allTrackedAbs.add(absInput);
      }
    }

    const updated = computeCodeHashForFiles(projectRoot, allTrackedAbs);
    if (updated.codeHash !== scan.codeHash) {
      scan.trackedSourceFiles = updated.trackedSourceFiles;
      scan.codeHash = updated.codeHash;
      scan.taskContentHash = crypto
        .createHash("sha256")
        .update(`v2:${scan.depsHash}:${scan.codeHash}`)
        .digest("hex");
    }
  }

  // Copy explicit runtime assets (templates, fonts, etc.) into codeStageDir
  for (const relAsset of includeFiles) {
    const src = path.resolve(projectRoot, relAsset);
    if (fs.existsSync(src) && fs.statSync(src).isFile()) {
      const dest = path.join(codeStageDir, relAsset);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
  }

  // 3. Stage real external packages (including pnpm virtual-store transitive deps & cross-OS Linux prebuilts)
  const extraLinuxRoots: string[] = [];
  let hostStage = stageExternalPackages(projectRoot, externalPackages, depsStageDir);
  if (hostStage.missingRequiredPackages.length > 0) {
    const firstMissing = hostStage.missingRequiredPackages[0]!;
    throw new Error(
      `External package "${firstMissing.parent}" requires transitive dependency "${firstMissing.missing}", which could not be resolved from node_modules.`
    );
  }

  const shouldAutoFetchLinux =
    options.targetPlatform === "linux" &&
    hostStage.missingLinuxPackages.length > 0 &&
    (options.autoFetchLinuxExternals ??
      (Boolean(options.linuxTarballFetcher) ||
        (!process.env.VITEST && process.env.FLARETASK_OFFLINE_BUILD !== "1")));

  if (shouldAutoFetchLinux) {
    const cacheRoot = ensureLinuxOptionalPackagesCached(
      projectRoot,
      hostStage.missingLinuxPackages,
      options.linuxTarballFetcher ?? defaultNpmPackFetcher
    );
    extraLinuxRoots.push(cacheRoot);
    fs.rmSync(depsStageDir, { recursive: true, force: true });
    fs.mkdirSync(depsStageDir, { recursive: true });
    hostStage = stageExternalPackages(projectRoot, externalPackages, depsStageDir, undefined, extraLinuxRoots);
  }

  for (const missing of hostStage.missingLinuxPackages) {
    const msg =
      `External package "${missing.parent}" requires Linux native binaries (${missing.linuxCandidates.join(", ")}) ` +
      `for Linux containers, which are not installed locally on ${process.platform}. ` +
      `Install with: npm install --no-save --os=linux --cpu=x64 ${missing.linuxCandidates[0]}`;
    if (options.targetPlatform === "linux") {
      throw new Error(msg);
    }
    warnings.push(msg);
  }
  const stagedExternals = hostStage.staged;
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
    throw new Error(`No tasks discovered under ${scan.workersDirs.join(", ")}`);
  }
  // Keep scan.allTaskIds aligned with runtime smoke discovery (covers helper-wrapped tasks too!)
  scan.allTaskIds = [...new Set([...scan.allTaskIds, ...metas.map((m) => m.id)])].sort();

  const externalPkgSet = new Set(externalPackages);
  const containerRuntime: Exclude<RuntimeProfile, "worker"> =
    options.containerRuntime ??
    (options.runtimeProfile && options.runtimeProfile !== "auto" && options.runtimeProfile !== "worker"
      ? options.runtimeProfile
      : config.containerRuntime);
  const projectDefaultRuntime: TaskRuntimeOption =
    options.runtimeProfile ?? config.runtime;

  const taskSourceById = new Map<string, string>();
  const explicitWorkerTaskIds = new Set<string>();

  const tasks: TaskManifestEntry[] = metas.map((m) => {
    const exp = m.explicit;
    taskSourceById.set(m.id, m.sourceFile);
    const effectivePool = exp ? (exp.pool ?? config.pool) : (m.pool ?? config.pool);
    const effectiveTimeout = exp
      ? (exp.timeoutSec ?? TaskManifestEntrySchema.shape.timeoutSec.parse(config.maxDurationSec))
      : m.timeoutSec;
    const baseMachine = exp ? (exp.machine ?? config.machine) : (m.machine ?? config.machine);
    const requestedRuntime: TaskRuntimeOption =
      exp?.runtime !== undefined
        ? exp.runtime
        : projectDefaultRuntime;

    if (requestedRuntime === "worker") {
      explicitWorkerTaskIds.add(m.id);
    }

    const compat =
      requestedRuntime === "worker" || requestedRuntime === "auto"
        ? analyzeTaskWorkerCompatibility({
            taskSourceAbs: m.sourceFile,
            metafile: buildResult.metafile,
            externalPackages: externalPkgSet,
            autoExternalizedNativePackages: autoExternalized,
          })
        : { compatible: false, blockers: [] };

    const routed = resolveTaskExecutionTarget({
      taskId: m.id,
      requestedRuntime,
      containerRuntime,
      pool: effectivePool,
      machine: baseMachine,
      explicitMachine: exp?.machine !== undefined,
      timeoutSec: effectiveTimeout,
      compat,
    });

    return {
      id: m.id,
      ...(m.workflow && { workflow: true }),
      entrypoint: "entry.mjs",
      exportName: m.exportName,
      runtime: routed.runtime,
      machine: routed.machine,
      pool: effectivePool,
      queueName: m.queueName,
      queueConcurrencyLimit: m.queueConcurrencyLimit,
      timeoutSec: effectiveTimeout,
      leaseDurationSec: m.leaseDurationSec,
      requiredCaps: m.requiredCaps,
      concurrencyLimit: m.concurrencyLimit,
      ...(requestedRuntime === "auto" || routed.runtime === "worker"
        ? { executionReason: routed.reason }
        : {}),
      retry: exp ? mergeRetryPolicy(config.retries.default, exp.retry) : m.retry,
    };
  });

  // 4b. Compile Companion Cloudflare Worker bundle if any tasks routed to native Workers V8 Isolate
  let workerBundlePath: string | undefined;
  let workerBundleBuffer: Buffer | undefined;
  let workerBundleRef: BundleRef | undefined;

  const workerTasks = tasks.filter((t) => t.runtime === "worker");
  if (workerTasks.length > 0) {
    try {
      const builtWorker = await buildCompanionWorkerBundle({
        projectRoot,
        buildRoot,
        releaseId,
        workerTasks: workerTasks.map((t) => ({
          id: t.id,
          sourceFileAbs: taskSourceById.get(t.id)!,
        })),
        tsconfigPath,
      });
      workerBundlePath = builtWorker.bundlePath;
      workerBundleBuffer = builtWorker.bundleBuffer;
      workerBundleRef = {
        sha256: builtWorker.sha256,
        r2Key: `tenants/artifacts/worker/${builtWorker.sha256}.mjs`,
        sizeBytes: builtWorker.bundleBuffer.byteLength,
        format: "mjs",
      };
    } catch (workerBuildErr) {
      if (explicitWorkerTaskIds.size > 0) {
        throw workerBuildErr;
      }
      // Auto-routed tasks safely fall back to Container if workerd bundling fails
      const reason = workerBuildErr instanceof Error ? workerBuildErr.message : String(workerBuildErr);
      warnings.push(`Worker bundle fallback to Container (${containerRuntime}): ${reason}`);
      for (const t of workerTasks) {
        t.runtime = containerRuntime;
        t.executionReason = `auto:container (workerd bundle fallback)`;
      }
    }
  }

  const normalizedEnv = options.environment.toLowerCase();
  const schedules: ScheduleManifestEntry[] = metas
    .filter((m) => m.schedule !== null)
    .map((m) => {
      const envs = m.schedule!.environments;
      const envAllowed =
        !envs || envs.length === 0 || envs.some((e) => e.toLowerCase() === normalizedEnv);
      return {
        id: `sched_${m.id}`,
        taskId: m.id,
        cron: m.schedule!.cron,
        timezone: m.schedule!.timezone,
        enabled: envAllowed,
        ...(envs && envs.length > 0 ? { environments: envs } : {}),
        ...(m.schedule!.circuitBreaker ? { circuitBreaker: m.schedule!.circuitBreaker } : {}),
      };
    });

  // 5. Pack deterministic POSIX `.tar.gz` `codeBundle` and architecture-aware `depsBundle` archives
  const codeArchive = packDirectoryToArchive(codeStageDir);
  let depsAmd64 = packDirectoryToArchive(depsStageDir);
  let depsArm64 = depsAmd64;
  const depsArchivesByArch: Partial<Record<TargetArch, Buffer>> = {};

  if (options.targetPlatform === "linux" && externalPackages.length > 0) {
    const amd64Dir = path.join(buildRoot, "deps-stage-linux-amd64");
    const arm64Dir = path.join(buildRoot, "deps-stage-linux-arm64");
    fs.mkdirSync(amd64Dir, { recursive: true });
    fs.mkdirSync(arm64Dir, { recursive: true });
    const sAmd64 = stageExternalPackages(
      projectRoot,
      externalPackages,
      amd64Dir,
      { targetOs: "linux", targetCpu: "x64" },
      extraLinuxRoots
    );
    const sArm64 = stageExternalPackages(
      projectRoot,
      externalPackages,
      arm64Dir,
      { targetOs: "linux", targetCpu: "arm64" },
      extraLinuxRoots
    );
    fs.writeFileSync(
      path.join(amd64Dir, "deps-meta.json"),
      JSON.stringify({ depsHash: scan.depsHash, nodeMajor: process.versions.node.split(".")[0], arch: "linux/amd64", externalPackages: sAmd64.staged }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(arm64Dir, "deps-meta.json"),
      JSON.stringify({ depsHash: scan.depsHash, nodeMajor: process.versions.node.split(".")[0], arch: "linux/arm64", externalPackages: sArm64.staged }),
      "utf8"
    );
    depsAmd64 = packDirectoryToArchive(amd64Dir);
    depsArm64 = packDirectoryToArchive(arm64Dir);
  }
  depsArchivesByArch["linux/amd64"] = depsAmd64.buffer;
  depsArchivesByArch["linux/arm64"] = depsArm64.buffer;

  const codeArchivePath = path.join(buildRoot, `code-${codeArchive.sha256.slice(0, 12)}.tar.gz`);
  const depsArchivePath = path.join(buildRoot, `deps-${depsAmd64.sha256.slice(0, 12)}.tar.gz`);
  fs.writeFileSync(codeArchivePath, codeArchive.buffer);
  fs.writeFileSync(depsArchivePath, depsAmd64.buffer);

  const makeDepRef = (arch: "amd64" | "arm64", archive: { sha256: string; sizeBytes: number }): BundleRef => ({
    sha256: archive.sha256,
    r2Key: `tenants/artifacts/deps/${arch}/${archive.sha256}.tar.gz`,
    sizeBytes: archive.sizeBytes,
    format: "tar.gz",
  });

  const firstContainerRuntime = tasks.find((t) => t.runtime !== "worker")?.runtime;
  const runtimeProfile: RuntimeProfile =
    firstContainerRuntime ??
    (tasks[0]?.runtime ?? (config.runtime === "auto" ? config.containerRuntime : config.runtime));
  const manifest: ReleaseManifest = {
    schemaVersion: 2,
    releaseId,
    projectId: options.projectId,
    environment: options.environment,
    commitSha: options.commitSha,
    taskContentHash: scan.taskContentHash,
    runtimeProfile,
    runtimeImageDigest: runtimeProfile === "node24-slim"
      ? "sha256:" + crypto.createHash("sha256").update("cloudflare/debian-trixie").digest("hex")
      : DEFAULT_RUNTIME_IMAGE_DIGEST,
    codeBundle: {
      sha256: codeArchive.sha256,
      r2Key: `tenants/artifacts/code/${codeArchive.sha256}.tar.gz`,
      sizeBytes: codeArchive.sizeBytes,
      format: "tar.gz",
    },
    ...(workerBundleRef ? { workerBundle: workerBundleRef } : {}),
    depsBundles: {
      "linux/amd64": makeDepRef("amd64", depsAmd64),
      "linux/arm64": makeDepRef("arm64", depsArm64),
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
    ...(workerBundlePath ? { workerBundlePath, workerBundleBuffer } : {}),
    depsArchivePath,
    depsArchiveBuffer: depsAmd64.buffer,
    depsArchivesByArch,
    entryBundlePath,
    warnings,
  };
}
