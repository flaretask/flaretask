import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { expect, it } from "vitest";

it("upgrades legacy SchedulerDO rows before indexing queues and survives a second cold start", async () => {
  // Run the real SchedulerDO startup code against persisted, pre-SDK SQLite tables.
  const worker = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import { SchedulerDO } from "./apps/control-plane/src/do/scheduler-do.ts";
        export class UpgradeFixture {
          constructor(ctx, env) { this.ctx = ctx; this.env = env; }
          async fetch(request) {
            const sql = this.ctx.storage.sql;
            sql.exec(\`
              CREATE TABLE runs (
                run_id TEXT PRIMARY KEY, release_id TEXT, status TEXT, concurrency_key TEXT,
                next_wakeup_at_ms INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER
              );
              INSERT INTO runs (run_id, status) VALUES ('legacy-run', 'succeeded');
              CREATE TABLE schedules (schedule_id TEXT PRIMARY KEY, cron_expr TEXT);
              INSERT INTO schedules VALUES ('legacy-cron', '0 8 * * *');
            \`);
            for (let i = 0; i < 2; i++) {
              const res = await new SchedulerDO(this.ctx, this.env).fetch(request);
              if (!res.ok) return res;
              await res.text();
              if (i === 0) sql.exec("UPDATE runs SET queue_name = 'invoices'");
            }
            return Response.json({
              run: sql.exec("SELECT * FROM runs INDEXED BY idx_runs_queue WHERE queue_name IS NOT NULL").one(),
              schedule: sql.exec("SELECT * FROM schedules").one(),
            });
          }
        }
        export default {
          fetch(request, env) { return env.TEST.getByName("upgrade").fetch(request); }
        };
      `,
    },
    bundle: true,
    write: false,
    platform: "neutral",
    format: "esm",
    mainFields: ["module", "main"],
  });
  const mf = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    workers: [{
      config: {
        name: "upgrade-test",
        compatibilityDate: "2026-12-29",
        manifest: {
          mainModule: "fixture.mjs",
          modules: { "fixture.mjs": { type: "esm", contents: worker.outputFiles[0]!.text } },
        },
        exports: { UpgradeFixture: { type: "durable-object", storage: "sqlite" } },
        env: { TEST: { type: "durable-object", worker: "upgrade-test", exportName: "UpgradeFixture" } },
      },
    }],
  });
  try {
    const response = await fetch(new URL("/schedules", await mf.ready));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      run: {
        run_id: "legacy-run", status: "succeeded", queue_name: "invoices",
        tags_json: "[]", parent_run_id: null, replayed_from: null, retry_factor: 2,
      },
      schedule: {
        schedule_id: "legacy-cron", cron_expr: "0 8 * * *",
        queue_name: null, queue_concurrency_limit: null, retry_backoff: "exponential",
      },
    });
  } finally {
    await mf.dispose();
  }
});
