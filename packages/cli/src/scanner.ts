import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findConfigFile } from "./config-loader.js";

export interface ForbiddenImportDiagnostic {
  file: string;
  specifier: string;
  reason: string;
}

export interface DiscoveredTaskFile {
  relativePath: string;
  taskIds: string[];
}

export interface ScanResult {
  projectRoot: string;
  /** Primary scanned directory (first entry of `workersDirs`, kept for backward compatibility). */
  workersDir: string;
  /** All scanned task directories (e.g. `["./src/trigger"]` or `["./workers"]`). */
  workersDirs: string[];
  taskFiles: DiscoveredTaskFile[];
  allTaskIds: string[];
  duplicateTaskIds: string[];
  /** SHA-256 over scanned task dirs + transitive local lib/ imports + includeFiles + task.config.* */
  codeHash: string;
  /** SHA-256 over lockfile (or package.json) + Node major version */
  depsHash: string;
  /** Combined content hash: unchanged on pure frontend edits -> 0s no-op deploy */
  taskContentHash: string;
  trackedSourceFiles: string[];
  diagnostics: ForbiddenImportDiagnostic[];
}

const FORBIDDEN_NEXT_MODULES: Record<string, string> = {
  "next/headers":
    "Request-scoped headers/cookies are unavailable in background tasks. Extract needed values in your Next.js server action/route and pass them in task input.",
  "next/cookies":
    "Request-scoped cookies are unavailable in background tasks. Pass needed values explicitly in task input.",
  "next/navigation": "Next.js navigation hooks/redirects cannot run in background tasks.",
  "next/cache":
    "Next.js runtime cache invalidation (revalidatePath/revalidateTag) only works inside the Next.js server process. Trigger a signed webhook back to Next.js instead.",
};

const IMPORT_RE =
  /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g;
