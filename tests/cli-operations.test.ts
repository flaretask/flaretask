import { afterEach, describe, expect, it, vi } from "vitest";
import { endpoint, handleOperation, taskTarget } from "../packages/cli/src/operations.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("CLI routing and safer defaults", () => {
  it.each([
    "http://service.invalid", "https://user:pass@service.invalid", "https://service.invalid?key=value",
    "https://service.invalid/v1", "http://localhost.example.invalid", "ftp://127.0.0.1",
  ])("rejects unsafe service URL %s", (url) => expect(() => endpoint(url)).toThrow());

  it("never sends a supplied key to an implicit local origin or a fallback key to a remote service", () => {
    vi.stubEnv("TASK_PLATFORM_API_KEY", "some-key");
    vi.stubEnv("TASK_PLATFORM_API_URL", undefined);
    expect(taskTarget).toThrow(/TASK_PLATFORM_API_URL/);
    vi.stubEnv("TASK_PLATFORM_API_URL", "https://jobs.example.invalid");
    vi.stubEnv("TASK_PLATFORM_API_KEY", undefined);
    expect(taskTarget).toThrow(/TASK_PLATFORM_API_KEY/);
    expect(endpoint("ws://localhost:8787/v1/pools/dev:local/connect", true).local).toBe(true);
    expect(() => endpoint("ws://remote.invalid", true)).toThrow();
  });

  it("requires replay consent and validates flags before connecting", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(handleOperation(["runs","retry","run_s0_123"])).rejects.toThrow(/repeat external effects/);
    await expect(handleOperation(["runs","cancel","bad","--latest"])).rejects.toThrow(/Invalid arguments/);
    await expect(handleOperation(["trigger","hello","--input","broken"])).rejects.toThrow(/valid JSON/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses named secret sources and prints only metadata", async () => {
    vi.stubEnv("TASK_PLATFORM_API_KEY","api-key");
    vi.stubEnv("TASK_PLATFORM_API_URL","https://jobs.example.invalid");
    vi.stubEnv("FAKE_PROVIDER_KEY","placeholder-value");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const fetch = vi.fn(async () => Response.json({ stored: true }));
    vi.stubGlobal("fetch", fetch);
    await handleOperation(["secrets","set","MAIL","--from-env","FAKE_PROVIDER_KEY","--pools","cloudflare"]);
    expect(fetch).toHaveBeenCalledWith("https://jobs.example.invalid/v1/secrets/MAIL", expect.objectContaining({
      redirect:"error", method:"PUT", body:JSON.stringify({value:"placeholder-value",allowedPools:["cloudflare"]}),
    }));
    expect(JSON.stringify(log.mock.calls)).not.toContain("placeholder-value");
  });

  it("keeps explicit null on a new default release and surfaces lineage", async () => {
    vi.stubEnv("TASK_PLATFORM_API_KEY","api-key");
    vi.stubEnv("TASK_PLATFORM_API_URL","https://jobs.example.invalid");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const id = "run_s0_0mycll8nlvut0pwv97d";
    const fetch = vi.fn(async () => Response.json({ runId: "run_s0_0mycll4m6u1zufke02w", status: "queued",
      releaseId: "rel_new", replayedFrom: id, deduplicated: false }));
    vi.stubGlobal("fetch", fetch);
    await handleOperation(["runs","retry",id,"--input","null","--latest","--yes"]);
    expect(fetch).toHaveBeenCalledWith("https://jobs.example.invalid/v1/runs/" + id + "/replay",
      expect.objectContaining({body:JSON.stringify({input:null,releaseMode:"latest"}), redirect:"error"}));
    expect(log.mock.calls[0]?.[0]).toContain(id);
  });
});
