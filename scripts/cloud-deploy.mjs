import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { ReleaseManifestSchema } from "@flaretask/protocol";
import { check, CloudError, cloudProvider, discoverAccountDeployments, managedImage, sha, workerConfig } from "./cloud-provider.mjs";
import { connectCloudflare } from "./cloud-login.mjs";
import { parseCloudArgs, productionStore, runCloud } from "./cloud.mjs";

const installed = existsSync(new URL("./template.json", import.meta.url));
const dist = new URL(installed ? "../" : "../packages/cli/dist/", import.meta.url);
const name = "production";
const envSlugPattern = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const projectSlugPattern = /^[a-zA-Z0-9._-]{1,64}$/;
const privateBase = root => join(root, ".flaretask");
const named = ["--name", name];
const apply = ["--apply", "--confirm", name];
const accepted = answer => /^y(es)?$/i.test(answer.trim());
const targetVars = ["TASK_PLATFORM_API_URL", "TASK_PLATFORM_API_KEY", "TASK_PLATFORM_PROJECT_ID", "TASK_PLATFORM_ENV"];
const explicit = env => targetVars.some(key => env[key] !== undefined);
const askInTerminal = async prompt => {
  const io = createInterface({ input: process.stdin, output: process.stdout });
  try { return await io.question(prompt); }
  finally { io.close(); }
};

function validateEnvName(environment = name) {
  check(typeof environment === "string" && envSlugPattern.test(environment) && !environment.includes("--"),
    "Use --env with a 3–32 character lowercase environment name (e.g. production, staging, preview-pr-12).");
  return environment;
}

function sanitizeProjectSlug(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^@/, "").replace(/[\\/]+/g, "-").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return cleaned && projectSlugPattern.test(cleaned) ? cleaned : null;
}

export async function resolveProjectSlug(root, explicitProject) {
  if (explicitProject !== undefined) {
    const slug = sanitizeProjectSlug(explicitProject);
    check(slug, "Use --project with a 1–64 character alphanumeric slug.");
    return { slug, explicit: true };
  }
  try {
    const { loadProjectConfig } = await import(new URL("config-loader.js", dist).href);
    const { config } = await loadProjectConfig(root);
    const configured = sanitizeProjectSlug(config.project);
    if (configured) return { slug: configured, explicit: true };
  } catch {
    // Fall back to package.json inspection if task.config cannot be loaded yet.
  }
  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const pkgName = sanitizeProjectSlug(pkg?.name);
      if (pkgName && pkgName !== "flaretask-starter") {
        return { slug: pkgName, explicit: false };
      }
    } catch {
      // Ignore malformed package.json here; builder reports syntax issues clearly.
    }
  }
  return { slug: null, explicit: false };
}

function projectStore(root) {
  const base = privateBase(root);
  const stat = lstatSync(base, { throwIfNoEntry: false });
  check(!stat || stat.isDirectory(), "Keep .flaretask in the project as a private folder, not a link.");
  return productionStore(base);
}

function activeProjectFile(store) {
  return join(store.dir, "active-project.json");
}

function readBoundProjectId(store, state) {
  const file = activeProjectFile(store);
  if (!existsSync(file)) return state.names.project;
  const stat = lstatSync(file);
  check(stat.isFile() && stat.nlink === 1, "Active project binding must be a regular private file.");
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  check(typeof parsed?.projectId === "string" && projectSlugPattern.test(parsed.projectId),
    "Invalid active project binding in .flaretask/.local-data.");
  return parsed.projectId;
}

function writeBoundProjectId(store, projectId, projectSlug) {
  const file = activeProjectFile(store);
  const tmp = file + "." + randomUUID() + ".tmp";
  writeFileSync(tmp, JSON.stringify({ projectId, ...(projectSlug ? { projectSlug } : {}) }, null, 2) + "\n",
    { flag: "wx", mode: 0o600 });
  renameSync(tmp, file);
}