const TASK_ID_RE =
  /\b(?:workflow|schemaTask|schedules\.task|task)\s*(?:<[^()]*?>)?\s*\(\s*\{[\s\S]*?\bid\s*:\s*['"]([^'"]+)['"]/g;

export interface ScanOptions {
  projectRoot: string;
  /** Multiple task directories (e.g. `["./src/trigger"]`). Takes precedence over `workersDir`. */
  dirs?: string[];
  /** Legacy single workers directory (defaults to `"workers"`). */
  workersDir?: string;
  includeFiles?: string[];
  nodeMajor?: string;
}

/**
 * Scans configured task directories (`workers/`, `src/trigger/`, etc.), skips test files,
 * resolves transitive local imports (including `@/` tsconfig aliases), flags Next.js
 * request-bound imports, and computes deterministic `codeHash`, `depsHash`, and `taskContentHash`.
 */
export function scanProjectTasks(options: ScanOptions): ScanResult {
  const projectRoot = path.resolve(options.projectRoot);
  const rawDirs =
    options.dirs && options.dirs.length > 0
      ? options.dirs
      : [options.workersDir ?? "workers"];
  const workersDirs = rawDirs.map((d) => path.resolve(projectRoot, d));
  const nodeMajor = options.nodeMajor ?? process.versions.node.split(".")[0] ?? "22";

  for (const dir of workersDirs) {
    if (!fs.existsSync(dir)) {
      throw new Error(`Workers directory not found: ${dir}`);
    }
  }

  const tsconfigPaths = loadTsconfigPaths(projectRoot);
  const workerFilesSet = new Set<string>();
  for (const dir of workersDirs) {
    for (const f of walkSourceFiles(dir)) {
      workerFilesSet.add(f);
    }
  }
  const workerFiles = [...workerFilesSet].sort();

  const taskFiles: DiscoveredTaskFile[] = [];
  const taskIdCounts = new Map<string, number>();

  for (const absFile of workerFiles) {
    const content = fs.readFileSync(absFile, "utf8");
    const ids: string[] = [];
    for (const m of content.matchAll(TASK_ID_RE)) {
      const id = m[1];
      if (id) {
        ids.push(id);
        taskIdCounts.set(id, (taskIdCounts.get(id) ?? 0) + 1);
      }
    }
    taskFiles.push({
      relativePath: toPosix(path.relative(projectRoot, absFile)),
      taskIds: ids,
    });
  }

  const duplicateTaskIds = [...taskIdCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id);

  // BFS transitive local dependency graph starting from all worker files
  const visited = new Set<string>();
  const queue = [...workerFiles];
  const diagnostics: ForbiddenImportDiagnostic[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);

    const content = fs.readFileSync(current, "utf8");
    const relCurrent = toPosix(path.relative(projectRoot, current));

    for (const match of content.matchAll(IMPORT_RE)) {
      const spec = match[1] ?? match[2];
      if (!spec) continue;

      const forbiddenReason = FORBIDDEN_NEXT_MODULES[spec];
      if (forbiddenReason) {
        diagnostics.push({
          file: relCurrent,
          specifier: spec,
          reason: forbiddenReason,
        });
        continue;
      }

      const resolved = resolveLocalImport(projectRoot, current, spec, tsconfigPaths);
      if (resolved && !visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }

  // Include explicit runtime assets (templates, fonts, schemas) and task.config.*
  for (const extra of options.includeFiles ?? []) {
    const absExtra = path.resolve(projectRoot, extra);
    if (fs.existsSync(absExtra) && fs.statSync(absExtra).isFile()) {
      visited.add(absExtra);
    }
  }
  const configFile = findConfigFile(projectRoot);
  if (configFile) {
    visited.add(configFile);
  }

  const trackedSourceFiles = [...visited]
    .map((f) => ({ abs: f, rel: toPosix(path.relative(projectRoot, f)) }))
    .sort((a, b) => a.rel.localeCompare(b.rel));

  const codeHasher = crypto.createHash("sha256");
  for (const item of trackedSourceFiles) {
    codeHasher.update(item.rel);
    codeHasher.update("\0");
    codeHasher.update(fs.readFileSync(item.abs));
    codeHasher.update("\0");
  }
  const codeHash = codeHasher.digest("hex");

  const depsHasher = crypto.createHash("sha256");
  depsHasher.update(`node:${nodeMajor}\0`);
  const lockCandidates = [
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock",
    "bun.lockb",
    "package.json",
  ];
  for (const candidate of lockCandidates) {
    const abs = path.join(projectRoot, candidate);
    if (fs.existsSync(abs)) {
      depsHasher.update(candidate);
      depsHasher.update("\0");
      depsHasher.update(fs.readFileSync(abs));
      break;
    }
  }
  const depsHash = depsHasher.digest("hex");

  const taskContentHash = crypto
    .createHash("sha256")
    .update(`v2:${depsHash}:${codeHash}`)
    .digest("hex");

  return {
    projectRoot,
    workersDir: workersDirs[0]!,
    workersDirs,
    taskFiles,
    allTaskIds: [...taskIdCounts.keys()].sort(),
    duplicateTaskIds,
    codeHash,
    depsHash,
    taskContentHash,
    trackedSourceFiles: trackedSourceFiles.map((x) => x.rel),
    diagnostics,
  };
}

function isTestFileName(name: string): boolean {
  return /\.(test|spec)\.(ts|tsx|mts|js|mjs|cjs)$/i.test(name);
}

function walkSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(full));
    } else if (
      /\.(ts|tsx|mts|js|mjs)$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts") &&
      !isTestFileName(entry.name)
    ) {
      results.push(full);
    }
  }
  return results.sort();
}

function loadTsconfigPaths(projectRoot: string): Record<string, string[]> {
  const tsconfigPath = path.join(projectRoot, "tsconfig.json");
  if (!fs.existsSync(tsconfigPath)) return {};
  try {
    const raw = fs
      .readFileSync(tsconfigPath, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    const parsed = JSON.parse(raw) as { compilerOptions?: { paths?: Record<string, string[]> } };
    return parsed.compilerOptions?.paths ?? {};
  } catch {
    return {};
  }
}

function resolveLocalImport(
  projectRoot: string,
  fromFile: string,
  spec: string,
  pathsMap: Record<string, string[]>
): string | null {
  let candidateBase: string | null = null;

  if (spec.startsWith("./") || spec.startsWith("../")) {
    candidateBase = path.resolve(path.dirname(fromFile), spec);
  } else {
    for (const [pattern, targets] of Object.entries(pathsMap)) {
      const prefix = pattern.replace(/\*$/, "");
      if (spec.startsWith(prefix) && targets[0]) {
        const targetPrefix = targets[0].replace(/\*$/, "");
        const rest = spec.slice(prefix.length);
        candidateBase = path.resolve(projectRoot, targetPrefix, rest);
        break;
      }
    }
  }

  if (!candidateBase) return null;

  const stripped = candidateBase.replace(/\.js$/, "");
  const probes = [
    candidateBase,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.js`,
    `${stripped}.mjs`,
    path.join(stripped, "index.ts"),
    path.join(stripped, "index.tsx"),
    path.join(stripped, "index.js"),
  ];

  for (const probe of probes) {
    if (fs.existsSync(probe) && fs.statSync(probe).isFile()) {
      return probe;
    }
  }
  return null;
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}
