/** Plain browser JS embedded in the worker response. The worker has no DOM or asset pipeline. */
export const client = String.raw`
const $ = id => document.getElementById(id);
const all = selector => document.querySelectorAll(selector);
const sessionKey = "flaretask.console.key";
const localeKey = "flaretask.console.locale";
const isRunId = id => /^run_s\d+_[a-z0-9]{12,32}$/.test(id);
// Fragments never reach the server. Remove the key from history even if a
// link intended for localhost was accidentally opened on a different host.
function localCredential() {
  const hash = new URLSearchParams(location.hash.slice(1));
  if (!hash.has("flaretask-local")) return null;
  history.replaceState(null, "", location.pathname + location.search);
  if (!localDevelopment || !["127.0.0.1","localhost","[::1]"].includes(location.hostname)) return null;
  return hash.get("flaretask-local");
}
let localKey = localCredential();
function setRunLink(id) {
  const url = new URL(location.href);
  if (id) url.searchParams.set("runId",id);
  else url.searchParams.delete("runId");
  history.replaceState(null,"",url.pathname + url.search);
}
let lang = "en";
try { if (localStorage.getItem(localeKey) === "zh-CN") lang = "zh-CN"; } catch {}
const t = key => Object.hasOwn(messages, key) ? messages[key][lang === "en" ? 0 : 1] : key;
const value = id => $(id).value.trim();
const show = (id, visible) => { $(id).hidden = !visible; };
const text = (id, content) => { $(id).textContent = content; };
const on = (id, event, fn) => $(id).addEventListener(event, fn);
const click = (id, fn) => on(id, "click", fn);
function form(id, fn) {
  on(id, "submit", event => { event.preventDefault(); fn(); });
}
function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}
function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(svg.namespaceURI, "use");
  use.setAttribute("href", "#i-" + name);
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  svg.append(use);
  return svg;
}
function button(label, action, style = "", glyph = "") {
  const node = el("button", style);
  node.type = "button";
  if (glyph) node.append(icon(glyph));
  if (style.includes("square")) {
    node.setAttribute("aria-label", t(label));
    node.title = t(label);
  } else node.append(style.includes("mono") || style.includes("task-name") ? label : t(label));
  node.onclick = event => { event.stopPropagation(); action(); };
  return node;
}
function busy(node, active) {
  node.disabled = active;
  node.setAttribute("aria-busy", String(active));
}
function current(node, active) {
  if (active) node.setAttribute("aria-current", "page");
  else node.removeAttribute("aria-current");
}
let toastTimer;
function toast(message) {
  clearTimeout(toastTimer);
  (document.querySelector("dialog[open]") || document.body).append($("toast"));
  text("toast", message);
  show("toast", true);
  toastTimer = setTimeout(() => show("toast", false), 3600);
}

let key = "", session = new AbortController(), view = "runs", writing = false;
let pageData, lastUpdate, listVersion = 0, loading = false, loginError, listError;
let cursors = [""], filters = {}, detail, confirmation;
const taskNames = new Set();

// All server data is rendered as text. Mask credentials in structured values and common log formats.
function mask(input) {
  let str = String(input ?? "—");
  if (key) str = str.replaceAll(key, "••••");
  return str
    .replace(/(?:https?:\/\/[^\s"'<>]+)?\/v1\/r2\/signed\?[^\s"'<>]+/gi, "[••••]")
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, "$1 ••••")
    .replace(/\b(eyJ[\w-]+\.[\w-]+\.[\w-]+|(?:sk|tp|ft)_(?:live|test|prod)_[\w-]+)\b/g, "••••")
    .replace(/((?:password|passwd|secret|token|api[_-]?key|authorization|cookie|signature|sig)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&}]+)/gi, "$1••••")
    .replace(/(\w+:\/\/)[^/\s@]+@/g, "$1••••@");
}
function json(data) {
  return JSON.stringify(data, (name, val) => {
    if (/password|passwd|secret|token|api[-_]?key|authorization|cookie|signature|presigned|downloadurl|r2key|private[-_]?key|^sig$/i.test(name)) return "••••";
    return typeof val === "string" ? mask(val) : val;
  }, 2);
}
function clip(input, style = "") {
  const content = mask(input);
  const label = el("span", "clip " + style, content);
  label.title = content;
  return label;
}
function date(ms, timeOnly = false) {
  if (ms == null || !Number.isFinite(new Date(ms).getTime())) return "—";
  return new Date(ms).toLocaleString(lang, {
    ...(timeOnly ? {} : {year:"numeric", month:"short", day:"numeric"}),
    hour:"2-digit", minute:"2-digit", second:"2-digit", hourCycle:"h23",
  });
}
function size(bytes) {
  if (!Number.isFinite(bytes)) return "—";
  const n = bytes >= 1048576 ? 2 : bytes >= 1024 ? 1 : 0;
  return (bytes / 1024 ** n).toLocaleString(lang, { maximumFractionDigits:1 }) + [" B"," KiB"," MiB"][n];
}
class ApiError extends Error {
  constructor(code, status) { super(code); this.status = status; }
}
function explain(error) {
  if (!(error instanceof ApiError)) return t("badData");
  return t(error.message) + (error.status ? " (HTTP " + error.status + ")" : "");
}
function alertBox(id, error) {
  show(id, !!error);
  text(id, error ? explain(error) : "");
}
async function api(path, method = "GET", body) {
  const active = session;
  const timeout = AbortSignal.timeout(25000);
  let res, data;
  try {
    res = await fetch("/v1/" + path, {
      method, credentials:"omit", redirect:"error", cache:"no-store", mode:"same-origin",
      signal:AbortSignal.any([timeout,active.signal]),
      headers:{authorization:"Bearer " + key, "content-type":"application/json"},
      body:body === undefined ? undefined : JSON.stringify(body)
    });
    data = await res.json().catch(() => null);
  } catch {
    throw new ApiError(timeout.aborted ? "timeout" : "network");
  }
  if (active !== session) throw new ApiError("expired");
  if (!res.ok) {
    if (res.status === 401 && !$("dashboard").hidden) disconnect(new ApiError("expired"));
    const known = data?.error;
    const fallback = {401:"invalidKey",403:"forbidden",404:"notFound",429:"rateLimit"};
    const code = typeof known === "string" && /^[A-Z_]+$/.test(known) && Object.hasOwn(messages,known)
      ? known : fallback[res.status] || "requestError";
    throw new ApiError(code,res.status);
  }
  if (!data || typeof data !== "object") throw new ApiError("badData");
  return data;
}

function translate() {
  document.documentElement.lang = lang;
  document.title = "FlareTask · " + t("console");
  $("language").value = lang;
  for (const node of all("[data-i]")) node.textContent = t(node.dataset.i);
  for (const node of all("[data-label]")) {
    node.title = t(node.dataset.label);
    node.setAttribute("aria-label", node.title);
  }
  for (const node of all("[data-hint]")) {
    node.placeholder = t(node.dataset.hint);
    node.setAttribute("aria-label", node.placeholder);
  }
  for (const option of $("interval").options) {
    if (+option.value) option.textContent = new Intl.NumberFormat(lang, {style:"unit",unit:"second"}).format(+option.value);
  }
  alertBox("loginError",loginError);
  show("toast", false);
  if (!$("dashboard").hidden) draw();
}
on("language","change",() => {
  lang = value("language");
  try { localStorage.setItem(localeKey,lang); } catch {}
  translate();
});
function disconnect(error) {
  clearInterval(timer);
  clearSensitiveInput();
  if (!error) setRunLink(null);
  delete $("identity").dataset.project;
  $("connection").title = "";
  session.abort();
  session = new AbortController();
  listVersion++;
  key = "";
  detail = confirmation = pageData = lastUpdate = listError = null;
  writing = loading = false;
  view = "runs";
  filters = {};
  cursors = [""];
  taskNames.clear();
  try { sessionStorage.removeItem(sessionKey); } catch {}
  for (const dialog of all("dialog[open]")) dialog.close();
  for (const form of all("form")) form.reset();
  for (const id of ["interval","limit"]) $(id).selectedIndex = id === "limit" ? 1 : 0;
  for (const id of ["list","summary","detailBox","taskNames","target","stats","identity","mobileProject","updated","toast","notice","confirmError","triggerError"]) text(id,"");
  for (const id of ["dashboard","nav","logout","connection","keys","toast"]) show(id,false);
  loginError = error;
  alertBox("loginError",loginError);
  show("welcome",true);
  $("apiKey").focus();
}
click("logout",() => disconnect());
form("login", () => connect(value("apiKey")));
async function connect(token) {
  if ($("connect").disabled) return;
  loginError = null;
  alertBox("loginError");
  if (!token || /[^\x21-\x7e]/.test(token)) {
    loginError = new ApiError("keyRequired");
    alertBox("loginError",loginError);
    $("apiKey").focus();
    return;
  }
  key = token;
  busy($("connect"),true);
  $("connect").firstElementChild.dataset.i = "connecting";
  $("connect").firstElementChild.textContent = t("connecting");
  try {
    const data = await requestPage();
    for (const id of ["dashboard","nav","logout","connection","keys"]) show(id,true);
    show("welcome",false);
    $("apiKey").value = "";
    if ($("remember").checked) {
      try { sessionStorage.setItem(sessionKey,key); } catch { toast(t("noStorage")); }
    }
    pageData = data;
    lastUpdate = Date.now();
    draw();
    $("title").focus({preventScroll:true});
    const runId = new URLSearchParams(location.search).get("runId");
    if (runId && isRunId(runId)) inspect(runId);
  } catch (error) {
    disconnect(error.status === 403 ? new ApiError("noList",403) : error);
  } finally {
    busy($("connect"),false);
    $("connect").firstElementChild.dataset.i = "connect";
    $("connect").firstElementChild.textContent = t("connect");
  }
}

const groups = {
  active:["running","leased","cancelling"], pending:["queued","waiting","scheduled","waiting_release","retry_wait"],
  succeeded:["succeeded"], failed:["failed"], cancelled:["cancelled"]
};
function group(status) {
  return Object.keys(groups).find(name => groups[name].includes(status))
    || (status === "ready" ? "succeeded" : ["building","verifying","draining"].includes(status) ? "pending" : "cancelled");
}
function badge(status) {
  const tone = group(status);
  return el("span","badge " + tone,icon(tone),mask(t(status)));
}
function stats(rows) {
  const counts = {thisPage:rows.length,active:0,pending:0,succeeded:0,failed:0,cancelled:0};
  for (const row of rows) {
    const name = Object.keys(groups).find(k => groups[k].includes(row.status));
    if (name) counts[name]++;
  }
  $("stats").replaceChildren(...Object.entries(counts).map(([name,count]) =>
    el("div","stat " + name, el("span","",icon(name === "thisPage" ? "activity" : name),t(name)),el("b","",String(count)))
  ));
}
function empty(title, hint, action) {
  const node = el("div","empty",icon("dlq"),el("h3","",t(title)));
  if (hint) node.append(el("p","",t(hint)));
  if (action) node.append(action);
  return node;
}
function table(columns, rows, cells) {
  const body = el("tbody", view + "Body");
  body.id = view + "Body";
  for (const row of rows) {
    const tr = el("tr");
    if (view === "runs") {
      tr.className = "run";
      tr.onclick = () => { if (!window.getSelection()?.toString()) inspect(row.run_id); };
    }
    cells(row).forEach((content,index) => {
      const td = el("td","",content ?? "");
      td.dataset.field = t(columns[index]);
      tr.append(td);
    });
    body.append(tr);
  }
  return el("table",view,el("thead","",el("tr","",...columns.map(col => el("th","",t(col))))),body);
}
function runID(id) {
  const copy = button("copy", async () => {
    try { await navigator.clipboard.writeText(id); toast(t("copied")); }
    catch { toast(t("copyError")); }
  }, "square ghost","copy");
  return el("div","id",clip(id),copy);
}
function runTable(rows) {
  if (!rows.length) {
    if (cursors.length > 1) return empty("noMatches",null,button("previous",() => $("prev").click()));
    if (Object.values(filters).some(Boolean)) return empty("noMatches","matchHelp",button("reset",clearFilters));
    const catalog = pageData.catalog;
    if (catalog && !catalog.releases.length) {
      return empty("firstRelease","firstReleaseHelp",button("refresh",() => load(),"","refresh"));
    }
    const release = catalog?.releases.find(row => row.release_id === catalog.defaultReleaseId);
    if (catalog && !release) {
      return empty("chooseDefault","chooseDefaultHelp",button("releases",() => navigate("releases"),"primary","right"));
    }
    const tasks = release ? releaseTasks(release) : [];
    const sample = tasks.includes("report.summary");
    const start = () => {
      if (sample || tasks.length === 1) $("taskId").value = sample ? "report.summary" : tasks[0];
      if (sample) $("taskInput").value = JSON.stringify({rows:[10,20,30]},null,2);
      openTrigger();
    };
    return empty("noRuns",sample ? "sampleHelp" : "noRunsHelp",
      button(sample ? "startReport" : "trigger",start,"primary","plus"));
  }
  return table(["taskRun","status","release","pool","attempts",filters.status === "scheduled" ? "scheduledFor" : "created",""],rows,r => {
    const name = button(mask(r.task_id),() => inspect(r.run_id),"task-name clip");
    name.title = mask(r.task_id);
    name.setAttribute("aria-label",t("details") + " · " + mask(r.task_id) + " · " + mask(r.run_id));
    const pool = el("div","",clip(r.pool));
    if (r.queue_name) pool.append(clip(r.queue_name,"muted"));
    const state = el("div","",badge(r.status));
    if (r.error_code) state.append(clip(r.error_code,"time"));
    return [
      el("div","",name,runID(r.run_id)),state,clip(r.release_id,"mono"),pool,
      String(r.attempt_count ?? "—"),el("span","time",date(filters.status === "scheduled" ? r.scheduled_for_ms : r.created_at_ms)),
      icon("right")
    ];
  });
}
function releaseTasks(row) {
  try { return JSON.parse(row.manifest_json).tasks.map(task => task.id).filter(id => typeof id === "string"); }
  catch { return []; }
}
function addTasks(ids) {
  for (const id of ids) if (id && taskNames.size < 500) taskNames.add(id);
  $("taskNames").replaceChildren(...Array.from(taskNames, id => new Option(mask(id),mask(id))));
}
function resources(data) {
  if (view === "schedules") return data.schedules.length ? table(["scheduleId","task","status","cron","timezone","nextFire"],data.schedules,r =>
    [mask(r.schedule_id),mask(r.task_id),el("span",r.enabled?"badge succeeded":"badge cancelled",t(r.enabled?"scheduleEnabled":"scheduleDisabled")),el("code","mono",mask(r.cron_expr)),mask(r.timezone || "UTC"),date(r.next_fire_ms)]) : empty("noSchedules");
  if (view === "secrets") return data.secrets.length ? table(["secretName","allowedPools","modified","actions"],data.secrets,r =>
    [el("code","mono",mask(r.name)),r.allowedPools ? mask(r.allowedPools.join(", ") || "—") : t("allPools"),date(r.updatedAtMs),
      button("remove",() => removeSecret(r.name),"danger")]) : empty("noSecrets");
  if (view === "dlq") return data.entries.length ? table(["taskRun","error","failedAt","replayed","actions"],data.entries,r => {
    const open = id => button(mask(id),() => inspect(id),"link mono");
    return [el("div","",mask(r.task_id),open(r.run_id)),el("div","",el("strong","",mask(r.error_code)),el("p","",mask(r.error_message))),
      date(r.failed_at_ms),r.replayed_run_id ? open(r.replayed_run_id) : "—",button("replay",() => replay(r.run_id),"","replay")];
  }) : empty("noDlq");
  return data.releases.length ? table(["release","status","contentHash","tasks","actions"],data.releases,r => {
    const isDefault = data.defaultReleaseId === r.release_id;
    return [el("code","mono",mask(r.release_id)),badge(r.status),clip(r.task_content_hash,"mono"),mask(releaseTasks(r).join(", ") || "—"),
      isDefault ? el("span","badge succeeded",icon("succeeded"),t("default")) :
      r.status === "ready" ? button("rollback",() => rollback(r.release_id)) : "—"];
  }) : empty("noReleases","firstReleaseHelp");
}


async function requestPage() {
  const target = view;
  const params = new URLSearchParams({limit:value("limit")});
  if (cursors.at(-1)) params.set("cursor",cursors.at(-1));
  for (const [k,v] of Object.entries(filters)) if (v) params.set(k,v);
  const result = await api(target === "runs" ? "runs?" + params : target);
  if (!Array.isArray(result[target === "dlq" ? "entries" : target])) throw new ApiError("badData");
  if (target === "runs" && !result.runs.length && cursors.length === 1 && !Object.values(filters).some(Boolean)) {
    // Keys scoped only to runs can still use the manual trigger.
    const catalog = await api("releases").catch(() => null);
    if (Array.isArray(catalog?.releases)) result.catalog = catalog;
  }
  return result;
}
function draw() {
  const runs = view === "runs";
  text("title",t(runs ? "runTitle" : view));
  text("updated",lastUpdate ? t("updated") + " " + date(lastUpdate,true) : "");
  for (const tab of all("[data-view]")) current(tab,tab.dataset.view === view);
  for (const id of ["trigger","filters","indexHint"]) show(id,runs);
  show("secretForm",view === "secrets");
  $("saveSecret").disabled = !pageData || writing;
  show("stats",runs && !!pageData?.runs?.length);
  show("pager",runs && !!pageData && (!!pageData.runs.length || cursors.length > 1));
  alertBox("notice",listError);
  busy($("refresh"),loading);
  $("list").setAttribute("aria-busy",String(loading));
  if (pageData?.projectId || pageData?.runs?.length) {
    const first = pageData.runs?.[0];
    $("identity").dataset.project = mask([pageData.projectId || first?.project_id,pageData.environment || first?.environment].filter(Boolean).join(" / "));
  }
  text("identity",$("identity").dataset.project || t("connected"));
  text("mobileProject",$("identity").dataset.project || "");
  $("connection").title = t("connected") + " · " + $("identity").textContent + " · " + location.host;
  if (!pageData) {
    $("list").replaceChildren(listError ? empty("requestError",null,button("retry",() => load())) : empty("loading"));
    return;
  }
  if (runs) {
    addTasks(pageData.runs.map(r => r.task_id));
    stats(pageData.runs);
    text("page",t("page") + " " + cursors.length);
    $("prev").disabled = loading || cursors.length < 2;
    $("next").disabled = loading || !pageData.nextCursor;
  }
  if (view === "releases") addTasks(pageData.releases.flatMap(releaseTasks));
  const focused = document.activeElement.closest("#list button")?.getAttribute("aria-label");
  $("list").replaceChildren(runs ? runTable(pageData.runs) : resources(pageData));
  if (focused) Array.from(all("#list button")).find(node => node.getAttribute("aria-label") === focused)?.focus({preventScroll:true});
}
async function load(changed = false) {
  if (!key || $("dashboard").hidden) return;
  const version = ++listVersion;
  if (changed) pageData = lastUpdate = null;
  listError = null;
  loading = true;
  if (!pageData) draw();
  else {
    busy($("refresh"),true);
    $("list").setAttribute("aria-busy","true");
    $("prev").disabled = $("next").disabled = true;
  }
  try {
    const result = await requestPage();
    if (version !== listVersion) return;
    pageData = result;
    lastUpdate = Date.now();
  } catch (error) {
    if (version !== listVersion) return;
    listError = error;
  }
  if (version === listVersion) {
    loading = false;
    draw();
  }
}
function navigate(target) {
  if (target === view) return;
  $("secretForm").reset();
  view = target;
  load(true);
}
for (const tab of all("[data-view]")) tab.onclick = () => navigate(tab.dataset.view);
click("refresh",() => load());
function search() {
  const query = value("q");
  if (isRunId(query)) {
    $("q").value = filters.taskId || "";
    inspect(query);
    return;
  }
  filters = {taskId:query,tag:value("tag"),status:value("status")};
  cursors = [""];
  load(true);
}
function clearFilters() {
  $("q").value = $("tag").value = $("status").value = "";
  search();
}
form("filters",search);
on("filters","reset", e => { if (!$("dashboard").hidden && key) { e.preventDefault(); clearFilters(); } });
on("status","change",search);
on("limit","change",search);
function turnPage(next) {
  if (loading || !pageData) return;
  if (next) cursors.push(pageData.nextCursor);
  else cursors.pop();
  load(true);
  $("title").scrollIntoView({block:"center"});
  $("title").focus({preventScroll:true});
}
click("next",() => turnPage(true));
click("prev",() => turnPage(false));

function inspect(id, tab = "overview") {
  if (!id || !isRunId(id)) return;
  setRunLink(id);
  detail = {id,tab,limit:150};
  $("logQuery").value = "";
  $("detailBody").scrollTop = 0;
  if (!$("drawer").open) $("drawer").showModal();
  refreshDetail();
}
on("drawer","close",() => {
  setRunLink(null);
  detail = null;
  $("summary").replaceChildren();
  $("detailBox").replaceChildren();
  $("logQuery").value = "";
});
click("reloadDetail",() => refreshDetail());
const runPath = id => "runs/" + encodeURIComponent(id);
async function refreshDetail() {
  if (!detail) return;
  const selected = detail;
  const version = selected.version = (selected.version || 0) + 1;
  const resource = ["logs","artifacts"].includes(selected.tab) ? selected.tab : null;
  selected.loading = true;
  selected.error = selected.extraError = null;
  busy($("reloadDetail"),true);
  drawDetail();
  async function read(type) {
    try {
      const data = await api(runPath(selected.id) + (type ? "/" + type : "?diagnostics=1"));
      if (selected.version !== version || selected !== detail) return;
      if (data.runId !== selected.id) throw new ApiError("badData");
      if (type) {
        const entries = type === "logs" ? data.entries : data.artifacts;
        if (!Array.isArray(entries)) throw new ApiError("badData");
        selected[type] = entries;
      } else selected.run = data;
    } catch (error) {
      if (selected !== detail || selected.version !== version) return;
      if (type) selected.extraError = error;
      else selected.error = error;
    }
    drawDetail();
  }
  await Promise.all([read(),resource ? read(resource) : null]);
  if (selected !== detail || version !== selected.version) return;
  selected.loading = false;
  busy($("reloadDetail"),false);
}
function selectTab(tab) {
  detail.tab = tab;
  $("detailBody").scrollTop = 0;
  refreshDetail();
}
for (const tab of all("[data-tab]")) tab.onclick = () => selectTab(tab.dataset.tab);
function detailTools(run) {
  const actions = el("div","detail-tools");
  actions.append(button("inspectInput",() => inspectInput(run.runId),"link"));
  actions.append(button("history",() => {
    $("drawer").close();
    view = "runs";
    $("q").value = run.taskId;
    $("tag").value = $("status").value = "";
    search();
  },"link"));
  actions.append(button("copyLink",async () => {
    try {
      const link = new URL("/console",location.origin);
      link.searchParams.set("runId",run.runId);
      await navigator.clipboard.writeText(link.href);
      toast(t("linkCopied"));
    } catch { toast(t("copyError")); }
  },"link"));
  if (["active","pending"].includes(group(run.status)) && !+value("interval")) {
    actions.append(button("follow",() => {
      $("interval").value = "5";
      scheduleRefresh();
      refreshDetail();
    },"link"));
  }
  return actions;
}

function diagnostics(run,box,add) {
  const info = run.diagnostics;
  if (run.status === "queued") {
    const reason = info?.blockingLimit === "queue" ? "queueLimit"
      : info?.blockingLimit === "concurrency" ? "keyLimit"
      : run.pool === "cloudflare" ? "waitingManaged" : run.pool.startsWith("dev:") ? "waitingDev" : "waitingRunner";
    const limit = info?.blockingLimit === "queue" ? info.queueLimit
      : info?.blockingLimit === "concurrency" ? info.concurrencyLimit : null;
    box.append(el("section","diagnostic",el("strong","",t("queuedWhy")),
      el("p","",t(reason)),el("code","mono",mask(run.pool) + (run.queueName ? " / " + mask(run.queueName) : "") +
        (limit ? " · " + t(info.blockingLimit === "queue" ? "queue" : "concurrency") + " ≤ " + limit : ""))));
  }
  const wakeLabel = {queued:"nextCheck",retry_wait:"nextRetry",waiting_release:"releaseBy",leased:"ackBy"}[run.status];
  if (wakeLabel && info?.nextWakeupAtMs) add(wakeLabel,date(info.nextWakeupAtMs));
}

function attemptHistory(attempts) {
  const history = el("section","attempt-history",el("h3","",t("recentAttempts")));
  for (const row of attempts) {
    const info = el("div","",el("strong","",t("attempt") + " " + row.number),
      el("span","time",date(row.startedAtMs)));
    const state = el("div","",badge(row.status));
    if (Number.isFinite(row.progress)) state.append(el("small","muted",row.progress + "%"));
    history.append(el("article","",info,state));
  }
  return history;
}
function drawDetail() {
  if (!detail) return;
  const {id,run,tab,error,extraError} = detail;
  const summary = $("summary");
  const box = $("detailBox");
  for (const node of all("[data-tab]")) current(node,node.dataset.tab === tab);
  show("logFilter",tab === "logs");
  summary.replaceChildren(el("h3","",run ? mask(run.taskId) : t("details")),runID(id));
  if (run && !error) {
    const actions = el("div","actions",badge(run.status));
    if (run.status !== "cancelling" && ["active","pending"].includes(group(run.status))) {
      actions.append(button("cancel",() => cancel(id),"danger","stop"));
    }
    actions.append(button("replay",() => replay(id),"","replay"));
    summary.append(actions);
  }
  if (error) summary.append(el("div","error",explain(error)));
  box.replaceChildren();
  if (["logs","artifacts"].includes(tab)) {
    if (extraError) box.append(el("div","error",explain(extraError)));
    else if (!detail[tab]) box.append(empty("loading"));
    else if (tab === "logs") renderLogs();
    else if (!detail.artifacts.length) box.append(empty("noArtifacts"));
    else for (const file of detail.artifacts) box.append(fileRow(file,file.downloadUrl));
    return;
  }
  if (!run || error) {
    box.append(error ? button("retry",refreshDetail) : empty("loading"));
    return;
  }
  if (tab === "error") {
    box.append(run.error ? el("div","",el("div","error",mask(run.error.code) + " · " + mask(run.error.message)),el("pre","",json(run.error))) : empty("noError"));
    return;
  }
  const fields = el("dl");
  const add = (label,content) => fields.append(el("dt","",t(label)),el("dd","",content));
  box.append(detailTools(run));
  diagnostics(run,box,add);
  const wait = run.waitingFor;
  if (wait?.kind === "event" && wait.approval) {
    const decide = approved => ask(approved ? "approveTitle" : "rejectTitle", "reviewHelp",
      wait.name + " · " + id, approved ? "approve" : "reject", async () => {
        const result = await api(runPath(id) + "/events", "POST", {
          name:wait.name, data:approved, waitKey:wait.key, idempotencyKey:"review:" + wait.key + ":" + approved,
        });
        return {runId:id, message:result.accepted ? "reviewed" : "reviewClosed"};
      }, !approved);
    box.append(el("section","review",
      el("strong","",t("reviewRequest")),
      el("div","mono",mask(wait.name)),
      el("div","actions",button("reject",() => decide(false)),button("approve",() => decide(true),"primary"))));
  } else if (wait?.kind === "event") add("waitingEvent", mask(wait.name));
  if (wait?.kind === "child") add("waitingChild",button(mask(wait.runId),() => inspect(wait.runId),"link mono"));
  if (run.waitDeadlineMs) add(wait?.kind === "sleep" ? "wakeAt" : "decisionBy", date(run.waitDeadlineMs));
  if (run.replayedFrom) add("replaySource",button(mask(run.replayedFrom),() => inspect(run.replayedFrom),"link mono"));
  add("project",mask(run.projectId));
  add("environment",mask(run.environment));
  add("release",mask(run.releaseId));
  add("pool",mask(run.pool));
  add("queue",mask(run.queueName));
  add("attempts",String(run.attemptCount) + " / " + run.maxAttempts);
  add("created",date(run.createdAtMs));
  add("modified",date(run.updatedAtMs));
  if (run.scheduledForMs) add("scheduledFor",date(run.scheduledForMs));
  if (run.parentRunId) add("parent",button(mask(run.parentRunId),() => inspect(run.parentRunId),"link mono"));
  if (run.concurrencyKey) add("concurrency",mask(run.concurrencyKey));
  if (run.tags?.length) add("tags",mask(run.tags.join(", ")));
  if (run.error) {
    const banner = el("div","error",mask(run.error.code) + " · " + mask(run.error.message));
    banner.append(button("error",() => selectTab("error"),"link","right"));
    box.append(banner);
  }
  if (run.output || run.status === "succeeded") {
    const output = el("section","output",el("h3","",t("output")));
    if (!run.output) output.append(el("p","",t("noOutput")));
    else if (run.output.kind === "r2") output.append(fileRow({...run.output,name:"output.json"},run.output.presignedGetUrl));
    else output.append(el("pre","",json(run.output.json)));
    box.append(output);
  }
  if (localDevelopment && run.taskId === "report.summary" && run.pool === "cloudflare") {
    box.append(el("section","local-path",el("strong","",t("localPath")),
      el("ol","",...["localTrigger","localScheduler","localNode"].map(k => el("li","",t(k))))));
  }
  box.append(fields);
  if (run.diagnostics?.attempts?.length) box.append(attemptHistory(run.diagnostics.attempts));
  box.append(el("details","",el("summary","",t("raw")),el("pre","",json(run))));
}
function fileRow(file,link) {
  const info = el("div","",el("strong","mono",mask(file.name)),
    el("small","",size(file.sizeBytes) + (file.uploadedAt ? " · " + date(file.uploadedAt) : "")));
  const action = button("download",async () => {
    const currentSession = session;
    busy(action,true);
    try {
      const url = new URL(link,location.href);
      if (url.origin !== location.origin || url.pathname !== "/v1/r2/signed" || url.username || url.password ||
          !url.searchParams.get("sig") || !url.searchParams.get("key") || !(+url.searchParams.get("exp") > Date.now()/1000)) throw new Error();
      // Never navigate to a worker-supplied MIME type, or send the project key to a signed URL.
      const response = await fetch(url,{mode:"same-origin",credentials:"omit",redirect:"error",signal:session.signal});
      if (!response.ok) throw new Error();
      const blob = await response.blob();
      if (currentSession !== session) return;
      const anchor = el("a");
      anchor.href = URL.createObjectURL(blob.slice(0,blob.size,"application/octet-stream"));
      anchor.download = String(file.name).replace(/[^a-zA-Z0-9._-]/g,"_") || "artifact";
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(anchor.href),30000);
    } catch { if (currentSession === session) toast(t("unsafeUrl")); }
    finally { busy(action,false); }
  },"square","download");
  return el("div","file",icon("file"),info,action);
}
function renderLogs() {
  const box = $("detailBox");
  const query = value("logQuery").toLowerCase();
  box.replaceChildren();
  const entries = detail.logs;
  if (!entries.length) return box.append(empty("noLogs"));
  const lines = el("div","logs");
  let shown = 0;
  for (const line of entries) {
    const message = mask(line?.message ?? line) + (line?.meta ? "\n" + json(line.meta) : "");
    const level = mask(line?.level || "info").toUpperCase();
    const stream = mask(line?.stream);
    if (query && !(level + " " + stream + " " + message).toLowerCase().includes(query)) continue;
    if (++shown > detail.limit) break;
    const color = level === "ERROR" ? "failed" : level === "WARN" ? "pending" : "active";
    const heading = el("div",color,date(line?.ts) + "  ",el("b","",level),"  " + stream);
    lines.append(el("article","",heading,el("code","",message)));
  }
  box.append(shown ? lines : empty("noLogMatches"));
  if (shown > detail.limit) box.append(button("more",() => { detail.limit += 150; renderLogs(); }));
}
on("logQuery","input",() => {
  if (detail?.logs) {
    detail.limit = 150;
    renderLogs();
  }
});


function ask(title,help,target,label,action,danger = false) {
  if (writing) return;
  confirmation = action;
  show("replayOptions",label === "replay");
  text("confirmTitle",t(title));
  text("confirmHelp",t(help));
  text("target",mask(target));
  text("confirm",t(label));
  $("confirm").className = danger ? "danger" : "primary";
  alertBox("confirmError");
  $("confirmDialog").showModal();
}
on("confirmDialog","close",() => {
  confirmation = null;
  text("target","");
  $("replacementJson").value = "";
});
async function write(action,dialogId,errorId,submit) {
  if (writing) return;
  const currentSession = session;
  writing = true;
  busy(submit,true);
  alertBox(errorId);
  try {
    const result = await action();
    if (currentSession !== session) return;
    if (dialogId) $(dialogId).close();
    if (result.runId) inspect(result.runId);
    if (result.message) toast(t(result.message));
    if (result.newRun && view === "runs") cursors = [""];
    load(!!result.newRun && view === "runs");
  } catch (error) {
    if (currentSession === session) alertBox(errorId,error);
  } finally {
    writing = false;
    busy(submit,false);
    $("saveSecret").disabled = !pageData;
  }
}
click("confirm",() => write(confirmation,"confirmDialog","confirmError",$("confirm")));
function cancel(id) {
  ask("cancelTitle","cancelHelp",id,"cancel",async () => {
    const data = await api(runPath(id) + "/cancel","POST");
    return {runId:id,message:data.alreadyTerminal ? "terminal" : data.status === "cancelled" ? "cancelled" : "cancellingSent"};
  },true);
}
function submitted(data) {
  if (!data.runId) throw new ApiError("badData");
  return {runId:data.runId,newRun:true,message:data.deduplicated ? "deduplicated" : "triggered"};
}
let inputTarget;
function clearReveal() {
  inputTarget = null;
  text("revealedInput","");
  text("inputTarget","");
  show("revealedInput",false);
  show("editInput",false);
  show("revealInput",true);
  busy($("revealInput"),false);
  alertBox("inputError");
}
function clearSensitiveInput() {
  clearReveal();
  $("replacementJson").value = "";
}
window.addEventListener("pagehide",clearSensitiveInput);
on("inputDialog","close",clearReveal);
function inspectInput(id) {
  clearReveal();
  inputTarget = {id};
  text("inputTarget",mask(id));
  $("inputDialog").showModal();
}
click("revealInput",async () => {
  const target = inputTarget;
  if (!target) return;
  busy($("revealInput"),true);
  alertBox("inputError");
  try {
    const data = await api(runPath(target.id) + "/input");
    if (inputTarget !== target || !$("inputDialog").open) return;
    if (data.runId !== target.id || !Object.hasOwn(data,"input")) throw new ApiError("badData");
    text("revealedInput",JSON.stringify(data.input,null,2));
    show("revealInput",false);
    show("revealedInput",true);
    show("editInput",true);
  } catch (error) {
    if (inputTarget === target) alertBox("inputError",error.status === 403 ? new ApiError("inputDenied",403) : error);
  } finally {
    if (inputTarget === target) busy($("revealInput"),false);
  }
});
click("editInput",() => {
  if (!inputTarget || $("revealedInput").hidden) return;
  const id = inputTarget.id;
  const original = $("revealedInput").textContent;
  $("inputDialog").close();
  if (!$("confirmDialog").open) replay(id);
  $("replayMode").value = "replace";
  $("replacementJson").value = original;
  show("replacement",true);
  $("replacementJson").focus();
});
function replay(id) {
  $("loadOriginal").onclick = () => inspectInput(id);
  $("replayMode").value = $("replayRelease").value = "original";
  $("replacementJson").value = "";
  show("replacement",false);
  ask("replayTitle","replayHelp",id,"replay",async () => {
    const body = {releaseMode:value("replayRelease")};
    if (value("replayMode") === "replace") {
      try { body.input = JSON.parse(value("replacementJson")); }
      catch { $("replacementJson").focus(); throw new ApiError("invalidJson"); }
    }
    return submitted(await api(runPath(id) + "/replay","POST",body));
  });
}
on("replayMode","change",() => {
  const replace = value("replayMode") === "replace";
  show("replacement",replace);
  if (replace) $("replacementJson").focus();
  else $("replacementJson").value = "";
});
function rollback(id) {
  ask("rollbackTitle","rollbackHelp",id,"rollback",async () => {
    await api("releases/" + encodeURIComponent(id) + "/rollback","POST");
    return {message:"rolledBack"};
  });
}
function removeSecret(name) {
  ask("deleteTitle","deleteHelp",name,"remove",async () => {
    await api("secrets/" + encodeURIComponent(name),"DELETE");
    return {message:"deleted"};
  },true);
}
form("secretForm",() => {
  if (!pageData?.secrets || writing) return;
  const name = value("secName"), secretValue = $("secVal").value;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || !secretValue) {
    alertBox("notice",new ApiError("invalidSecret"));
    return;
  }
  const existing = pageData.secrets.find(item => item.name === name);
  const save = async () => {
    await api("secrets/" + encodeURIComponent(name),"PUT",{value:secretValue,allowedPools:existing?.allowedPools ?? null});
    $("secretForm").reset();
    return {message:"saved"};
  };
  if (existing) ask("replaceTitle","replaceHelp",name,"save",save,true);
  else write(save,null,"notice",$("saveSecret"));
});
async function openTrigger() {
  if (writing) return;
  alertBox("triggerError");
  $("triggerDialog").showModal();
  const active = session;
  try {
    const data = await api("releases");
    if (active === session) addTasks(data.releases.filter(row => row.release_id === data.defaultReleaseId).flatMap(releaseTasks));
  } catch { /* Suggestions are optional. The task ID can always be entered manually. */ }
}
click("trigger",openTrigger);
form("triggerForm",() => {
  const body = {taskId:value("taskId"),releaseMode:value("releaseMode")};
  if (!body.taskId) {
    alertBox("triggerError",new ApiError("taskRequired"));
    $("taskId").focus();
    return;
  }
  try { body.input = JSON.parse(value("taskInput")); }
  catch {
    alertBox("triggerError",new ApiError("invalidJson"));
    $("taskInput").focus();
    return;
  }
  if (value("idemKey")) body.idempotencyKey = value("idemKey");
  if (value("concKey")) body.concurrencyKey = value("concKey");
  write(async () => {
    const result = submitted(await api("runs","POST",body));
    $("triggerForm").reset();
    return result;
  },"triggerDialog","triggerError",$("triggerForm").querySelector("button"));
});

for (const button of all("[data-close]")) button.onclick = () => { if (!writing) button.closest("dialog").close(); };
for (const dialog of all("dialog")) {
  dialog.addEventListener("cancel",event => { if (writing) event.preventDefault(); });
  dialog.addEventListener("click",event => {
    if (event.target !== dialog || writing) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  });
}
click("keys",() => $("help").showModal());
document.addEventListener("keydown",event => {
  if (!key || $("dashboard").hidden || event.isComposing || event.repeat || event.altKey || event.ctrlKey || event.metaKey || writing ||
      event.target.closest("input,textarea,select,[contenteditable]")) return;
  const shortcut = event.key.toLowerCase();
  if (document.querySelector("dialog[open]")) {
    if (shortcut === "r" && detail && !$("confirmDialog").open) refreshDetail();
    return;
  }
  if (shortcut === "/") {
    event.preventDefault();
    navigate("runs");
    $("q").select();
  } else if (shortcut === "t") {
    event.preventDefault();
    openTrigger();
  } else if (shortcut === "r") load();
  else if (shortcut === "?") $("help").showModal();
});
let timer;
function scheduleRefresh() {
  clearInterval(timer);
  const seconds = +value("interval");
  if (!seconds || !key || document.hidden) return;
  timer = setInterval(() => {
    if (document.hidden || loading || writing || $("triggerDialog").open || $("confirmDialog").open || $("inputDialog").open || $("help").open) return;
    if (detail) {
      if (!detail.loading) refreshDetail();
    } else load();
  },seconds * 1000);
}
on("interval","change",scheduleRefresh);
document.addEventListener("visibilitychange",scheduleRefresh);
text("host",location.host);
translate();
let savedKey;
try { savedKey = sessionStorage.getItem(sessionKey); } catch {}
if (localKey !== null) {
  try { sessionStorage.removeItem(sessionKey); } catch {}
  savedKey = null;
  $("remember").checked = false;
  $("interval").value = "5";
  connect(localKey).then(scheduleRefresh);
  localKey = null;
} else if (savedKey) {
  $("remember").checked = true;
  connect(savedKey);
  savedKey = null;
} else $("apiKey").focus();
`;