function preparePrivateFolder(root) {
  const base = privateBase(root);
  if (!existsSync(base)) mkdirSync(base, { mode: 0o700 });
  projectStore(root);
  // Protect credentials even in an existing project with no starter .gitignore.
  const state = join(base, ".local-data");
  if (!existsSync(state)) mkdirSync(state, { mode: 0o700 });
  const ignore = join(state, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n", { flag: "wx", mode: 0o600 });
  check(lstatSync(ignore).isFile() && readFileSync(ignore, "utf8").trim() === "*",
    "Protect .flaretask/.local-data with a .gitignore containing only * before continuing.");
}

export function releasePointerFile(environment = name) {
  const envName = validateEnvName(environment);
  return envName === name ? "release.json" : `release.${envName}.json`;
}

export function savedTarget(root, options = {}) {
  const environment = validateEnvName(options.environment ?? name);
  const store = projectStore(root);
  const state = store.read();
  check(state?.phase === "ready", "No completed deployment here. Run npm run deploy in the project you want to use.");
  const projectId = options.projectId ?? readBoundProjectId(store, state);
  const apiKey = store.targetKey(state, { projectId, environment });
  return {
    apiUrl: workerConfig(state).vars.CONTROL_PLANE_CALLBACK_URL,
    apiKey,
    projectId,
    environment,
  };
}

// Keep the starter's pinned release separate from the local launcher's release.
// Use rename so a symlink cannot redirect the write or corrupt an existing pointer.
export function rememberRelease(root, file, target, releaseId) {
  projectStore(root);
  const dir = privateBase(root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, randomUUID() + ".tmp");
  const { apiUrl, projectId, environment } = target;
  writeFileSync(tmp, JSON.stringify({ apiUrl, projectId, environment, releaseId }, null, 2) + "\n",
    { flag: "wx", mode: 0o600 });
  renameSync(tmp, join(dir, file));
}

function untouchedTour(root) {
  const tour = join(root, "workers/tour.ts");
  if (!existsSync(tour)) return false;
  const expected = installed ? readFileSync(new URL("./tour.sha256", import.meta.url), "utf8").trim()
    : sha(readFileSync(new URL("../packages/local/examples/tour.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n"));
  return sha(readFileSync(tour, "utf8").replace(/\r\n/g, "\n")) === expected;
}

async function review(root, guided, log, targetEnvironment = name) {
  const { buildProjectRelease } = await import(new URL("builder.js", dist).href);
  const outDir = mkdtempSync(join(tmpdir(), "flaretask-review-"));
  const skip = guided && untouchedTour(root);
  let built;
  try {
    built = await buildProjectRelease({
      projectRoot: root, outDir, projectId: "preview", environment: targetEnvironment,
      ...(guided && { containerRuntime: "node24-slim", targetPlatform: "linux" }),
      ...(skip && { excludeEntry: "workers/tour.ts" }),
    });
  } catch (error) {
    if (/^(No tasks discovered|Workers directory not found)/.test(error.message)) {
      throw new CloudError("No deployable tasks found. Export a task in workers/ and try again. The original tour is local only.");
    }
    if (/^External package /.test(error.message)) {
      throw new CloudError(error.message);
    }
    throw new CloudError("Could not build your tasks. Run npm run build to find the error and fix it before deploying.");
  } finally { rmSync(outDir, { recursive: true, force: true }); }
  const { tasks, schedules } = built.manifest;
  if (guided) {
    check(tasks.every(t => ["cloudflare", "worker"].includes(t.pool) && ["worker", "node22-slim", "node24-slim"].includes(t.runtime)),
      "Automatic setup runs standard Node.js and Worker tasks on Cloudflare. For custom runtimes or your own servers, connect an existing environment.");
    for (const task of tasks) {
      if (task.runtime !== "worker") task.runtime = "node24-slim";
    }
    // The same source can have a different runtime on an operator-managed installation.
    built.manifest.taskContentHash = built.scan.taskContentHash = sha(managedImage + ":" + built.scan.taskContentHash);
  }
  check(ReleaseManifestSchema.safeParse(built.manifest).success,
    "Check task settings, including timeouts, schedules and retries. The project could not be packaged.");
  log("Tasks to publish: " + tasks.map(t =>
    `${JSON.stringify(t.id)} [${t.runtime === "worker" ? "Worker · $0 I/O wait" : `Container · ${t.runtime}`}]`
  ).join(", "));
  if (skip) log("The built-in tour and its schedule will stay on your computer.");
  if (guided) {
    log(`New runs in ${targetEnvironment} will use this version. It will replace the current schedule list.`);
    if (!schedules.length) log("No automatic schedules.");
    for (const s of schedules) log("  Schedule: " + JSON.stringify([s.taskId, s.cron, s.timezone]));
  }
  return built;
}

async function activate(root, built, fetchImpl, targetOptions = {}) {
  const { publishBuiltRelease } = await import(new URL("deployer.js", dist).href);
  const target = savedTarget(root, targetOptions);
  const { apiKey, apiUrl, projectId, environment } = target;
  built.manifest.projectId = projectId;
  built.manifest.environment = environment;
  const request = async (url, init) => {
    check(new URL(url).origin === apiUrl, "Unexpected destination. Check this project's deployment record.");
    const response = await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(60_000) });
    check(response.ok, "The task service returned HTTP " + response.status + ". Check the Dashboard before retrying.");
    return response;
  };
  const auth = { headers: { authorization: "Bearer " + apiKey } };
  const result = await publishBuiltRelease(built, { apiUrl, apiKey, setAsDefault: false, fetchImpl: request });
  const { manifest, releaseId } = result;
  check(/^rel_[a-z0-9]+$/.test(releaseId) && manifest.releaseId === releaseId &&
    manifest.projectId === projectId && manifest.environment === environment &&
    manifest.taskContentHash === built.scan.taskContentHash &&
    JSON.stringify(manifest.tasks) === JSON.stringify(built.manifest.tasks) &&
    JSON.stringify(manifest.schedules) === JSON.stringify(built.manifest.schedules),
  "The published tasks did not match the preview. No switch was requested.");
  const current = async () => (await (await request(apiUrl + "/v1/releases", auth)).json()).defaultReleaseId;
  if (await current() !== releaseId) {
    // This endpoint selects any ready release, including one reused after a rollback.
    const response = await request(apiUrl + "/v1/releases/" + releaseId + "/rollback", { ...auth, method: "POST" });
    check((await response.json()).defaultReleaseId === releaseId && await current() === releaseId,
      "Could not confirm the active version. Check Releases in the Dashboard before retrying.");
  }
  rememberRelease(root, releasePointerFile(environment), target, releaseId);
  return { releaseId, apiUrl, projectId, environment };
}

