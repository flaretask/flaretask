import fs from "node:fs";
import path from "node:path";
import type { Miniflare } from "miniflare";

// Use the same SQL files as remote D1. Early local builds already had some
// v2 columns in 0001, so inspect the schema before applying each ALTER.
export async function migrateLocalCatalog(db: Awaited<ReturnType<Miniflare["getD1Database"]>>, dir = path.resolve("apps/control-plane/migrations")) {
  for (const file of fs
    .readdirSync(dir)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort()) {
    const sql = fs.readFileSync(path.join(dir, file), "utf8").replace(/--[^\n]*/g, "");
    for (const stmt of sql
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean)) {
      const alter = /^ALTER TABLE (\w+) ADD COLUMN (\w+) /i.exec(stmt);
      if (alter) {
        const columns = await db.prepare(`PRAGMA table_info(${alter[1]})`).all<{ name: string }>();
        if (columns.results.some((col) => col.name === alter[2])) continue;
      }
      await db.prepare(stmt).run();
    }
  }
}
