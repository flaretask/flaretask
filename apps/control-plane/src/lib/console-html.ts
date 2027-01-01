import { client } from "./console-client.js";
import { messages } from "./console-messages.js";
import { styles } from "./console-style.js";

type Label = keyof typeof messages;
const paths = {
  runs: "M4 5h16M4 12h16M4 19h16M8 3v4m8 3v4m-6 3v4",
  schedules: "M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2ZM7 3v4m10-4v4M3 10h18m-13 5h3m3 0h2",
  releases: "m12 3 9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5",
  dlq: "M3 14 6 4h12l3 10v6H3zM3 14h5l2 3h4l2-3h5M12 8v3",
  secrets: "M14 13a5.5 5.5 0 1 0-3-3L3 18v3h4v-3h3v-2zM16.5 7.5h.01",
  globe: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM3 12h18M12 3C6 8 6 16 12 21 18 16 18 8 12 3Z",
  keyboard: "M3 5h18v14H3zM6 9h.1m3.9 0h.1m3.9 0h.1m3.9 0h.1M6 12h.1m3.9 0h.1m3.9 0h.1m3.9 0h.1M9 15h6",
  disconnect: "M10 3H4v18h6m-1-9h12m-5-5 5 5-5 5",
  right: "m9 6 6 6-6 6",
  left: "m15 6-6 6 6 6",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  down: "m6 9 6 6 6-6",
  plus: "M5 12h14M12 5v14",
  refresh: "M20 4v6h-6m6 0a8.3 8.3 0 0 0-15-3M4 20v-6h6m-6 0a8.3 8.3 0 0 0 15 3",
  search: "M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0ZM15.5 15.5 21 21",
  tag: "M4 4h9l8 8-9 9-8-8ZM8 8h.1",
  close: "m6 6 12 12M6 18 18 6",
  copy: "M9 9h12v12H9zM5 15H3V3h12v2",
  download: "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",
  replay: "M4 4v6h6m-6 0a8.5 8.5 0 1 1 2 8",
  stop: "M5 5h14v14H5z",
  activity: "M2 12h5l3-9 4 18 3-9h5",
  active: "M12 3v4m6.4-1.4-2.8 2.8M21 12h-4m1.4 6.4-2.8-2.8M12 21v-4m-6.4 1.4 2.8-2.8M3 12h4M5.6 5.6l2.8 2.8",
  pending: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5l3 2",
  succeeded: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-13 0 3 3 5-6",
  failed: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM9 9l6 6m0-6-6 6",
  cancelled: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM6 18 18 6",
  file: "M5 3h9l5 5v13H5zM14 3v5h5M9 13h6m-6 4h4",
  server: "M4 4h16v6H4zM4 14h16v6H4zM7 7h.1M7 17h.1",
};
const sprite = Object.entries(paths).map(([name, d]) =>
  `<symbol id="i-${name}" viewBox="0 0 24 24"><path d="${d}"/></symbol>`
).join("");
const flame = "<svg class=\"flame\" xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 26\" width=\"30\" height=\"33\" aria-hidden=\"true\" shape-rendering=\"crispEdges\"><path fill=\"#ff602c\" d=\"M10 0h3v3h3v3h2v6h2V9h2v5h2v6h-2v3h-3v2H5v-2H2v-3H0v-7h2V9h2v5h2v-4h2V7h2z\"/><path fill=\"#ff9e38\" d=\"M11 6h2v4h2v3h2v5h3v-3h2v5h-2v2h-3v3H7v-2H4v-4H2v-3h4v2h2v-6h2V9h1z\"/><path fill=\"#ffdf88\" d=\"M11 14h2v3h2v3h2v3h-2v2H9v-2H7v-4h2v-2h2z\"/></svg>";
const icon = (name: keyof typeof paths) =>
  `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const label = (name: Label) => `<span data-i="${name}">${messages[name][0]}</span>`;
const options = (keys: Label[]) => keys.map(key =>
  `<option value="${key}" data-i="${key}">${messages[key][0]}</option>`
).join("");
const close = `<button type="button" class="ghost square" data-close data-label="close">${icon("close")}</button>`;
const views = ["runs", "schedules", "releases", "dlq", "secrets"] as const;
const statuses: Label[] = ["running", "queued", "waiting", "scheduled", "waiting_release", "leased", "retry_wait", "cancelling", "succeeded", "failed", "cancelled"];

/** Both / and /console serve this self-contained page. No credentials enter server-rendered HTML. */
export function renderConsoleHtml(localDevelopment: unknown = false): string {
  const nonce = crypto.randomUUID();
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'; object-src 'none'">
<title>FlareTask Console</title>
<style nonce="${nonce}">${styles}</style>
</head>
<body>
<svg width="0" height="0" aria-hidden="true" class="sprite">${sprite}</svg>
<header><div class="wrap bar">
  <div class="brand">${flame}FlareTask</div>
  <nav id="nav" hidden>${views.map(view => `<button data-view="${view}">${icon(view)}${label(view)}</button>`).join("")}</nav>
  <div class="tools">
    <span class="connection" id="connection" hidden><i></i><span id="identity"></span></span>
    <button id="keys" class="ghost square" data-label="shortcuts" hidden>${icon("keyboard")}</button>
    <label class="language">${icon("globe")}<select id="language" data-label="language">
      <option value="en" lang="en">English</option><option value="zh-CN" lang="zh-CN">简体中文</option>
    </select>${icon("down")}</label>
    <button id="logout" class="square" data-label="disconnect" hidden>${icon("disconnect")}</button>
  </div>
</div></header>
<main id="welcome">
  <div class="panel sign-in">
    <section class="pitch">
      <div class="art" aria-hidden="true">
        <svg viewBox="0 0 400 140" fill="none" stroke="currentColor">
          <path d="M0 22h82l48 48h140l48-48h82M0 70h400M0 118h82l48-48h140l48 48h82"/>
          <path stroke-dasharray="3 6" d="M0 46h74l48 48h156l48-48h74M0 94h74l48-48h156l48 48h74"/>
          <path fill="#fb883f" stroke="none" d="M79 19h6v6h-6zM315 115h6v6h-6zM105 67h6v6h-6zM290 67h6v6h-6z"/>
        </svg>${flame}
      </div>
      <h1>${label("welcome")}</h1><p>${label("intro")}</p>
      <div class="host">${icon("server")}<span id="host"></span></div>
    </section>
    <form id="login" novalidate autocomplete="off">
      <h2>${label("connectTitle")}</h2><p>${label("connectHelp")}</p>
      ${localDevelopment === true ? `<p class="local-note">${label("localGuide")}</p>` : ""}
      <label for="apiKey">${label("key")}</label>
      <div class="input">${icon("secrets")}<input id="apiKey" type="password" data-hint="keyHint" autocomplete="off" required></div>
      <label class="remember"><input type="checkbox" id="remember">${label("remember")}</label>
      <div id="loginError" class="error" role="alert" hidden></div>
      <button id="connect" class="primary"><span data-i="connect">Connect</span>${icon("arrow")}</button>
      <details><summary>${label("keyHelp")}</summary><p>${label("keyGuide")}</p></details>
    </form>
  </div>
</main>
<main class="wrap" id="dashboard" hidden>
  <div class="heading">
    <div class="heading-copy"><h1 id="title" tabindex="-1"></h1><span id="mobileProject" class="clip muted"></span></div>
    <div class="actions">
      <span id="updated" class="muted"></span>
      <label class="interval" data-label="autoRefresh">${icon("pending")}<select id="interval" data-label="autoRefresh">
        <option value="0" data-i="off">Off</option><option value="5">5 s</option><option value="15">15 s</option><option value="30">30 s</option><option value="60">60 s</option>
      </select>${icon("down")}</label>
      <button id="refresh" class="square" data-label="refresh">${icon("refresh")}</button>
      <button class="primary" id="trigger">${icon("plus")}${label("trigger")}</button>
    </div>
  </div>
  <div id="notice" role="alert" class="error" hidden></div>
  <section id="stats" class="panel" data-label="pageStats"></section>
  <section class="panel data">
    <form id="filters" autocomplete="off">
      <div class="input search">${icon("search")}<input type="search" id="q" list="taskNames" data-hint="searchHint" maxlength="128"><kbd>/</kbd></div>
      <select id="status" data-label="status"><option value="" data-i="allStatuses">All statuses</option>${options(statuses)}</select>
      <div class="input tag">${icon("tag")}<input id="tag" data-hint="tag" maxlength="64"></div>
      <button>${label("search")}</button>
      <button id="resetFilters" type="reset" class="ghost">${label("reset")}</button>
    </form>
    <form id="secretForm" autocomplete="off" novalidate hidden>
      <input id="secName" data-hint="secretName" autocapitalize="off" spellcheck="false" required>
      <input id="secVal" data-hint="secretValue" type="password" autocomplete="new-password" required>
      <button id="saveSecret" class="primary">${icon("plus")}${label("save")}</button>
      <p>${label("secretHelp")}</p>
    </form>
    <div id="list" aria-live="polite"></div>
    <div id="pager">
      <label>${label("perPage")}<select id="limit"><option>10</option><option selected>25</option><option>50</option><option>100</option></select></label>
      <div class="actions"><button class="square" id="prev" data-label="previous">${icon("left")}</button>
      <span id="page"></span><button class="square" id="next" data-label="next">${icon("right")}</button></div>
    </div>
  </section>
  <p class="footnote" id="indexHint">${label("indexHint")}</p>
</main>
<datalist id="taskNames"></datalist>
<dialog id="drawer" aria-labelledby="detailHeading">
  <div class="dialog-head"><h2 id="detailHeading">${label("details")}</h2>
    <button class="ghost square" id="reloadDetail" data-label="refresh">${icon("refresh")}</button>${close}
  </div>
  <div class="summary" id="summary"></div>
  <div class="tabs" id="tabs">${(["overview", "logs", "error", "artifacts"] as const).map(tab => `<button data-tab="${tab}">${label(tab)}</button>`).join("")}</div>
  <div class="body" id="detailBody">
    <div id="logFilter" class="input" hidden>${icon("search")}<input id="logQuery" type="search" data-hint="logSearch"></div>
    <div id="detailBox"></div>
  </div>
</dialog>
<dialog id="triggerDialog" aria-labelledby="triggerHeading">
  <div class="dialog-head"><h2 id="triggerHeading">${label("trigger")}</h2>${close}</div>
  <form class="body" id="triggerForm" autocomplete="off" novalidate>
    <label>${label("taskId")}<input id="taskId" list="taskNames" maxlength="128" spellcheck="false" required autofocus></label>
    <label>${label("input")}<textarea class="mono" id="taskInput" rows="6" spellcheck="false">{}</textarea></label>
    <details><summary>${label("advanced")}</summary>
      <label>${label("mode")}<select id="releaseMode">
        <option value="strict-with-grace" data-i="grace">Wait for readiness</option>
        <option value="latest" data-i="latest">Use default release</option>
        <option value="strict" data-i="strict">Require ready release</option>
      </select></label>
      <label>${label("idem")}<input id="idemKey" maxlength="256"></label>
      <label>${label("concurrency")}<input id="concKey" maxlength="256"></label>
    </details>
    <div id="triggerError" class="error" role="alert" hidden></div>
    <button class="primary">${icon("plus")}${label("trigger")}</button>
  </form>
</dialog>
<dialog id="inputDialog" aria-labelledby="inputTitle" aria-describedby="inputWarning">
  <div class="dialog-head"><h2 id="inputTitle">${label("inspectInput")}</h2>${close}</div>
  <div class="body">
    <div class="mono" id="inputTarget"></div><p id="inputWarning">${label("sensitiveInput")}</p>
    <div id="inputError" class="error" role="alert" hidden></div>
    <pre id="revealedInput" hidden></pre>
    <div class="actions"><button data-close autofocus>${label("back")}</button>
      <button id="revealInput">${label("revealInput")}</button>
      <button id="editInput" class="primary" hidden>${label("editInput")}</button>
    </div>
  </div>
</dialog>
<dialog id="confirmDialog" aria-labelledby="confirmTitle" aria-describedby="confirmHelp">
  <div class="dialog-head"><h2 id="confirmTitle"></h2>${close}</div>
  <div class="body"><div class="mono" id="target"></div><p id="confirmHelp"></p>
    <section id="replayOptions" hidden>
      <label>${label("release")}<select id="replayRelease">
        <option value="original" data-i="originalRelease">Original release</option>
        <option value="latest" data-i="latest">Use default release</option>
      </select></label>
      <label>${label("input")}<select id="replayMode">
        <option value="original" data-i="originalInput">Use original input</option>
        <option value="replace" data-i="replaceInput">Replace input</option>
      </select></label>
      <button class="link" id="loadOriginal">${label("inspectInput")}</button>
      <label id="replacement" hidden>${label("replacementJson")}<textarea id="replacementJson" class="mono" spellcheck="false" autocomplete="off" rows="6"></textarea></label>
    </section>
    <div id="confirmError" class="error" role="alert" hidden></div>
    <div class="actions"><button data-close autofocus>${label("back")}</button><button id="confirm"></button></div>
  </div>
</dialog>
<dialog id="help" aria-labelledby="helpTitle">
  <div class="dialog-head"><h2 id="helpTitle">${label("shortcuts")}</h2>${close}</div>
  <div class="body">${([["search","/"],["trigger","T"],["shortcutRefresh","R"],["shortcutOpen","Enter"],["shortcutClose","Esc"],["shortcuts","?"]] as const)
    .map(([key, hotkey]) => `<div class="shortcut">${label(key)} <kbd>${hotkey}</kbd></div>`).join("")}</div>
</dialog>
<div id="toast" role="status" hidden></div>
<script nonce="${nonce}">
"use strict";
(() => {
const localDevelopment = ${localDevelopment === true};
const messages = ${JSON.stringify(messages).replace(/</g, "\\u003c")};
${client}
})();
</script>
</body>
</html>`;
}
