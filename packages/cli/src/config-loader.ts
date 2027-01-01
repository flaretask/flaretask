import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import {
  normalizePlatformConfig,
  type NormalizedTaskPlatformConfig,
  type TaskPlatformConfig,
} from "@flaretask/sdk";

const CONFIG_CANDIDATES = [
  "task.config.ts",
  "task.config.mts",
  "task.config.mjs",
  "task.config.js",
  "task.config.json",
];

export interface LoadedProjectConfig {
  configPath: string | null;
  config: NormalizedTaskPlatformConfig;
}

export function findConfigFile(projectRoot: string): string | null {
  for (const name of CONFIG_CANDIDATES) {
    const abs = path.join(projectRoot, name);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return abs;
    }
  }
  return null;
}

function autoDetectDefaultDirs(projectRoot: string): string[] {
  if (fs.existsSync(path.join(projectRoot, "workers"))) {
    return ["./workers"];
  }
  if (fs.existsSync(path.join(projectRoot, "src", "trigger"))) {
    return ["./src/trigger"];
  }
  return ["./workers"];
}

/**
 * Loads `task.config.{ts,mts,mjs,js,json}` if present; otherwise applies smart defaults
 * (`./workers` or `./src/trigger`).
 */
export async function loadProjectConfig(projectRoot: string): Promise<LoadedProjectConfig> {
  const absRoot = path.resolve(projectRoot);
  const configPath = findConfigFile(absRoot);

  if (!configPath) {
    return {
      configPath: null,
      config: normalizePlatformConfig({
        dirs: autoDetectDefaultDirs(absRoot),
      }),
    };
  }

  if (configPath.endsWith(".json")) {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as TaskPlatformConfig;
    return {
      configPath,
      config: normalizePlatformConfig({
        ...raw,
        dirs: raw.dirs && raw.dirs.length > 0 ? raw.dirs : autoDetectDefaultDirs(absRoot),
      }),
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-cfg-"));
  const outFile = path.join(tmpDir, "task.config.mjs");
  try {
    await esbuild.build({
      entryPoints: [configPath],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      outfile: outFile,
    });
    const mod = (await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`)) as {
      default?: TaskPlatformConfig;
      config?: TaskPlatformConfig;
    };
    const raw = mod.default ?? mod.config ?? {};
    return {
      configPath,
      config: normalizePlatformConfig({
        ...raw,
        dirs: raw.dirs && raw.dirs.length > 0 ? raw.dirs : autoDetectDefaultDirs(absRoot),
      }),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
