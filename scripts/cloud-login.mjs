import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { check, cli, CloudError } from "./cloud-provider.mjs";

// Wrangler 4.177 has no separate R2 scope. Avoid requesting unrelated permissions
// (e.g. billing, DNS and email) from its default OAuth scope list.
const scopes = ["account:read", "user:read", "workers:write", "workers_scripts:write",
  "d1:write", "queues:write", "containers:write"];
const validId = id => typeof id === "string" && /^[a-f0-9]{32}$/.test(id);
const validToken = value => typeof value === "string" && /^[!-~]+$/.test(value);
const needToken = "Run this command in an interactive terminal to sign in, or set CLOUDFLARE_API_TOKEN in CI.";

// Keep both Wrangler's config discovery and its logs outside the task project.
// Only the OAuth client may open a browser. Never forward its stdout/stderr.
function invoke(args, env, profile, token) {
  const dir = mkdtempSync(join(tmpdir(), "flaretask-login-"));
  try {
    const config = join(dir, "wrangler.json");
    writeFileSync(config, "{}");
    const inherit = ["PATH", "Path", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot",
      "SYSTEMROOT", "ComSpec", "TEMP", "TMP", "TMPDIR", "LANG", "DISPLAY", "WAYLAND_DISPLAY",
      "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "DBUS_SESSION_BUS_ADDRESS", "CLOUDFLARE_AUTH_USE_KEYRING"];
    const result = spawnSync(process.execPath, [cli, ...args, "--config", config], {
      cwd: dir, shell: false, windowsHide: true, encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"], timeout: args[1] === "create" ? 180_000 : 45_000,
      env: {
        ...Object.fromEntries(inherit.filter(k => env[k]).map(k => [k, env[k]])),
        CLOUDFLARE_AUTH_PROFILE: profile, ...(token && { CLOUDFLARE_API_TOKEN: token }),
        WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true",
        WRANGLER_LOG_PATH: join(dir, "wrangler.log"), CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
      },
    });
    if (result.status !== 0) return null;
    if (!args.includes("--json")) return true;
    try { return JSON.parse(result.stdout); } catch { return null; }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function selectAccount(accounts, pinned, ask, log) {
  check(Array.isArray(accounts) && accounts.length && accounts.every(row => validId(row?.id)),
    "No accessible Cloudflare account found. Check your account access and try again.");
  const label = row => {
    const name = typeof row.name === "string"
      ? stripVTControlCharacters(row.name).replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 80) : "";
    return (name || "Account") + " (…" + row.id.slice(-6) + ")";
  };
  let selected = pinned ? accounts.find(row => row.id === pinned) : accounts.length === 1 ? accounts[0] : null;
  if (pinned) check(selected, "This sign-in cannot access the selected Cloudflare account. Check the account or use its API token.");
  if (!selected) {
    check(ask, "Multiple Cloudflare accounts found. Set CLOUDFLARE_ACCOUNT_ID to choose one in CI.");
    accounts.forEach((row, i) => log("  " + (i + 1) + ". " + label(row)));
    const answer = (await ask("Which Cloudflare account should run your tasks? Enter a number or press Enter to cancel: ")).trim();
    check(answer, "Deployment cancelled. No resources created.");
    check(/^[1-9]\d*$/.test(answer) && Number(answer) <= accounts.length,
      "Choose a number from the list. No account was selected.");
    selected = accounts[Number(answer) - 1];
  }
  if (ask) log("Cloudflare account: " + label(selected));
  return selected.id;
}

export async function connectCloudflare({ env = process.env, account, ask, log = console.log, run = invoke } = {}) {
  const requested = env.CLOUDFLARE_ACCOUNT_ID;
  const pinned = account ?? requested;
  check((account == null || validId(account)) && (requested === undefined || validId(requested)),
    "Check CLOUDFLARE_ACCOUNT_ID. Use the 32-character account ID from your Cloudflare dashboard.");
  check(!account || !requested || requested === account,
    "CLOUDFLARE_ACCOUNT_ID points to a different account from this deployment. Check the account before retrying.");
  const credentials = (id, token) => ({ CLOUDFLARE_ACCOUNT_ID: id, CLOUDFLARE_API_TOKEN: token });
  const explicit = env.CLOUDFLARE_API_TOKEN;
  if (explicit !== undefined) {
    check(validToken(explicit), "Check CLOUDFLARE_API_TOKEN or unset it to sign in with a browser.");
    // Account-scoped tokens can have deployment rights without permission to list accounts.
    if (pinned) return credentials(pinned, explicit);
    const user = run(["whoami", "--json"], env, "default", explicit);
    check(user?.loggedIn, "Check CLOUDFLARE_API_TOKEN and network access, or supply CLOUDFLARE_ACCOUNT_ID for a scoped token.");
    return credentials(await selectAccount(user.accounts, null, ask, log), explicit);
  }

  function session(profile) {
    // Let Wrangler handle token refresh and keychain access. No credential file parsing.
    const auth = run(["auth", "token", "--json"], env, profile);
    if (auth?.type !== "oauth" || !validToken(auth.token)) return null;
    const user = run(["whoami", "--json"], env, profile);
    check(user?.loggedIn && user.authType === "OAuth Token",
      "Could not check your Cloudflare sign-in. Check your connection and Wrangler login, then try again.");
    const missing = !Array.isArray(user.tokenPermissions) || !scopes.every(scope => user.tokenPermissions.includes(scope));
    return { token: auth.token, accounts: user.accounts, missing };
  }

  const profile = env.CLOUDFLARE_AUTH_PROFILE;
  check(!profile || /^[\w-]+$/.test(profile), "Check the Wrangler profile name in CLOUDFLARE_AUTH_PROFILE.");
  let current = profile ? session(profile) : session("flaretask") ?? session("default");
  if (!current || current.missing) {
    check(ask, needToken);
    check(!profile || profile === "flaretask",
      "The selected Wrangler profile needs access to your Workers, storage, queues and containers. Update it or unset CLOUDFLARE_AUTH_PROFILE.");
    if (current?.missing) {
      const answer = await ask("Your sign-in needs more permissions. Sign in again for FlareTask in your browser? [y/N] ");
      check(/^y(es)?$/i.test(answer.trim()), "Deployment cancelled. No resources created.");
    }
    log("Sign in to Cloudflare in your browser, approve access for Wrangler, then come back here.");
    const signedIn = run(["auth", "create", "flaretask", "--scopes", ...scopes], env, "default");
    if (!signedIn) throw new CloudError("Cloudflare sign-in did not finish. Try again on a computer with a browser, or set CLOUDFLARE_API_TOKEN.");
    current = session("flaretask");
    check(current && !current.missing, "Cloudflare did not grant the required permissions. Retry and approve Wrangler access.");
  }
  return credentials(await selectAccount(current.accounts, pinned, ask, log), current.token);
}
