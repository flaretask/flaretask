#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildSupervisor, check, CloudError, cloudProvider, managedImage, root, sha, workerConfig } from "./cloud-provider.mjs";

const usage = `npm run cloud -- <command> --name <slug>
  plan [--cap 1] [--image <cloudflare/debian-trixie or Cloudflare registry digest>] [--save]
  doctor [--remote [--smoke --apply --confirm <slug>]]
  setup | rotate-key [--apply --confirm <slug>]
  upgrade [--cap <n>] [--apply --confirm <slug>]
  revoke-key         [--apply --confirm revoke:<previous-key-id>]
  destroy            [--apply --confirm delete:<slug>]

Plan --save creates a new local deployment record, using CLOUDFLARE_ACCOUNT_ID.
Remote checks and changes require CLOUDFLARE_API_TOKEN and the same account ID.
Setup builds and pushes an image unless --image was specified in the plan.
Destroy permanently removes the recorded Worker, Containers, Queue, database,
Supervisor and deployment image tags. Empty other bucket contents separately.
See docs/cloud-deployment.md for prerequisites, backups and recovery.`;

const kinds = ["db", "bucket", "queue", "worker", "app"];
const accountId = /^[a-f0-9]{32}$/;
const label = /^[a-z][a-z0-9-]{1,20}[a-z0-9]$/;
const tagPattern = /^wrangler-[a-z0-9]+$/;
const token = () => randomBytes(32).toString("hex");

export function parseCloudArgs(argv) {
  let parsed;
  try {
    const flag = { type: "boolean" }, text = { type: "string" };
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, tokens: true,
      options: { name: text, cap: text, image: text, save: flag, remote: flag, smoke: flag, apply: flag, confirm: text, help: flag } });
  } catch {
    throw new CloudError("Invalid arguments. See cloud --help. Do not pass credentials on the command line.");
  }
  const { values: opts, positionals, tokens } = parsed;
  if (opts.help || !argv.length) return {};
  const [command] = positionals;
  const mutate = ["apply", "confirm"];
  const options = { plan: ["save", "cap", "image"], doctor: ["remote", "smoke", ...mutate],
    setup: mutate, upgrade: ["cap", ...mutate], destroy: mutate, "rotate-key": mutate, "revoke-key": mutate };
  check(positionals.length === 1 && Object.hasOwn(options, command), "Expected plan, doctor, setup, upgrade, rotate-key, revoke-key or destroy.");
  const flags = tokens.filter(t => t.kind === "option").map(t => t.name);
  check(new Set(flags).size === flags.length && flags.every(f => f === "name" || options[command].includes(f)),
    "Duplicate or incompatible options. See cloud --help.");
  check(opts.name && label.test(opts.name) && !opts.name.includes("--"), "Use --name with a 3–22 character lowercase slug starting with a letter.");
  if (command === "doctor" && (opts.smoke || opts.apply || opts.confirm)) {
    check(opts.smoke && opts.remote && opts.apply, "Smoke runs require --remote --smoke --apply --confirm <slug>.");
  }
  if (command === "revoke-key" && (opts.apply || opts.confirm !== undefined)) {
    check(opts.apply && /^revoke:[a-z0-9-]+$/.test(opts.confirm ?? ""), "Use --apply --confirm revoke:<previous-key-id>.");
  } else if (opts.apply || opts.confirm !== undefined) {
    const expected = command === "destroy" ? "delete:" + opts.name : opts.name;
    check(opts.apply && opts.confirm === expected, "Changes require --apply --confirm " + expected);
  }
  return { command, ...opts };
}

function namesFor(name, nonce) {
  const base = `ft-${name}-${nonce}`;
  return {
    worker: base, db: base + "-db", queue: base + "-events", bucket: base + "-files",
    app: base + "-vm", repo: base + "-managedinstancedo-node22_slim",
    tenant: base + "-tenant", project: base + "-project", key: base + "-key",
  };
}

