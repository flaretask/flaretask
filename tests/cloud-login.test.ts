import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { connectCloudflare } from "../scripts/cloud-login.mjs";

// Keep the real Wrangler boundary in the test. No process is ever launched.
const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawnSync: spawn }));

const first = "a".repeat(32);
const second = "b".repeat(32);
const token = "unit-test-secret";
const scopes = ["account:read", "user:read", "workers:write", "workers_scripts:write",
  "d1:write", "queues:write", "containers:write"];
const login = {
  loggedIn: true, authType: "OAuth Token", tokenPermissions: scopes,
  accounts: [{ id: first, name: "\x1b[31mAccount\nA\u2066" }, { id: second, name: "Second" }],
};
const oauth = { type: "oauth", token };
const env = { CLOUDFLARE_API_TOKEN: token };
const credentials = { ...env, CLOUDFLARE_ACCOUNT_ID: first };
const log = vi.fn();
const ask = vi.fn();
function responses(...values: unknown[]) {
  for (const value of values) spawn.mockReturnValueOnce(value === null
    ? { status: 1, stdout: token }
    : { status: 0, stdout: JSON.stringify(value) });
}

beforeEach(() => {
  vi.resetAllMocks();
  spawn.mockImplementation(() => { throw new Error("Unexpected Wrangler command"); });
});

describe("Cloudflare connection", () => {
  it("uses a scoped token and pinned ID without reading a login or listing accounts", async () => {
    expect(await connectCloudflare({ env: { ...env, OTHER: "no" }, account: first })).toEqual(credentials);
    expect(await connectCloudflare({ env: credentials })).toEqual(credentials);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("fails closed on conflicting accounts, malformed IDs and empty credentials", async () => {
    await expect(connectCloudflare({ env: credentials, account: second })).rejects.toThrow("different account");
    await expect(connectCloudflare({ env, account: "" })).rejects.toThrow("account ID");
    await expect(connectCloudflare({ env: { CLOUDFLARE_API_TOKEN: "" } })).rejects.toThrow("CLOUDFLARE_API_TOKEN");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("allows explicit account selection and sanitizes account names", async () => {
    responses(login);
    ask.mockResolvedValueOnce(" 2 ");
    expect(await connectCloudflare({ env, ask, log })).toEqual({ ...env, CLOUDFLARE_ACCOUNT_ID: second });
    expect(spawn.mock.calls[0][2].env.CLOUDFLARE_API_TOKEN).toBe(token);
    expect(spawn.mock.calls[0][1]).not.toContain(token);
    expect(log.mock.calls[0][0]).toContain("Account A");
    expect(log.mock.calls.flat().join("")).not.toMatch(/[\x1b\n\u2066]|unit-test-secret/);
  });

  it("never guesses the account or starts browser login in CI", async () => {
    responses(login, null, null);
    await expect(connectCloudflare({ env, log })).rejects.toThrow("CLOUDFLARE_ACCOUNT_ID");
    await expect(connectCloudflare({ env: {}, log })).rejects.toThrow("interactive");
    expect(log).not.toHaveBeenCalled();
    expect(spawn.mock.calls.every(([, args]) => !args.includes("create"))).toBe(true);
  });

  it.each(["", "0", "1.0", "3", "2e0"])("rejects invalid or cancelled selection %j", async answer => {
    responses(login);
    ask.mockResolvedValueOnce(answer);
    await expect(connectCloudflare({ env, ask, log })).rejects.toThrow(/cancelled|number from the list/);
  });

  it("uses the current default sign-in without overwriting it", async () => {
    responses(null, oauth, login);
    expect(await connectCloudflare({ env: {}, account: first, ask, log })).toEqual(credentials);
    expect(spawn.mock.calls.map(([, , opts]) => opts.env.CLOUDFLARE_AUTH_PROFILE))
      .toEqual(["flaretask", "default", "default"]);
    expect(ask).not.toHaveBeenCalled();
  });

  it("rejects a sign-in that cannot access the saved account", async () => {
    responses(oauth, { ...login, accounts: [login.accounts[1]] });
    await expect(connectCloudflare({ env: {}, account: first, ask, log })).rejects.toThrow("cannot access");
    expect(ask).not.toHaveBeenCalled();
  });

  it("offers scoped browser access on first use without loading project config or secrets", async () => {
    responses(null, null);
    spawn.mockImplementationOnce((exe, args, opts) => {
      expect(exe).toBe(process.execPath);
      expect(args.slice(1, -2)).toEqual(["auth", "create", "flaretask", "--scopes", ...scopes]);
      expect(args.slice(-2)).toEqual(["--config", join(opts.cwd, "wrangler.json")]);
      expect(readFileSync(args.at(-1), "utf8")).toBe("{}");
      return { status: 0, stdout: "Sensitive OAuth diagnostic" };
    });
    responses(oauth, { ...login, accounts: [login.accounts[0]] });
    expect(await connectCloudflare({ env: {
      NODE_OPTIONS: "--import=untrusted", WRANGLER_AUTH_URL: "https://other.invalid", TASK_PLATFORM_API_KEY: token,
    }, ask, log })).toEqual(credentials);
    for (const [, args, opts] of spawn.mock.calls) {
      expect(existsSync(opts.cwd)).toBe(false);
      expect(opts.stdio).toEqual(["ignore", "pipe", "ignore"]);
      expect(opts.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV).toBe("false");
      expect(JSON.stringify([args, opts.env])).not.toMatch(/untrusted|other.invalid|unit-test-secret/);
    }
    expect(ask).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/diagnostic|unit-test-secret/);
  });

  it("asks before requesting missing permissions and respects refusal", async () => {
    responses(oauth, { ...login, tokenPermissions: scopes.slice(0, -1) });
    ask.mockResolvedValueOnce("n");
    await expect(connectCloudflare({ env: {}, ask, log })).rejects.toThrow("cancelled");
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("uses the new profile after granting previously missing permissions", async () => {
    responses(null, oauth, { ...login, tokenPermissions: ["account:read"] }, true,
      { ...oauth, token: "new-session" }, login);
    ask.mockResolvedValueOnce("yes");
    expect(await connectCloudflare({ env: {}, account: first, ask, log }))
      .toEqual({ ...credentials, CLOUDFLARE_API_TOKEN: "new-session" });
    expect(spawn.mock.calls.at(-1)?.[2].env.CLOUDFLARE_AUTH_PROFILE).toBe("flaretask");
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/new-session|unit-test-secret/);
  });

  it("does not log an account or use an invalid response as a credential", async () => {
    spawn.mockReturnValueOnce({ status: 0, stdout: token });
    responses({ type: "api_key", key: token });
    await expect(connectCloudflare({ env: {}, log })).rejects.toThrow("interactive");
    expect(log).not.toHaveBeenCalled();
  });

  it("handles browser refusal without echoing Wrangler's output", async () => {
    responses(null, null, null);
    await expect(connectCloudflare({ env: {}, ask, log })).rejects.toThrow(/sign-in did not finish/);
    expect(JSON.stringify(log.mock.calls)).not.toContain(token);
  });

  it("does not fall back to a different profile when a profile was selected", async () => {
    responses(null);
    await expect(connectCloudflare({ env: { CLOUDFLARE_AUTH_PROFILE: "work" }, ask, log }))
      .rejects.toThrow("CLOUDFLARE_AUTH_PROFILE");
    expect(spawn.mock.calls[0][2].env.CLOUDFLARE_AUTH_PROFILE).toBe("work");
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});