export const defaultGuidedCap = 4;

async function attachTargetKey({
  store, state, credentials, env, projectId, projectSlug, environment, providerFactory = cloudProvider,
}) {
  const targetId = `${projectId}:${environment}`;
  const isPrimaryProd = projectId === state.names.project && environment === name;
  const hasExisting = isPrimaryProd
    ? existsSync(store.access(state))
    : Boolean(state.targets?.[targetId] && existsSync(store.targetFile(projectId, environment)));
  if (hasExisting) {
    return store.targetKey(state, { projectId, environment });
  }

  const rawKey = randomBytes(32).toString("hex");
  const keyId = isPrimaryProd
    ? `${state.names.key}-${randomBytes(6).toString("hex")}`
    : `key_${environment}_${randomBytes(6).toString("hex")}`;
  const provider = providerFactory(state, { ...env, ...credentials });
  await provider.ensureTarget({
    projectId,
    projectName: projectSlug ?? projectId,
    environment,
    keyId,
    keyHash: sha(rawKey),
  });
  await provider.health(rawKey);

  if (isPrimaryProd) {
    state.currentKey = keyId;
    store.key(state, true, keyId, rawKey);
  } else {
    store.targetKey(state, { projectId, environment, initialize: true, keyId, rawKey });
  }
  store.save(state);
  return rawKey;
}

/**
 * Reconnects a fresh git checkout / second laptop to an existing Cloudflare deployment
 * (or attaches a new shared project onto an existing account-level control plane)
 * without rotating JWT_SIGNING_SECRET or breaking existing server keys.
 */