function validate(state, name) {
  check(state?.schema === 1 && state.name === name && /^[a-f0-9]{12}$/.test(state.nonce) &&
    JSON.stringify(state.names) === JSON.stringify(namesFor(name, state.nonce)), "Invalid deployment record or resource names.");
  check(state.account === null || accountId.test(state.account), "Invalid account ID in deployment record.");
  check(Number.isSafeInteger(state.cap) && state.cap > 0, "Use a positive integer for --cap.");
  if (state.image !== null && state.image !== managedImage) {
    const match = /^registry\.cloudflare\.com\/([a-f0-9]{32})\/[a-z0-9][a-z0-9_./-]*@sha256:[a-f0-9]{64}$/.exec(state.image);
    check(match && !state.image.includes("..") && (!state.account || match[1] === state.account),
      "Use a digest-pinned registry.cloudflare.com image from the selected account.");
  }
  check(["planned", "setup", "ready", "upgrade", "destroying", "destroyed"].includes(state.phase) &&
    Array.isArray(state.tags) && state.tags.every(t => tagPattern.test(t)) && (!state.image || !state.tags.length),
    "Invalid lifecycle phase or image receipt.");
  for (const [kind, id] of Object.entries(state.ids)) {
    check(kinds.includes(kind) && typeof id === "string" &&
      (kind === "bucket" ? Number.isFinite(Date.parse(id)) : /^[a-zA-Z0-9_-]{1,128}$/.test(id)),
      "Invalid resource identity.");
  }
  if (state.subdomain) check(/^[a-z0-9][a-z0-9-]{0,62}$/.test(state.subdomain), "Invalid workers.dev subdomain.");
  if (state.verifiedRunId !== undefined) check(/^run_s\d+_[a-z0-9]{12,32}$/.test(state.verifiedRunId), "Invalid verification run.");
  const keyId = new RegExp("^" + state.names.key + "(-[a-f0-9]{12})?$");
  for (const key of [state.currentKey, state.pendingKey, ...Object.keys(state.previousKeys)]) {
    if (key !== undefined) check(keyId.test(key), "Invalid key receipt.");
  }
  check(state.linked === undefined || typeof state.linked === "boolean", "Invalid linked state flag.");
  check(state.workerExecutorDeployed === undefined || typeof state.workerExecutorDeployed === "boolean", "Invalid worker executor state flag.");
  check(state.projectSlug === undefined || (typeof state.projectSlug === "string" && /^[a-zA-Z0-9._-]{1,80}$/.test(state.projectSlug)),
    "Invalid project slug in deployment record.");
  if (state.targets !== undefined) {
    check(state.targets && typeof state.targets === "object" && !Array.isArray(state.targets), "Invalid targets map.");
    for (const [targetKey, meta] of Object.entries(state.targets)) {
      check(/^[a-zA-Z0-9._-]+:[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(targetKey) &&
        meta && typeof meta === "object" &&
        typeof meta.projectId === "string" && /^[a-zA-Z0-9._-]{1,80}$/.test(meta.projectId) &&
        typeof meta.environment === "string" && /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(meta.environment) &&
        typeof meta.keyId === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(meta.keyId) &&
        typeof meta.fingerprint === "string" && /^[a-f0-9]{64}$/.test(meta.fingerprint),
      "Invalid target receipt.");
    }
  }
  if (["ready", "upgrade"].includes(state.phase)) {
    check(kinds.every(kind => state.ids[kind]) && state.subdomain && state.fingerprint && state.supervisor,
      "Incomplete deployment receipts. Restore the original manifest.");
  }
}

function requirePrivateFile(path) {
  const file = lstatSync(path);
  check(file.isFile() && file.nlink === 1 && (process.platform === "win32" || !(file.mode & 0o077)),
    "Deployment state must be a private regular file, without links.");
  return readFileSync(path, "utf8");
}
function privateWrite(path, content) {
  writeFileSync(path, content, { flag: "wx", mode: 0o600, flush: true });
}

function openStore(base, name, save) {
  const parent = join(base, ".local-data");
  const dir = join(parent, "cloud", name);
  for (const path of [parent, join(parent, "cloud"), dir]) {
    if (existsSync(path)) {
      check(lstatSync(path).isDirectory(), "A state directory is a file or symbolic link.");
      check(!save || path !== dir, "Deployment directory already exists. Use its original plan or pick another name.");
    } else if (save) mkdirSync(path, { mode: 0o700 });
  }
  const manifest = join(dir, "manifest.json");
  const lock = join(dir, "operation.lock");
  const signing = join(dir, "worker-secrets.json");
  const targetsDir = join(dir, "targets");
  const access = (state, id = state.currentKey ?? state.names.key) =>
    join(dir, id === state.names.key ? "project.env" : id + ".env");
  const targetFile = (projectId, environment) =>
    join(targetsDir, `${projectId}__${environment}.env`);
  function ensureStoreDir() {
    for (const p of [parent, join(parent, "cloud"), dir]) {
      if (existsSync(p)) check(lstatSync(p).isDirectory(), "A state directory is a file or symbolic link.");
      else mkdirSync(p, { mode: 0o700 });
    }
  }
  return {
    dir, signing, access, targetFile,
    read() {
      if (!existsSync(manifest)) return null;
      const state = JSON.parse(requirePrivateFile(manifest));
      validate(state, name);
      return state;
    },
    save(state) {
      validate(state, name);
      ensureStoreDir();
      const data = JSON.stringify(state, null, 2) + "\n";
      if (!existsSync(manifest)) privateWrite(manifest, data);
      else {
        const tmp = manifest + "." + randomBytes(6).toString("hex");
        privateWrite(tmp, data);
        renameSync(tmp, manifest);
      }
    },
    lock() {
      ensureStoreDir();
      check(!existsSync(lock), "An operation is in progress. Inspect the deployment before clearing a stale operation.lock.");
      privateWrite(lock, String(process.pid));
    },
    unlock: () => unlinkSync(lock),
    key(state, initialize, id = state.currentKey ?? state.names.key, linkedKeyValue) {
      if (initialize) ensureStoreDir();
      const file = access(state, id);
      const url = workerConfig(state).vars.CONTROL_PLANE_CALLBACK_URL;
      const prefix = `TASK_PLATFORM_API_URL=${url}\nTASK_PLATFORM_PROJECT_ID=${state.names.project}\nTASK_PLATFORM_ENV=production\nTASK_PLATFORM_API_KEY=`;
      if (state.linked) {
        if (initialize && !existsSync(file)) {
          const val = linkedKeyValue ?? token();
          privateWrite(file, prefix + val + "\n");
        }
        check(existsSync(file), "Restore the local linked credentials or run flaretask link again.");
        const contents = requirePrivateFile(file);
        const key = contents.slice(prefix.length).trim();
        check(contents.startsWith(prefix) && /^[a-f0-9]{64}$/.test(key),
          "Unexpected credential file. Run flaretask link to refresh local credentials.");
        const fingerprint = sha(`linked:${key}:${state.account}:${state.nonce}`);
        check(initialize || state.fingerprint === fingerprint,
          "Credential fingerprint mismatch. Run flaretask link to refresh local credentials.");
        state.fingerprint = fingerprint;
        state.currentKey = id;
        return key;
      }
      if (initialize && !existsSync(signing)) privateWrite(signing, JSON.stringify({ JWT_SIGNING_SECRET: token() }));
      if (initialize && !existsSync(file)) privateWrite(file, prefix + token() + "\n");
      check(existsSync(file) && existsSync(signing), "Restore the original local credentials before continuing.");
      const contents = requirePrivateFile(file);
      const key = contents.slice(prefix.length).trim();
      const secrets = JSON.parse(requirePrivateFile(signing));
      check(contents.startsWith(prefix) && /^[a-f0-9]{64}$/.test(key) && Object.keys(secrets).length === 1 &&
        /^[a-f0-9]{64}$/.test(secrets.JWT_SIGNING_SECRET), "Unexpected credential file. Restore the original private files.");
      const fingerprint = sha(key + secrets.JWT_SIGNING_SECRET);
      if (id === state.pendingKey) {
        check(!state.pendingFingerprint || state.pendingFingerprint === fingerprint, "Pending key fingerprint mismatch.");
        state.pendingFingerprint = fingerprint;
      } else {
        check(initialize || state.fingerprint === fingerprint, "Credential fingerprint mismatch. Restore the original files.");
        state.fingerprint = fingerprint;
        state.currentKey = id;
      }
      return key;
    },
    targetKey(state, { projectId, environment, initialize = false, keyId, rawKey }) {
      if (projectId === state.names.project && environment === "production") {
        return this.key(state, initialize, state.currentKey ?? state.names.key, rawKey);
      }
      const targetId = `${projectId}:${environment}`;
      const url = workerConfig(state).vars.CONTROL_PLANE_CALLBACK_URL;
      const prefix = `TASK_PLATFORM_API_URL=${url}\nTASK_PLATFORM_PROJECT_ID=${projectId}\nTASK_PLATFORM_ENV=${environment}\nTASK_PLATFORM_API_KEY=`;
      const file = targetFile(projectId, environment);
      if (initialize && !existsSync(file)) {
        if (!existsSync(targetsDir)) mkdirSync(targetsDir, { recursive: true, mode: 0o700 });
        privateWrite(file, prefix + (rawKey ?? token()) + "\n");
      }
      check(existsSync(file), `No local credentials for ${projectId} (${environment}). Run deploy or link for this environment.`);
      const contents = requirePrivateFile(file);
      const key = contents.slice(prefix.length).trim();
      check(contents.startsWith(prefix) && /^[a-f0-9]{64}$/.test(key), "Unexpected target credential file.");
      const fingerprint = sha(`target:${projectId}:${environment}:${key}:${state.account}:${state.nonce}`);
      const existing = state.targets?.[targetId];
      if (!initialize) {
        check(existing && existing.fingerprint === fingerprint, "Target credential fingerprint mismatch.");
      } else {
        state.targets ??= {};
        state.targets[targetId] = {
          projectId,
          environment,
          keyId: keyId ?? `key_${environment}_${randomBytes(6).toString("hex")}`,
          fingerprint,
        };
      }
      return key;
    },
  };
}

// Project commands must check the same identity, private files and lock as the
// lifecycle CLI. Never infer a deployment from a URL in release.json.
export function productionStore(base) {
  return openStore(base, "production", false);
}

function identity(state, kind, row) {
  check(row && (kind === "queue" ? row.queue_name : row.name) === state.names[kind], `Unexpected ${kind} name.`);
  const id = { db: row.uuid, bucket: row.creation_date, queue: row.queue_id, worker: row.id, app: row.id }[kind];
  check(typeof id === "string" && id.length > 0, `Missing ${kind} identity. Check the account before retrying.`);
  return id;
}

async function inventory(state, provider, destroying) {
  const present = new Set();
  for (const kind of kinds) {
    const row = await provider.lookup(kind);
    if (!row) {
      check(destroying || !state.ids[kind], `Recorded ${kind} is missing. Refusing to recreate it.`);
      continue;
    }
    check(identity(state, kind, row) === state.ids[kind],
      `${kind} exists without a matching ownership receipt. Refusing to adopt, overwrite or delete it.`);
    present.add(kind);
  }
  const tags = await provider.tags();
  check(tags.every(tag => state.tags.includes(tag)), "Untracked image tags. Inspect the isolated repository before retrying.");
  if (!destroying) check(state.tags.every(tag => tags.includes(tag)), "A recorded image tag is missing.");
  if (present.has("bucket")) {
    const hash = await provider.supervisorHash();
    check(hash ? [state.supervisor, state.uploading].includes(hash) : destroying || !state.supervisor,
      "Supervisor object was replaced or removed. Verify the bucket before continuing.");
  }
  return { present, tags };
}

async function deploy(state, store, provider, bundle, log) {
  const creating = state.phase === "setup";
  const key = store.key(state, creating && !state.fingerprint);
  store.save(state);
  for (const kind of ["db", "bucket", "queue"]) {
    if (state.ids[kind]) continue;
    log("Creating " + state.names[kind]);
    state.ids[kind] = identity(state, kind, await provider.create(kind));
    store.save(state);
  }
  log("Applying remote D1 migrations");
  await provider.migrate();
  if (creating) await provider.seed(sha(key));
  const digest = sha(bundle);
  const current = await provider.supervisorHash();
  check(current ? [state.supervisor, state.uploading].includes(current) : !state.supervisor,
    "Unexpected Supervisor contents. Refusing to overwrite them.");
  if (current !== digest) {
    state.uploading = digest;
    store.save(state);
    log("Uploading and checking the Supervisor bundle");
    await provider.upload(bundle);
    check(await provider.supervisorHash() === digest, "Supervisor read-back failed. Check the isolated R2 bucket.");
  }
  state.supervisor = digest;
  delete state.uploading;
  store.save(state);
  // Provisioning and schema changes can take minutes. Recheck names before Wrangler can update an existing Worker.
  await inventory(state, provider, false);
  log("Deploying Worker, Queue consumer and managed Container");
  try {
    await provider.deploy(creating ? store.signing : undefined);
  } finally {
    // Wrangler can push a tag or publish the Worker before reporting a later failure.
    for (const kind of ["worker", "app"]) {
      const row = await provider.lookup(kind);
      if (!row) continue;
      const id = identity(state, kind, row);
      check(!state.ids[kind] || state.ids[kind] === id, `${kind} identity changed during deployment.`);
      state.ids[kind] = id;
      store.save(state);
    }
    const local = await provider.tags();
    state.tags = [...new Set([...state.tags, ...local])];
    store.save(state);
  }
  check(state.ids.worker && state.ids.app, "Missing Worker or Container after deploy. Inspect the account before retrying.");
  check(state.image || state.tags.length, "Missing image receipt. Check the deployment repository before retrying.");
  await inventory(state, provider, false);
  await provider.health(key);
  state.phase = "ready";
  store.save(state);
  log("Worker and authenticated read checks passed. Project credentials are in " + store.access(state));
  log("Use doctor --remote --smoke with explicit confirmation to verify managed execution.");
}

async function manageKey(opts, state, store, provider, log) {
  const key = store.key(state, false);
  await provider.health(key);
  if (opts.command === "revoke-key") {
    const id = opts.confirm.slice("revoke:".length);
    check(id !== state.currentKey && Object.hasOwn(state.previousKeys, id),
      "Only a previous key from this deployment can be revoked. Rotate first.");
    await provider.revokeKey(id, state.previousKeys[id]);
    delete state.previousKeys[id];
    store.save(state);
    log("Previous key revoked. Securely dispose of the obsolete local copy for " + id);
    return;
  }
  state.pendingKey ??= state.names.key + "-" + randomBytes(6).toString("hex");
  const next = store.key(state, !state.pendingFingerprint, state.pendingKey);
  store.save(state);
  await provider.registerKey(state.pendingKey, sha(next));
  await provider.health(next);
  const old = state.currentKey;
  state.previousKeys[old] = sha(key);
  state.currentKey = state.pendingKey;
  state.fingerprint = state.pendingFingerprint;
  delete state.pendingKey;
  delete state.pendingFingerprint;
  store.save(state);
  log("Verified a replacement key in " + store.access(state));
  log("Move consumers to the new key, then use revoke-key --name " + state.name + " --apply --confirm revoke:" + old);
}

async function verifiedProjectFiles(state, provider) {
  const bucket = await provider.lookup("bucket");
  check(bucket && identity(state, "bucket", bucket) === state.ids.bucket, "Bucket ownership changed during cleanup.");
  const { bundles, hasSupervisor } = await provider.inspectProjectFiles();
  const hash = await provider.supervisorHash();
  check(hasSupervisor === Boolean(hash) && (!hash || [state.supervisor, state.uploading].includes(hash)),
    "Supervisor changed during cleanup. Check this project's R2 bucket before retrying.");
  return { bundles, hash };
}

async function destroy(state, store, provider, { present, tags }, log, removeProjectBundles) {
  // Guided removal may delete the project's release archives. Verify the entire bucket
  // before detaching a consumer or stopping a working deployment.
  const reviewed = removeProjectBundles && present.has("bucket") ? await verifiedProjectFiles(state, provider) : null;
  state.phase = "destroying";
  store.save(state);
  if (present.has("queue")) {
    log("Checking Queue bindings and detaching the recorded Worker's consumer, if present.");
    await provider.detachQueueConsumer(present.has("worker"));
  }
  if (state.workerExecutorDeployed && typeof provider.removeWorkerExecutor === "function") {
    log("Deleting " + (state.names.executorWorker ?? `${state.names.worker}-exec`));
    await provider.removeWorkerExecutor();
  }
  for (const kind of ["worker", "app", "queue", "bucket", "db"]) {
    if (!present.has(kind)) continue;
    const row = await provider.lookup(kind);
    // Some account configurations may already have removed the linked application with its Worker.
    if (kind === "app" && !row) continue;
    check(row && identity(state, kind, row) === state.ids[kind], "Ownership changed during cleanup.");
    if (kind === "bucket") {
      let hash;
      if (reviewed) {
        check(!await provider.lookup("worker"), "Worker removal still pending. Wait for Cloudflare and retry removal.");
        const current = await verifiedProjectFiles(state, provider);
        check(current.hash === reviewed.hash && current.bundles.size === reviewed.bundles.size &&
          [...current.bundles].every(([key, metadata]) => reviewed.bundles.get(key) === metadata),
        "Deployment files changed during cleanup. Inspect the R2 bucket before retrying.");
        if (current.bundles.size) log("Removing " + current.bundles.size + " verified release archives.");
        for (const key of current.bundles.keys()) await provider.removeBundle(key);
        const remaining = await verifiedProjectFiles(state, provider);
        check(!remaining.bundles.size && remaining.hash === reviewed.hash,
          "Deployment files remain or changed during cleanup. Inspect the R2 bucket before retrying.");
        hash = remaining.hash;
      } else hash = await provider.supervisorHash();
      if (hash) {
        check([state.supervisor, state.uploading].includes(hash), "Refusing to remove an untracked Supervisor object.");
        await provider.removeSupervisor();
      }
      log("Deleting the bucket only if empty. If blocked, back up and remove remaining objects, then rerun destroy.");
    }
    log("Deleting " + state.names[kind]);
    await provider.remove(kind);
    state.removed = [...new Set([...(state.removed ?? []), kind])];
    store.save(state);
  }
  for (const tag of tags) {
    log("Deleting recorded image tag " + state.names.repo + ":" + tag);
    await provider.removeTag(tag);
  }
  const remaining = await inventory(state, provider, true);
  check(!remaining.present.size && !remaining.tags.length, "Deletion still pending. Verify with doctor --remote and retry destroy.");
  state.phase = "destroyed";
  store.save(state);
  log("Cloud resources removed. Local audit record and private credentials retained in " + store.dir);
}

export async function runCloud(argv, options = {}) {
  const opts = parseCloudArgs(argv);
  const { command, name } = opts;
  const { base = root, env = process.env, log = console.log, providerFactory = cloudProvider, build = buildSupervisor } = options;
  if (!command) return log(usage);
  const fresh = () => {
    const nonce = randomBytes(6).toString("hex");
    return { schema: 1, name, nonce, account: opts.save ? env.CLOUDFLARE_ACCOUNT_ID : null,
      phase: "planned", names: namesFor(name, nonce), ids: {}, tags: [], previousKeys: {},
      cap: Number(opts.cap ?? 1), image: opts.image ?? null };
  };
  const proposed = fresh();
  if (opts.save) check(accountId.test(proposed.account ?? ""), "Set CLOUDFLARE_ACCOUNT_ID to the target account's 32 lowercase hex characters.");
  validate(proposed, name);
  const store = openStore(base, name, opts.save);
  let state = store.read();
  if (opts.save) {
    state = proposed;
    store.save(state);
    log("Saved a private deployment record in " + store.dir);
  }
  const saved = !!state;
  const updatingCap = command === "upgrade" && opts.cap !== undefined;
  check(!saved || opts.save || !opts.image, "Saved plans cannot be overridden with --image.");
  check(!saved || opts.save || !opts.cap || updatingCap, "Use upgrade --cap <n> --apply --confirm <slug> to change capacity on a saved plan.");
  if (updatingCap) {
    const nextCap = Number(opts.cap);
    check(Number.isSafeInteger(nextCap) && nextCap > 0, "Use a positive integer for --cap.");
  }
  state ??= proposed;
  validate(state, name);
  const displayCap = updatingCap ? Number(opts.cap) : state.cap;
  log(`${name} / ${saved ? state.phase : "unsaved example"} / account ${state.account ? "…" + state.account.slice(-6) : "unbound"}`);
  log(`Worker ${state.names.worker}, D1 ${state.names.db}, R2 ${state.names.bucket}, Queue ${state.names.queue}`);
  log(`Container ${state.names.app}, cap ${displayCap}, ${state.image === managedImage ? "Cloudflare-managed Node.js 24" : state.image ? "operator-owned pinned image" : "Docker build and push to " + state.names.repo}`);
  if (state.currentKey) log("Current key ID " + state.currentKey + ", credential file " + store.access(state));
  for (const id of Object.keys(state.previousKeys)) log("Previous key awaiting revocation " + id);
  if (command === "plan") return;
  if (command === "doctor") {
    const bundle = await build(state);
    log(`Local Worker configuration and Supervisor bundle OK (${bundle.byteLength} bytes). ${state.image === managedImage ? "No Docker needed." : state.image ? "Check your pinned image." : "A local Docker engine is required for deployment."}`);
    if (!opts.remote) return log("Offline checks only. Use --remote to verify permissions and owned resources.");
  } else if (!opts.apply) {
    const action = { setup: "Create dedicated resources, apply migrations, seed credentials and deploy",
      upgrade: "Apply D1 migrations, update Supervisor and deploy the Worker and Container",
      "rotate-key": "Issue a new project key and leave the previous one active during cutover",
      "revoke-key": "Revoke an identified previous project key after cutover",
      destroy: "Permanently delete the recorded Worker, Container, Queue, Supervisor, empty bucket, database and owned tags" };
    log("Dry run. " + action[command] + ". No changes made.");
    return;
  }
  check(saved && state.account, "Save an isolated plan first with plan --name " + name + " --save.");
  check(env.CLOUDFLARE_ACCOUNT_ID === state.account && env.CLOUDFLARE_API_TOKEN,
    "Set CLOUDFLARE_API_TOKEN and the CLOUDFLARE_ACCOUNT_ID matching this plan.");
  if (command === "setup") check(["planned", "setup"].includes(state.phase), "Use upgrade for a deployed installation.");
  if (command === "upgrade") check(["ready", "upgrade"].includes(state.phase), "Upgrade requires a completed setup.");
  if (command.endsWith("-key") || opts.smoke) check(state.phase === "ready", "Complete setup or upgrade first.");
  if (command === "destroy") check(!["planned", "destroyed"].includes(state.phase), "Nothing to destroy.");
  if (opts.apply) store.lock();
  try {
    // Re-read under the deployment lock to prevent racing a different local operation.
    check(JSON.stringify(store.read()) === JSON.stringify(state), "Deployment changed. Review the updated plan.");
    const provider = providerFactory(state, env);
    const destroying = command === "destroy" || ["destroying", "destroyed"].includes(state.phase);
    if (!destroying) {
      const subdomain = await provider.preflight();
      check(!state.subdomain || state.subdomain === subdomain, "Account workers.dev subdomain changed.");
      state.subdomain = subdomain;
    }
    const current = await inventory(state, provider, destroying);
    if (command === "doctor") {
      log(`Verified ownership of ${current.present.size} resources and ${current.tags.length} image tags.`);
      if (state.phase === "ready") {
        const key = store.key(state, false);
        await provider.health(key);
        if (opts.smoke) {
          const result = await provider.smoke(key, store.dir, log);
          if (result?.output === 42 && result.runId) {
            state.verifiedRunId = result.runId;
            store.save(state);
          }
          return result;
        }
        else log("Worker and authenticated read checks passed. Container execution still requires a smoke task.");
      } else log("Deployment phase is " + state.phase + ". No Worker readiness claim.");
      return;
    }
    if (command === "destroy") return await destroy(state, store, provider, current, log, options.removeProjectBundles === true);
    if (command.endsWith("-key")) return await manageKey(opts, state, store, provider, log);
    const bundle = await build(updatingCap ? { ...state, cap: Number(opts.cap) } : state);
    if (updatingCap) state.cap = Number(opts.cap);
    state.phase = command;
    delete state.verifiedRunId;
    store.save(state);
    await deploy(state, store, provider, bundle, log);
  } finally {
    if (opts.apply) store.unlock();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCloud(process.argv.slice(2)).catch(error => {
    console.error(error instanceof CloudError ? error.message : "Operation stopped. Review private state, local prerequisites and remote ownership before retrying.");
    process.exitCode = 1;
  });
}
