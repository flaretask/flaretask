import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INLINE_PAYLOAD_LIMIT_BYTES } from "@flaretask/protocol";
import { createTasksClient } from "@flaretask/sdk";
import { startEmbeddedDevServer } from "../packages/cli/src/dev-runner.js";
import { resolveTaskTarget } from "../packages/cli/src/operations.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("Existing app (Next.js / Hono) local dev loop & clean npm scaffolding", () => {
  it("runs embedded local dev server in an existing Next.js-style project (no trigger.ts), hot-reloads without auto-triggering on save, preserves persistent dev key, and hydrates >128 KB R2 outputs via retrieveOutput()", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-nextjs-dev-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));

    // Simulate a real Next.js repo with `src/trigger/` (no `workers/`, no `trigger.ts`, no vendored `packages/`)
    fs.mkdirSync(path.join(dir, "src", "trigger"), { recursive: true });
    const sdkDist = path.resolve(process.cwd(), "packages/sdk/dist/index.js");
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "my-nextjs-saas", private: true, type: "module" })
    );
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          paths: { "@flaretask/sdk": [sdkDist] },
        },
      })
    );
    fs.writeFileSync(
      path.join(dir, ".env.local"),
      "DATABASE_URL=postgres://localhost/mydb\nNEXT_PUBLIC_APP_NAME=MySaaS\n"
    );

    const taskFile = path.join(dir, "src", "trigger", "email.ts");
    fs.writeFileSync(
      taskFile,
      `import { task } from "@flaretask/sdk";
export const sendWelcome = task({
  id: "email.welcome",
  async run(input: { email: string; large?: boolean }) {
    if (input.large) {
      return { email: input.email, version: 1, payload: "X".repeat(${INLINE_PAYLOAD_LIMIT_BYTES + 24_000}) };
    }
    return { email: input.email, version: 1 };
  },
});`
    );

    const logs: string[] = [];
    const server1 = await startEmbeddedDevServer({
      projectRoot: dir,
      port: 0,
      writeEnvPath: ".env.local",
      openBrowser: false,
      watchFiles: true,
      log: (m) => logs.push(m),
    });
    cleanups.push(() => server1.close());

    // 1. Check .env.local preserved existing app variables and added local TASK_PLATFORM_API_*
    const envContent = fs.readFileSync(path.join(dir, ".env.local"), "utf8");
    expect(envContent).toContain("DATABASE_URL=postgres://localhost/mydb");
    expect(envContent).toContain("NEXT_PUBLIC_APP_NAME=MySaaS");
    expect(envContent).toContain(`TASK_PLATFORM_API_URL=${server1.origin}`);
    expect(envContent).toContain(`TASK_PLATFORM_API_KEY=${server1.apiKey}`);

    const client = createTasksClient({ apiUrl: server1.origin, apiKey: server1.apiKey });

    // 2. Saving / starting must NOT have auto-triggered any run on its own!
    const initialList = await client.listRuns();
    expect(initialList.data).toHaveLength(0);

    // 3. Trigger large (>128 KB) task from simulated Next.js Server Action & retrieve via retrieveOutput()
    const largeHandle = await client.trigger("email.welcome", { email: "ada@example.com", large: true });
    await client.waitForRun(largeHandle.runId, { maxWaitMs: 30_000 });
    const retrieved = await client.retrieveOutput<{ email: string; version: number; payload: string }>(
      largeHandle.runId
    );
    expect(retrieved.status).toBe("succeeded");
    expect(retrieved.run.output?.kind).toBe("r2");
    expect(retrieved.output?.email).toBe("ada@example.com");
    expect(retrieved.output?.version).toBe(1);
    expect(retrieved.output?.payload.length).toBe(INLINE_PAYLOAD_LIMIT_BYTES + 24_000);

    // 4. Edit task file -> hot-reloads new release WITHOUT auto-triggering any extra run!
    fs.writeFileSync(
      taskFile,
      `import { task } from "@flaretask/sdk";
export const sendWelcome = task({
  id: "email.welcome",
  async run(input: { email: string }) {
    return { email: input.email, version: 2 };
  },
});`
    );

    await vi.waitFor(
      () => {
        expect(logs.some((l) => l.includes("Reloaded 1 task(s)"))).toBe(true);
      },
      { timeout: 15_000 }
    );

    const v2Result = await client.triggerAndWait<{ email: string; version: number }>(
      "email.welcome",
      { email: "grace@example.com" },
      { maxWaitMs: 30_000 }
    );
    expect(v2Result).toMatchObject({
      ok: true,
      output: { email: "grace@example.com", version: 2 },
    });

    const firstKey = server1.apiKey;
    // Active local dev session should be auto-discovered by CLI commands even on a random ephemeral port
    const prevUrl = process.env.TASK_PLATFORM_API_URL;
    const prevKey = process.env.TASK_PLATFORM_API_KEY;
    delete process.env.TASK_PLATFORM_API_URL;
    delete process.env.TASK_PLATFORM_API_KEY;
    try {
      const discovered = await resolveTaskTarget(dir);
      expect(discovered).toEqual({ apiUrl: server1.origin, apiKey: server1.apiKey, local: true });
    } finally {
      if (prevUrl !== undefined) process.env.TASK_PLATFORM_API_URL = prevUrl;
      if (prevKey !== undefined) process.env.TASK_PLATFORM_API_KEY = prevKey;
    }
    await server1.close();
    expect(fs.existsSync(path.join(dir, ".flaretask", "local", "session.json"))).toBe(false);

    // 5. Restart server -> persistent local dev key is preserved so Next.js .env.local stays valid!
    const server2 = await startEmbeddedDevServer({
      projectRoot: dir,
      port: 0,
      openBrowser: false,
      watchFiles: false,
      log: () => {},
    });
    cleanups.push(() => server2.close());
    expect(server2.apiKey).toBe(firstKey);
  });

  it("scaffolds a clean npm-upgradable project by default without vendored packages/* and supports --vendored for offline use", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tp-create-npm-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const target = path.join(tmp, "Clean App");

    execFileSync(
      process.execPath,
      [
        path.resolve(process.cwd(), "packages/create-flaretask/index.mjs"),
        target,
        "--no-install",
        "--yes",
        "--template",
        "basic",
      ],
      { cwd: tmp, encoding: "utf8", windowsHide: true }
    );

    expect(fs.existsSync(path.join(target, "packages"))).toBe(false);
    expect(fs.existsSync(path.join(target, "ZOD-LICENSE"))).toBe(false);
    const pkg = JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8"));
    expect(pkg.name).toBe("clean-app");
    expect(pkg.workspaces).toBeUndefined();
    expect(pkg.overrides?.ws).toBeTruthy();
    expect(pkg.dependencies["@flaretask/sdk"]).toMatch(/^\^0\./);
    expect(pkg.devDependencies["@flaretask/cli"]).toMatch(/^\^0\./);
    expect(pkg.devDependencies["@flaretask/local"]).toMatch(/^\^0\./);
    expect(pkg.scripts.dev).toBe("flaretask dev");
    expect(fs.readFileSync(path.join(target, "trigger.ts"), "utf8")).toContain('from "@flaretask/cli/example"');

    // --vendored retains self-contained packages/* for offline workflows
    const vendored = path.join(tmp, "offline-app");
    execFileSync(
      process.execPath,
      [
        path.resolve(process.cwd(), "packages/create-flaretask/index.mjs"),
        vendored,
        "--vendored",
        "--no-install",
        "--yes",
      ],
      { cwd: tmp, encoding: "utf8", windowsHide: true }
    );
    expect(fs.existsSync(path.join(vendored, "packages", "cli"))).toBe(true);
    const vendoredPkg = JSON.parse(fs.readFileSync(path.join(vendored, "package.json"), "utf8"));
    expect(vendoredPkg.name).toBe("offline-app");
    expect(vendoredPkg.workspaces).toEqual(["packages/*"]);
  });
});
