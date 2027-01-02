import { copyFile, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compileCloud, root, sha } from "./cloud-provider.mjs";

// The npm CLI and starter use the same small, self-contained deployment directory.
const dist = join(root, "packages/cli/dist");
const output = join(dist, "cloud");
const scripts = join(root, "scripts");
const migrations = join(root, "apps/control-plane/migrations");
const { worker, supervisor, template } = await compileCloud();
const resolved = await realpath(output).catch(error => {
  if (error.code !== "ENOENT") throw error;
  return null;
});
if (await realpath(dist) !== join(await realpath(root), "packages/cli/dist") ||
    (resolved && resolved !== join(await realpath(dist), "cloud"))) {
  throw new Error("Expected the CLI build directory inside the workspace.");
}
await rm(output, { recursive: true, force: true });
await mkdir(join(output, "migrations"), { recursive: true });
for (const file of await readdir(scripts, { withFileTypes: true })) {
  if (file.isFile() && /^cloud[\w-]*\.mjs$/.test(file.name)) {
    await copyFile(join(scripts, file.name), join(output, file.name));
  }
}
for (const file of await readdir(migrations, { withFileTypes: true })) {
  if (file.isFile() && /^\d+_[\w-]+\.sql$/.test(file.name)) {
    await copyFile(join(migrations, file.name), join(output, "migrations", file.name));
  }
}
await copyFile(join(root, "apps/runtime-supervisor/Dockerfile.managed-node22"), join(output, "Dockerfile.managed-node22"));
await copyFile(join(root, "node_modules/zod/LICENSE"), join(output, "ZOD-LICENSE"));
const tour = await readFile(join(root, "packages/local/examples/tour.ts"), "utf8");
await writeFile(join(output, "tour.sha256"), sha(tour.replace(/\r\n/g, "\n")));
await writeFile(join(output, "template.json"), JSON.stringify(template) + "\n");
await writeFile(join(output, "worker.mjs"), worker);
await writeFile(join(output, "supervisor.mjs"), supervisor);