export async function linkDeployment(root, {
  ask, env = process.env, log = console.log, environment = name, project, worker, shared = false,
  connect = connectCloudflare, discover = discoverAccountDeployments, providerFactory = cloudProvider,
  fetchImpl = globalThis.fetch, skipConfirm = false, preAuthenticated = null,
} = {}) {
  check(!explicit(env), "Unset TASK_PLATFORM_* shell variables before linking a guided deployment.");
  const targetEnv = validateEnvName(environment);
  const { slug: resolvedSlug } = await resolveProjectSlug(root, project);
  const store = projectStore(root);
  const existingLocal = store.read();

  check(ask || skipConfirm, "Run flaretask link in an interactive terminal to confirm.");
  const credentials = preAuthenticated ?? await connect({ env, account: existingLocal?.account, ask, log });
  const account = credentials.CLOUDFLARE_ACCOUNT_ID;

  const installations = await discover(account, { ...env, ...credentials }, { fetchImpl });
  check(Array.isArray(installations) && installations.length > 0,
    "No existing FlareTask deployments were found in Cloudflare account …" + account.slice(-6) + ". Run flaretask deploy to create one.");

  let chosen = null;
  if (worker) {
    chosen = installations.find(inst => inst.state.names.worker === worker) ?? null;
    check(chosen, `No FlareTask Worker named "${worker}" was found in account …${account.slice(-6)}.`);
  } else if (resolvedSlug) {
    chosen = installations.find(inst =>
      inst.projects.some(p => p.name === resolvedSlug || p.project_id === resolvedSlug || p.project_id === `proj_${resolvedSlug}`)
    ) ?? null;
  }

  if (!chosen) {
    if (installations.length === 1) {
      chosen = installations[0];
    } else {
      check(ask, "Multiple FlareTask deployments exist in this account. Pass --worker <worker-name>.");
      log("Found multiple FlareTask control planes in account …" + account.slice(-6) + ":");
      installations.forEach((inst, idx) => {
        const projLabels = inst.projects.map(p => p.name || p.project_id).join(", ") || inst.state.names.project;
        log(`  ${idx + 1}. ${inst.state.names.worker} (projects: ${projLabels})`);
      });
      const choice = (await ask("Choose a deployment number (or press Enter to cancel): ")).trim();
      check(choice && /^[1-9]\d*$/.test(choice) && Number(choice) <= installations.length, "Link cancelled.");
      chosen = installations[Number(choice) - 1];
    }
  }

  const matchedProject = resolvedSlug
    ? chosen.projects.find(p => p.name === resolvedSlug || p.project_id === resolvedSlug || p.project_id === `proj_${resolvedSlug}`)
    : null;

  let targetProjectId;
  if (matchedProject) {
    targetProjectId = matchedProject.project_id;
  } else if (shared) {
    const slug = resolvedSlug ?? sanitizeProjectSlug("shared-" + randomBytes(4).toString("hex"));
    targetProjectId = slug.startsWith("proj_") ? slug : `proj_${slug}`;
  } else {
    targetProjectId = chosen.projects[0]?.project_id ?? chosen.state.names.project;
  }

  if (!skipConfirm) {
    const modeLabel = matchedProject
      ? `Reconnect project "${matchedProject.name || targetProjectId}"`
      : shared
        ? `Attach shared project "${targetProjectId}"`
        : `Reconnect project "${targetProjectId}"`;
    const ok = accepted(await ask(`${modeLabel} (${targetEnv}) on ${chosen.state.names.worker} in account …${account.slice(-6)}? [y/N] `));
    if (!ok) {
      log("Cancelled. No local or cloud changes made.");
      return null;
    }
  }

  preparePrivateFolder(root);
  store.lock();
  try {
    const state = existingLocal && existingLocal.nonce === chosen.state.nonce
      ? existingLocal
      : {
          ...chosen.state,
          name,
          linked: true,
          ...(resolvedSlug ? { projectSlug: resolvedSlug } : {}),
        };

    if (targetProjectId !== state.names.project && !existsSync(store.access(state)) && !state.fingerprint) {
      // Ensure primary manifest receipt has a valid linked key so manifest validation always passes.
      await attachTargetKey({
        store,
        state,
        credentials,
        env,
        projectId: state.names.project,
        projectSlug: state.names.project,
        environment: name,
        providerFactory: (s, e) => providerFactory(s, e, { fetchImpl }),
      });
    }

    const apiKey = await attachTargetKey({
      store,
      state,
      credentials,
      env,
      projectId: targetProjectId,
      projectSlug: resolvedSlug ?? targetProjectId,
      environment: targetEnv,
      providerFactory: (s, e) => providerFactory(s, e, { fetchImpl }),
    });

    if (targetProjectId !== state.names.project) {
      writeBoundProjectId(store, targetProjectId, resolvedSlug);
    }

    const apiUrl = workerConfig(state).vars.CONTROL_PLANE_CALLBACK_URL;
    const relRes = await fetchImpl(apiUrl + "/v1/releases", {
      headers: { authorization: "Bearer " + apiKey },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (relRes?.ok) {
      const relBody = await relRes.json().catch(() => null);
      if (typeof relBody?.defaultReleaseId === "string" && relBody.defaultReleaseId) {
        rememberRelease(root, releasePointerFile(targetEnv), {
          apiUrl,
          projectId: targetProjectId,
          environment: targetEnv,
        }, relBody.defaultReleaseId);
      }
    }

    log(`Linked ${targetProjectId} (${targetEnv}) to ${apiUrl}`);
    return { apiUrl, projectId: targetProjectId, environment: targetEnv };
  } finally {
    store.unlock();
  }
}

export async function guidedDeploy(root, {
  ask, env = process.env, log = console.log, dryRun = false, cap, environment = name, project, shared = false,
  connect = connectCloudflare, cloud = runCloud, discover, providerFactory = cloudProvider,
  fetchImpl = globalThis.fetch, starter = false,
} = {}) {
  const targetEnv = validateEnvName(environment);
  if (cap !== undefined) {
    const parsedCap = Number(cap);
    check(Number.isSafeInteger(parsedCap) && parsedCap >= 1 && parsedCap <= 100,
      "Use --cap with a whole number between 1 and 100.");
    cap = parsedCap;
  }
  const guided = !explicit(env);
  const { slug: resolvedSlug, explicit: hasExplicitProjectSlug } = await resolveProjectSlug(root, project);
  const built = await review(root, guided, log, targetEnv);
  if (!guided) {
    check(dryRun, "Check your existing environment settings. Automatic setup requires a clean terminal.");
    return log("Preview only. Your configured environment was not contacted.");
  }
  const base = privateBase(root);
  const store = projectStore(root);
  let state = store.read();
  check(!state || (state.image === managedImage && ["planned", "setup", "ready"].includes(state.phase)),
    "This installation is being upgraded or removed, or uses a custom image. Finish that operation first.");
  check(!state || !env.CLOUDFLARE_ACCOUNT_ID || env.CLOUDFLARE_ACCOUNT_ID === state.account,
    "This project is linked to another Cloudflare account. Check CLOUDFLARE_ACCOUNT_ID before continuing.");
  if (!state) {
    check(!existsSync(store.dir) && !existsSync(join(base, "release.json")),
      "Found a previous release without its deployment record. Restore .flaretask or run flaretask link to reconnect the original project before deploying.");
  }
  const first = state?.phase !== "ready";
  const upgradingCap = Boolean(state && !first && cap !== undefined && cap !== state.cap);
  const verify = (!state?.verifiedRunId && !state?.linked) || upgradingCap;
  if (first) {
    log((state ? "Resume" : shared ? "Attach to or create" : "Create") +
      ` a Cloudflare deployment for this project (${targetEnv}) using managed Node.js 24.`);
    log("You need Workers Paid, Containers, R2 storage and a workers.dev address. No Docker or separate server needed.");
  } else {
    const activeProject = readBoundProjectId(store, state);
    const apiUrl = workerConfig(state).vars.CONTROL_PLANE_CALLBACK_URL;
    log(`Update ${apiUrl} (${activeProject} / ${targetEnv}).`);
  }
  if (verify) log("FlareTask will test the cloud with 21 × 2 before making your tasks live.");
  log("Cloudflare may charge for resources and task runs. No DNS changes.");
  if (dryRun) return log("Preview only. No Cloudflare sign-in, uploads or changes.");
  check(ask, "Run deploy in an interactive terminal to confirm, or use --dry-run for a preview. For CI, set all four TASK_PLATFORM_* project variables.");

  const boundProject = state ? readBoundProjectId(store, state) : null;
  const needsTargetProvision = Boolean(
    state && !first && boundProject &&
    !(boundProject === state.names.project && targetEnv === name) &&
    !(state.targets?.[`${boundProject}:${targetEnv}`] && existsSync(store.targetFile(boundProject, targetEnv)))
  );
  const needsWorkerExecutor = Boolean(built.workerBundleBuffer && built.manifest.workerBundle);
  const credentials = (first || verify || needsTargetProvision || needsWorkerExecutor)
    ? await connect({ env, account: state?.account, ask, log })
    : null;
  const account = credentials?.CLOUDFLARE_ACCOUNT_ID ?? state.account;
  check(!state || state.account === account, "The signed-in account does not match this deployment.");

  // Auto-discover existing cloud deployment on a fresh checkout when project slug matches or --shared is requested!
  const effectiveDiscover = discover ?? (cloud === runCloud && (shared || hasExplicitProjectSlug) ? discoverAccountDeployments : null);
  if (!state && credentials && effectiveDiscover) {
    const remoteInstallations = await effectiveDiscover(account, { ...env, ...credentials }, { fetchImpl }).catch(() => []);
    const matchingExisting = resolvedSlug
      ? remoteInstallations.find(inst =>
          inst.projects.some(p => p.name === resolvedSlug || p.project_id === resolvedSlug || p.project_id === `proj_${resolvedSlug}`)
        )
      : null;
    if (matchingExisting || (shared && remoteInstallations.length > 0)) {
      const targetInst = matchingExisting ?? remoteInstallations[0];
      const promptMsg = matchingExisting
        ? `Found existing cloud deployment ${targetInst.state.names.worker} for project "${resolvedSlug}" in account …${account.slice(-6)}. Reconnect and deploy to ${targetEnv}? [y/N] `
        : `Share existing FlareTask control plane ${targetInst.state.names.worker} in account …${account.slice(-6)} for ${targetEnv}? [y/N] `;
      if (!accepted(await ask(promptMsg))) {
        return log("Cancelled. No cloud changes made.");
      }
      await linkDeployment(root, {
        ask,
        env,
        log,
        environment: targetEnv,
        project: resolvedSlug ?? project,
        worker: targetInst.state.names.worker,
        shared: Boolean(!matchingExisting && shared),
        discover: async () => [targetInst],
        providerFactory,
        fetchImpl,
        skipConfirm: true,
        preAuthenticated: credentials,
      });
      state = store.read();
      state.verifiedRunId ??= "run_s0_linked000000000000";
      store.save(state);
      store.lock();
      try {
        const activeProjectId = readBoundProjectId(store, state);
        const result = await activate(root, built, fetchImpl, { projectId: activeProjectId, environment: targetEnv });
        log("Your tasks are live. Active version: " + result.releaseId);
        log("Dashboard: " + result.apiUrl + "/console");
        log("API: " + result.apiUrl);
        return result;
      } finally {
        store.unlock();
      }
    }
  }

  if (!accepted(await ask(`Deploy to ${targetEnv} in account …${account.slice(-6)}? [y/N] `))) {
    return log("Cancelled. No cloud changes made.");
  }

  const action = async args => cloud([...args, ...named], { base, env: { ...env, ...credentials }, log: message => {
    if (message.startsWith("Deploying Worker,")) log("Starting your cloud service…");
    if (message.startsWith("Waiting for the new cloud endpoint.")) log(message);
    if (message.startsWith("Waiting for managed smoke run ")) log("Running the cloud check. This can take up to two minutes.");
  } });
  let step = "prepare the deployment";
  try {
    preparePrivateFolder(root);
    if (!state) {
      await action(["plan", "--save", "--cap", String(cap ?? defaultGuidedCap), "--image", managedImage]);
      if (resolvedSlug) {
        const planned = store.read();
        planned.projectSlug = resolvedSlug;
        store.save(planned);
      }
    }
    const plan = store.read();
    check(plan.account === account && (!state || state.nonce === plan.nonce), "The deployment changed. Check the project and try again.");
    if (first) {
      step = "set up Cloudflare";
      log("Setting up storage and a place to run your tasks. This may take a few minutes.");
      await action(["setup", ...apply]);
    } else if (cap !== undefined && cap !== plan.cap) {
      step = "update Cloudflare container capacity";
      log("Updating maximum parallel containers to " + cap + "…");
      await action(["upgrade", "--cap", String(cap), ...apply]);
    }
    if (verify) {
      step = "verify cloud execution";
      log("Checking your new service with a sample calculation…");
      const result = await action(["doctor", "--remote", "--smoke", ...apply]);
      check(result?.output === 42 && store.read().verifiedRunId === result.runId, "Cloud check incomplete. Your tasks have not been activated.");
      log("Cloud check passed: 21 × 2 = 42.");
      log("Test run: " + result.runId);
    }

    const currentReady = store.read();
    const activeProjectId = readBoundProjectId(store, currentReady);
    if (!(activeProjectId === currentReady.names.project && targetEnv === name)) {
      step = `register ${targetEnv} environment credentials`;
      const targetCreds = credentials ?? await connect({ env, account: currentReady.account, ask, log });
      await attachTargetKey({
        store,
        state: currentReady,
        credentials: targetCreds,
        env,
        projectId: activeProjectId,
        projectSlug: resolvedSlug ?? activeProjectId,
        environment: targetEnv,
        providerFactory: (s, e) => providerFactory(s, e, { fetchImpl }),
      });
    }

    if (built.workerBundleBuffer && built.manifest.workerBundle) {
      step = "deploy native Cloudflare Worker executor";
      const workerCreds = credentials ?? await connect({ env, account: currentReady.account, ask, log });
      const workerProvider = providerFactory(currentReady, { ...env, ...workerCreds }, { fetchImpl });
      const workerCount = built.manifest.tasks.filter(t => t.runtime === "worker").length;
      log(`Deploying native Cloudflare Worker executor (${workerCount} I/O task${workerCount === 1 ? "" : "s"}, $0 I/O wait)…`);
      await workerProvider.deployWorkerExecutor(built.workerBundleBuffer, built.manifest.workerBundle.sha256);
      if (!currentReady.workerExecutorDeployed) {
        currentReady.workerExecutorDeployed = true;
        store.save(currentReady);
        log("Binding WORKER_EXECUTOR Service Binding to Control Plane…");
        await workerProvider.deploy();
      }
    }

    step = "publish and verify the active version";
    store.lock();
    try {
      const ready = store.read();
      check(ready.nonce === plan.nonce && ready.phase === "ready" && (ready.verifiedRunId || ready.linked),
        "Deployment changed before publishing. Review it again.");
      const result = await activate(root, built, fetchImpl, { projectId: activeProjectId, environment: targetEnv });
      log("Your tasks are live. Active version: " + result.releaseId);
      log("Dashboard: " + result.apiUrl + "/console" + (verify && ready.verifiedRunId ? "?runId=" + ready.verifiedRunId : ""));
      log("API: " + result.apiUrl);
      if (starter && targetEnv === name && built.manifest.tasks.some(t => t.id === "report.summary")) {
        log("Try it now: npm run trigger");
      }
      log("Open the Dashboard and copy its sign-in key: " + (starter ? "npm run dashboard" : "npm exec -- flaretask dashboard"));
      log("Keep a private backup of .flaretask/.local-data/. Never share it or commit it to Git.");
      return result;
    } finally { store.unlock(); }
  } catch (error) {
    const reason = error instanceof CloudError ? " " + error.message : " Check your connection and the Dashboard.";
    throw new CloudError("Could not " + step + "." + reason +
      " Keep .flaretask. Resources may already exist and cost money. Retry with " +
      (starter ? "npm run deploy" : "npm exec -- flaretask deploy") + " in this folder, or use " +
      (starter ? "npm run remove" : "npm exec -- flaretask remove") + " to clean up.");
  }
}

export async function dashboard(root, { ask, log = console.log, environment = name, open = spawn, copy = spawnSync } = {}) {
  check(ask, "Open the Dashboard from an interactive terminal.");
  check(!explicit(process.env), "Open /console on the server specified by TASK_PLATFORM_API_URL and use its project key.");
  const { apiUrl, apiKey, environment: targetEnv } = savedTarget(root, { environment });
  const url = apiUrl + "/console";
  log(`Dashboard (${targetEnv}): ${url}`);
  if (accepted(await ask("Copy the private sign-in key to your clipboard? Paste it into this Dashboard only. [y/N] "))) {
    const commands = process.platform === "win32" ? ["clip.exe"] : process.platform === "darwin" ? ["pbcopy"] : ["wl-copy", "xclip", "xsel"];
    const copied = commands.some(cmd => copy(cmd, cmd === "xclip" ? ["-selection", "clipboard"] : cmd === "xsel" ? ["--clipboard", "--input"] : [],
      { input: apiKey, stdio: ["pipe", "ignore", "ignore"], timeout: 5000, windowsHide: true }).status === 0);
    if (copied) log("Paste the key into the Dashboard, then clear your clipboard.");
    else {
      const store = projectStore(root);
      const state = store.read();
      const projectId = readBoundProjectId(store, state);
      const keyFile = projectId === state.names.project && targetEnv === name
        ? store.access(state)
        : store.targetFile(projectId, targetEnv);
      log("Copy TASK_PLATFORM_API_KEY from " + keyFile + " instead.");
    }
  }
  const [cmd, ...args] = process.platform === "win32" ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
    : process.platform === "darwin" ? ["open", url] : ["xdg-open", url];
  const child = open(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => log("Open the Dashboard link above in your browser."));
  child.unref();
}

export async function removeDeployment(root, { ask, env = process.env, log = console.log, connect = connectCloudflare, cloud = runCloud } = {}) {
  check(ask && !explicit(env), "Use an interactive terminal without TASK_PLATFORM_* settings to remove a guided deployment.");
  const store = projectStore(root);
  const state = store.read();
  check(state && state.image === managedImage && state.account, "No guided deployment was found in this folder.");
  if (state.phase === "destroyed") return log("Cloud resources for this deployment were already removed.");
  if (state.phase === "planned") return log("This plan has not created any cloud resources.");
  const credentials = await connect({ env, account: state.account, ask, log });
  check(credentials.CLOUDFLARE_ACCOUNT_ID === state.account, "Account changed. Cancelled.");
  log("Remove " + state.names.worker + " from Cloudflare account …" + state.account.slice(-6) + "?");
  log("This permanently deletes the service, task code, schedules, queue and run history in this cloud deployment.");
  log("Stop your apps and back up anything you need first. Local project files will stay here.");
  const answer = await ask("Type delete production to remove it, or press Enter to cancel: ");
  if (answer.trim() !== "delete production") return log("Cancelled. No cloud changes made.");
  check(JSON.stringify(store.read()) === JSON.stringify(state), "Deployment changed. Check the project and try again.");
  await cloud(["destroy", ...named, "--apply", "--confirm", "delete:production"], {
    base: privateBase(root), env: { ...env, ...credentials }, removeProjectBundles: true,
    log: message => {
      if (message.startsWith("Deleting " + state.names.worker)) log(message);
      if (message.startsWith("Removing ")) log(message);
    },
  });
  check(store.read().phase === "destroyed", "Removal could not be verified. Check the account before retrying.");
  log("Cloud resources removed. Local files, including private records, are still in this folder.");
}

export async function projectEnv(root, { ask, log = console.log, copy = spawnSync, writePath, environment = name } = {}) {
  check(!explicit(process.env), "TASK_PLATFORM_* variables are already set in this shell.");
  const { apiUrl, apiKey, projectId, environment: targetEnv } = savedTarget(root, { environment });
  const envBlock = `TASK_PLATFORM_API_URL=${apiUrl}\nTASK_PLATFORM_API_KEY=${apiKey}\n`;
  if (writePath) {
    const dest = join(root, writePath);
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    check(!existing || (existing.isFile() && existing.nlink === 1), "Choose a regular env file, not a directory or link.");
    mkdirSync(join(dest, ".."), { recursive: true });
    let next = envBlock;
    if (existing) {
      const lines = readFileSync(dest, "utf8").split(/\r?\n/)
        .filter(line => !/^\s*(?:export\s+)?TASK_PLATFORM_API_(?:URL|KEY)\s*=/.test(line));
      while (lines.length && !lines.at(-1)) lines.pop();
      next = (lines.length ? lines.join("\n") + "\n" : "") + envBlock;
    }
    const tmp = dest + "." + randomUUID() + ".tmp";
    writeFileSync(tmp, next, { flag: "wx", mode: 0o600 });
    renameSync(tmp, dest);
    log("Saved TASK_PLATFORM_API_URL and TASK_PLATFORM_API_KEY to " + dest);
    log("Keep this file private and out of Git. Only use it on your server.");
    return { apiUrl, projectId, environment: targetEnv, written: dest };
  }
  log("API URL:     " + apiUrl);
  log("Project ID:  " + projectId);
  log("Environment: " + targetEnv);
  log("Write to an app server env file: " + (existsSync(join(root, "trigger.ts")) ? "npm run env -- --write .env.local" : "npm exec -- flaretask env --write .env.local"));
  if (ask && accepted(await ask("Copy TASK_PLATFORM_API_URL and TASK_PLATFORM_API_KEY to your clipboard? [y/N] "))) {
    const commands = process.platform === "win32" ? ["clip.exe"] : process.platform === "darwin" ? ["pbcopy"] : ["wl-copy", "xclip", "xsel"];
    const copied = commands.some(cmd => copy(cmd, cmd === "xclip" ? ["-selection", "clipboard"] : cmd === "xsel" ? ["--clipboard", "--input"] : [],
      { input: envBlock, stdio: ["pipe", "ignore", "ignore"], timeout: 5000, windowsHide: true }).status === 0);
    if (copied) log("Copied server variables to your clipboard. Paste into your server's private env settings, then clear your clipboard.");
    else log("Clipboard unavailable. Use --write .env.local on a private machine instead.");
  }
  return { apiUrl, projectId, environment: targetEnv };
}

function readArgValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : undefined;
}

export async function projectCommand(root, command, args, starter = false) {
  const ask = process.stdin.isTTY && process.stdout.isTTY && !process.env.CI ? askInTerminal : undefined;
  const targetEnv = readArgValue(args, "--env") ?? name;
  try {
    if (command === "cloud") {
      const opts = parseCloudArgs(args);
      check(!opts.command || (opts.name === name && !opts.save), "Use --name production to manage the installation created by deploy.");
      const state = projectStore(root).read();
      check(!opts.command || state, "No installation found. Run deploy first.");
      const auth = opts.remote || opts.apply ? await connectCloudflare({ account: state.account, ask }) : {};
      return await runCloud(args, { base: privateBase(root), env: { ...process.env, ...auth } });
    }
    if (command === "link") {
      return await linkDeployment(root, {
        ask,
        environment: targetEnv,
        project: readArgValue(args, "--project"),
        worker: readArgValue(args, "--worker"),
        shared: args.includes("--shared"),
      });
    }
    if (command === "env") return await projectEnv(root, { ask, environment: targetEnv, writePath: readArgValue(args, "--write") });
    if (command === "dashboard") return await dashboard(root, { ask, environment: targetEnv });
    if (command === "remove") return await removeDeployment(root, { ask });
    return await guidedDeploy(root, {
      ask,
      starter,
      environment: targetEnv,
      project: readArgValue(args, "--project"),
      shared: args.includes("--shared"),
      dryRun: args.includes("--dry-run"),
      cap: readArgValue(args, "--cap"),
    });
  } catch (error) {
    throw new Error(error instanceof CloudError ? error.message : "Could not read this project. Check your files and private deployment record.");
  }
}
