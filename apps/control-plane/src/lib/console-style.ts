export const styles = `
:root {
  color-scheme:dark;
  --bg:#090f19; --surface:#101925; --raised:#162231; --input:#0b131f;
  --line:#223043; --edge:#314156; --text:#eef3fb; --soft:#c6d1e1; --muted:#95a6bd;
  --orange:#ff884c; --green:#56d9a7; --red:#ff8088; --blue:#74b7ff; --gold:#efc26b;
  --mono:ui-monospace,"SFMono-Regular",Consolas,"Liberation Mono",monospace;
}
* {box-sizing:border-box}
[hidden] {display:none!important}
body {margin:0;color:var(--text);background:var(--bg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
h1,h2,h3,p,pre {margin:0}
h1,h2,h3,.brand {line-height:1.25;font-weight:630;letter-spacing:-.025em}
h1 {font-size:28px} #title:focus {outline:none} h2 {font-size:20px} h3 {font-size:16px}
p,.muted {color:var(--muted)}
b,strong {font-weight:600}
.mono,pre,kbd,.id,.time {font:13px/1.55 var(--mono)}
.time {font-size:12px;color:var(--soft)}
.sprite {position:absolute}
.icon {width:17px;height:17px;stroke:currentColor;stroke-linecap:round;stroke-linejoin:round;fill:none;stroke-width:1.7;flex:none}
button,input,select,textarea,.input,.interval,.language {
  min-width:0;color:var(--text);font:inherit;border:1px solid var(--edge);border-radius:8px;
  padding:0 12px;background:var(--input);height:38px;transition:border-color .15s,background-color .15s,color .15s
}
button,select,summary {cursor:pointer}
button,.input,.interval,.language,.host,.brand,.actions,.bar,.heading,.tools,.dialog-head,.connection,#pager,#pager label,.remember,.id,.shortcut,.file,.badge {display:flex;align-items:center;gap:8px}
button {justify-content:center;background:var(--raised);color:var(--soft);font-weight:550;white-space:nowrap}
button:hover:enabled,select:hover,.interval:hover,.language:hover {background-color:#1e2d40;border-color:#465e78;color:white}
button:disabled {opacity:.45;cursor:default}
button.primary {color:#251205;background:var(--orange);border-color:#ff9b67;font-weight:650;box-shadow:inset 0 1px #ffffff22}
button.primary:hover:enabled {background:#ffa16d;color:#251205;border-color:#ffaf83}
button.danger {color:var(--red);background:#381f2b;border-color:#683543}
button.danger:hover:enabled {background:#512431;color:#ffb1b7;border-color:#b55361}
button.ghost,.language {color:var(--muted);background:transparent;border-color:transparent}
.square {aspect-ratio:1;padding:0;flex:none}
button.link {height:auto;min-height:28px;padding:0;background:none!important;border:none;color:var(--orange);white-space:normal;overflow-wrap:anywhere;text-align:left}
input::placeholder,textarea::placeholder {color:#8597b1}
input[type=checkbox] {accent-color:var(--orange);padding:0;height:16px;width:16px;margin:0}
textarea {width:100%;height:auto;resize:vertical;padding:10px}
.input {color:var(--muted);min-width:0}
.input input,.language select,.interval select {flex:1;height:100%;border:none;padding:0;background:none;width:100%;outline:0}
:focus-visible,.input:focus-within,.interval:focus-within,.language:focus-within {outline:2px solid var(--orange);outline-offset:2px}
input:focus,textarea:focus,.input:focus-within {border-color:var(--orange)}
label {font-weight:550}
kbd {font-size:12px;border-radius:4px;padding:0 5px;color:var(--muted);border:1px solid var(--edge);background:var(--surface)}
summary {color:var(--soft);font-size:13px;font-weight:550}
summary:hover {color:var(--orange)}
header {border-bottom:1px solid var(--line);background:#0c1420}
.wrap {width:min(1344px,92%);margin:auto}
.bar {gap:clamp(16px,3vw,48px);min-height:68px}
.brand {font-size:21px;letter-spacing:-.04em;gap:10px}
.brand .flame {width:23px}
.tools {margin-left:auto;gap:6px;min-width:0}
.tools .square,.interval,.language {height:34px}
.language,.interval {position:relative;font-weight:500;padding:0 9px;gap:6px;color:var(--soft);font-size:13px}
.language select,.interval select {appearance:none;width:auto;color:inherit;position:relative;padding:0 26px 0 32px;margin:0 -9px}
.language .icon,.interval .icon {position:absolute;pointer-events:none}
.language .icon:last-child,.interval .icon:last-child {width:13px;right:8px}
option {background:var(--surface);color:var(--text)}
.connection {color:var(--soft);font-size:13px;min-width:0;margin-right:10px}
.connection i {width:7px;height:7px;border-radius:50%;background:var(--green);box-shadow:0 0 0 4px #56d9a715;flex:none}
#identity,.clip {display:block;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;max-width:100%}
#identity {max-width:18vw}
nav,.tabs {display:flex;gap:clamp(12px,1.8vw,32px);align-self:stretch}
nav button,.tabs button {position:relative;padding:0;border:none;border-radius:0;height:auto;background:none;color:var(--muted)}
nav button:hover:enabled,.tabs button:hover:enabled {background:none}
[aria-current] {color:var(--orange)}
[aria-current]::after {content:"";height:2px;background:var(--orange);position:absolute;bottom:-1px;left:0;right:0}
.panel,dialog {background:var(--surface);border:1px solid var(--line);border-radius:14px}
#welcome {min-height:calc(100svh - 69px);display:grid;place-items:center;padding:48px 20px 10vh;background:radial-gradient(ellipse at 38% 42%,#14233a88,transparent 65%)}
.sign-in {width:min(100%,900px);display:grid;grid-template-columns: .92fr 1.08fr;box-shadow:0 25px 90px #0004;overflow:hidden;border-radius:18px}
.pitch,#login {padding:clamp(28px,4vw,50px);min-width:0;display:flex;flex-direction:column;justify-content:center}
.pitch {background:radial-gradient(circle at 50% 24%,#f87b3420,transparent 34%),linear-gradient(160deg,#182435,#101a29);border-right:1px solid var(--line);position:relative;isolation:isolate}
.pitch::before {content:"";position:absolute;inset:0;z-index:-1;background:radial-gradient(#9aa8ba40 .8px,transparent 1px) center top/16px 16px;mask-image:linear-gradient(black,transparent 68%)}
.art {position:relative;display:grid;place-items:center;height:144px;margin:-20px -50px 24px;overflow:hidden}
.art svg:first-child {position:absolute;min-width:100%;width:400px;color:#85513c;mask-image:linear-gradient(90deg,transparent,#000 24% 76%,transparent)}
.art .flame {width:56px;position:relative;filter:drop-shadow(0 0 24px #ff7d3440)}
.pitch h1 {font-size:32px;text-wrap:balance}
.pitch p,#login p {margin-top:9px;line-height:1.65}
.host {margin-top:32px;color:var(--soft);font:12px var(--mono);overflow-wrap:anywhere}
#login h2 {font-size:23px}
#login label[for] {margin:26px 0 8px}
#login .input,#login button {height:44px}
.remember {font-size:13px;color:var(--soft);cursor:pointer;padding:16px 0 22px;font-weight:400}
#login details {margin-top:18px;font-size:13px}
#login .local-note {color:var(--soft);font-size:13px;border-left:2px solid var(--orange);padding-left:12px;margin-top:16px}
.error {border-radius:8px;padding:12px 14px;color:#ffacb0;background:#341d29;border:1px solid #703542;overflow-wrap:anywhere;font-size:13px;margin-bottom:16px}
#dashboard {padding:34px 0 52px}
.heading,#pager,.shortcut {justify-content:space-between}
.heading {margin-bottom:24px}
.heading-copy {min-width:0}
#mobileProject {display:none;font-size:12px;margin-top:3px}
#updated,.footnote,#pager {color:var(--muted);font-size:13px}
#updated {margin-right:8px;font-variant-numeric:tabular-nums}
.interval {height:38px;background:var(--surface)}
#stats {display:grid;grid-template-columns:repeat(6,minmax(0,1fr));margin-bottom:24px;padding:20px 0}
.stat {padding:0 clamp(16px,2vw,32px);border-left:1px solid var(--line);display:flex;flex-direction:column;gap:7px}
.stat:first-child {border-left:none}
.stat span {display:flex;gap:8px;align-items:center;color:var(--soft);font-weight:500;font-size:13px}
.stat .icon {color:var(--tone)}
.stat b {font:600 26px/1.2 var(--mono);letter-spacing:-.04em}
.thisPage {--tone:var(--orange)} .active {--tone:var(--blue)} .pending {--tone:var(--gold)}
.succeeded {--tone:var(--green)} .failed {--tone:var(--red)} .cancelled {--tone:#a7b4c6}
.data {overflow:hidden}
#filters,#secretForm {display:flex;gap:10px;padding:18px 20px;flex-wrap:wrap}
#filters .search {flex:1 1 250px;max-width:480px;margin-right:auto}
#filters .tag {flex:0 1 170px}
#secretForm input {flex:1 1 200px}
#secretForm p {font-size:13px;width:100%}
table {border-collapse:collapse;width:100%;text-align:left;table-layout:fixed;font-size:13px}
th,td {padding:14px 14px;border-top:1px solid var(--line);overflow-wrap:anywhere;color:var(--soft)}
th:first-child,td:first-child {padding-left:22px}
th:last-child,td:last-child {padding-right:22px}
th {background:#131f2e;color:#a3b3c9;font-size:12px;font-weight:550;padding-block:11px}
.data table:not(.runs) th {border-top:none}
tr.run {cursor:pointer}
tr.run:hover,tr.run:focus-within {background:#162335}
.runs th:nth-child(1) {width:29%}
.runs th:nth-child(2) {width:16%}
.runs th:nth-child(3) {width:17%}
.runs th:nth-child(5) {width:9%;text-align:center}
.runs th:nth-child(6) {width:16%}
.runs th:last-child {width:54px}
.runs td:nth-child(5) {text-align:center}
.task-name {display:block;color:var(--text);font-size:14px;font-weight:600;padding:0;border:0;height:auto;background:none!important;text-align:left}
.task-name:hover:enabled,tr.run:hover .task-name {color:var(--orange)}
.id {font-size:12px;color:var(--muted);gap:4px;margin-top:3px}
.id .square {height:23px}
.id .icon {width:14px;height:14px}
.badge {color:var(--tone);background:color-mix(in srgb,var(--tone) 10%,transparent);font-size:12px;padding:4px 9px;gap:6px;width:fit-content;border-radius:6px;font-weight:550;white-space:nowrap}
.badge .icon {width:14px;height:14px;stroke-width:2}
td button:not(.task-name,.square,.link) {font-size:12px;height:32px;padding:0 10px}
.empty {text-align:center;padding:66px 16px;color:var(--muted)}
.empty>.icon {width:32px;height:32px;color:var(--orange);margin-bottom:12px}
.empty h3 {color:var(--text);margin-bottom:6px}
.empty p {max-width:52ch;margin:0 auto;line-height:1.65;text-wrap:pretty}
.empty button {margin:18px auto 0}
#pager {padding:14px 20px;border-top:1px solid var(--line)}
#pager label {font-weight:400}
#pager select,#pager button {height:32px;padding:0 6px}
#page {min-width:56px;text-align:center}
.footnote {margin-top:14px}
#list[aria-busy=true] {opacity:.7}
button[aria-busy=true] .icon {animation:spin 1.2s linear infinite}
@keyframes spin {to {transform:rotate(360deg)}}

body:has(dialog[open]) {overflow:hidden}
dialog {padding:0;max-width:min(500px,calc(100% - 28px));width:100%;max-height:94dvh;color:var(--text);border-color:var(--edge);box-shadow:0 24px 96px #0006;overscroll-behavior:contain;overflow-wrap:anywhere}
dialog::backdrop {background:#02060fc2}
.dialog-head {padding:14px 22px;border-bottom:1px solid var(--line)}
.dialog-head h2 {font-size:17px;margin-right:auto}
.body,.summary {padding:22px 24px}
.body>p {margin:10px 0 20px}
.body .actions {justify-content:flex-end}
.shortcut+.shortcut {margin-top:14px}
#triggerForm label {display:block;margin-bottom:16px}
#triggerForm input,#triggerForm textarea,#triggerForm select {display:block;width:100%;margin-top:6px}
#triggerForm summary {margin-bottom:16px}
#triggerForm .primary {width:100%;margin-top:20px}
#replayOptions label {display:block;margin-bottom:16px}
#replayOptions select,#replayOptions textarea {display:block;width:100%;margin-top:6px}
#loadOriginal {margin:-8px 0 14px;font-size:13px}
#revealedInput {max-height:40dvh;overflow:auto;margin:0 0 18px}
#inputDialog .actions {flex-wrap:wrap}
.local-path {margin:0 0 20px;border-left:2px solid var(--orange);padding-left:14px;font-size:13px}
.local-path ol {margin:6px 0 0;padding-left:18px;color:var(--soft)}
.local-path li+li {margin-top:3px}
#confirmHelp {line-height:1.65}
#drawer {width:min(640px,100%);max-width:none;max-height:none;height:100dvh;margin:0 0 0 auto;border-radius:0;border-width:0 0 0 1px}
#drawer[open] {display:flex;flex-direction:column}
#drawer .dialog-head {padding-block:12px}
.summary {padding-bottom:8px}
.summary h3 {font-size:22px}
.summary .actions {justify-content:flex-start;margin-top:14px}
.summary .id span {user-select:all;white-space:normal;overflow-wrap:anywhere}
.summary button:not(.square) {height:34px;font-size:13px}
.summary .badge {margin-right:auto}
.tabs {border-bottom:1px solid var(--line);padding:0 24px;gap:26px;min-height:46px;overflow-x:auto}
#detailBody {overflow-y:auto;overscroll-behavior:contain;flex:1}
dl {display:grid;grid-template-columns:minmax(104px,32%) 1fr;row-gap:14px;margin:0 0 22px}
dt {color:var(--muted)}
dd {margin:0;min-width:0;font:13px/1.6 var(--mono)}
#detailBox h3 {padding:16px 0 10px;border-top:1px solid var(--line);font-size:14px}
#detailBox details {margin-top:22px}
.detail-tools {display:flex;flex-wrap:wrap;gap:4px 18px;margin:-6px 0 16px;font-size:13px}
.diagnostic {border:1px solid #614828;background:#261f19;border-radius:10px;padding:15px;margin-bottom:20px}
.diagnostic strong {color:var(--gold)}
.diagnostic p {margin:6px 0 10px;color:var(--soft);line-height:1.6}
.diagnostic code {font-size:12px}
.output {margin-bottom:22px}
.output pre {max-height:33dvh;overflow:auto}
.attempt-history h3 {margin-bottom:8px}
.attempt-history article {display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 0;border-top:1px solid var(--line);font-size:13px}
.attempt-history article>div {display:grid;gap:3px}
.attempt-history article>div:last-child {justify-items:end}
.review {padding:16px;margin-bottom:20px;border:1px solid var(--gold);border-radius:10px}
.review strong {color:var(--gold)}
.review .mono {margin:6px 0 14px;overflow-wrap:anywhere}
pre,.logs {background:var(--input);border:1px solid var(--line);border-radius:9px;padding:14px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;color:var(--soft);margin-top:8px}
.logs {margin-block:14px;padding:0}
.logs article {padding:12px}
.logs article+article,.file+.file {border-top:1px solid var(--line)}
.logs article>div {font:12px var(--mono);color:var(--muted);margin-bottom:6px}
.logs article>div b {color:var(--tone)}
.logs code {font:13px/1.6 var(--mono)}
.file {padding:12px 0;gap:12px}
.file>div {margin-right:auto}
.file small {display:block;color:var(--muted);margin-top:4px}
#toast {position:fixed;z-index:5;left:50%;bottom:24px;transform:translateX(-50%);width:max-content;max-width:92vw;border-radius:10px;background:#203046;border:1px solid #40536b;box-shadow:0 8px 30px #0005;padding:12px 18px;color:var(--text);text-align:center}
@media(max-width:1150px) {
  .wrap {width:94%}
  nav .icon {display:none}
  .runs th:nth-child(4),.runs td:nth-child(4) {display:none}
  .runs th:first-child {width:33%}
  .runs th:nth-child(2) {width:19%}
  .runs th:nth-child(6) {width:19%}
}
@media(max-width:990px) {
  .bar {flex-wrap:wrap;gap:0;padding-top:14px}
  .bar:has(#nav[hidden]) {padding-bottom:14px}
  nav {order:3;flex-basis:100%;min-height:50px;gap:28px}
  nav .icon {display:block}
  #identity {max-width:32vw}
  #stats {padding:16px 0}
  .stat {padding:0 12px}
  .stat span {gap:5px}
  .stat b {font-size:22px}
  #filters .tag {flex-basis:115px}
  th,td {padding-inline:8px}
  .runs th:nth-child(5) {width:11%}
  .runs th:last-child {width:40px}
  #updated {display:none}
  #filters .search {min-width:200px}
}
@media(max-width:800px) {
  .sign-in {display:block;max-width:460px}
  #welcome {display:block;min-height:0;padding:32px 16px}
  .sign-in {margin:auto}
  .pitch {padding:22px 26px;border-right:0;border-bottom:1px solid var(--line)}
  .pitch h1,.pitch p {display:none}
  .art {height:84px;margin:0 -26px}
  .art .flame {width:40px}
  .host {justify-content:center;margin-top:14px}
  #login {padding:26px}
  .wrap {width:calc(100% - 32px)}
  .heading {margin:0 0 18px}
  h1 {font-size:23px}
  #dashboard {padding-top:24px}
  .bar {gap:6px}
  nav {gap:18px;justify-content:space-between;overflow-x:auto}
  nav .icon,#keys,#identity {display:none}
  #mobileProject:not(:empty) {display:block}
  .tools {gap:3px}
  #stats {grid-template-columns:repeat(3,minmax(0,1fr));gap:16px 0;margin-bottom:18px}
  .stat:nth-child(4) {border-left:0}
  .stat {padding:0 16px;gap:4px}
  #filters,#secretForm {padding:14px;gap:8px}
  #filters .search {flex:1 0 100%;max-width:none}
  #filters .tag,#filters select {flex:1 1 120px}
  #filters select {flex-basis:144px}
  .data table,.data tbody,.data tr,.data td {display:block;width:100%}
  .data thead {position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
  .data tr {padding:16px;border-top:1px solid var(--line)}
  .data td {padding:4px 0;border:none;display:flex;align-items:baseline;justify-content:space-between;text-align:right;gap:12px;min-width:0}
  .data td::before {content:attr(data-field);color:var(--muted);text-align:left;flex:none}
  .data td:empty {display:none}
  .data tr.run {display:grid;grid-template-columns:minmax(0,1fr) auto;gap:9px 8px}
  .run td:first-child {display:block;text-align:left;grid-column:1;grid-row:1}
  .run td:nth-child(2) {align-items:center;grid-column:2;grid-row:1}
  .data tr.run td {padding:0;font-size:12px}
  .data tr.run td::before,.data tr.run td:nth-child(3),.data tr.run td:nth-child(4),.data tr.run td:last-child {display:none}
  .run td:nth-child(5) {grid-column:2;grid-row:2;justify-content:flex-end;color:var(--muted)}
  .data tr.run td:nth-child(5)::before {display:block}
  .run td:nth-child(6) {grid-column:1;grid-row:2}
  #pager {padding:12px 14px}
}
@media(max-width:560px) {
  .heading {flex-wrap:wrap;gap:14px}
  .heading .actions {width:100%}
  #trigger {margin-left:auto}
  .bar .brand {font-size:18px;gap:6px}
  .brand .flame {width:19px}
  .connection {margin-right:0}
  nav {gap:14px;min-height:44px}
  nav button {font-size:13px}
  .stat {padding:0 10px}
  .stat span {font-size:12px}
  #filters button {flex:1 0 38%}
  #secretForm input,#secretForm button {flex-basis:100%}
  .tabs {justify-content:space-between;gap:12px;padding:0 16px;font-size:13px}
  .body,.dialog-head,.summary {padding-inline:16px}
  input,textarea {font-size:16px}
  #filters kbd {display:none}
  .summary .actions {flex-wrap:wrap}
  .summary button:not(.square) {padding-inline:8px}
  .summary button .icon {display:none}
  #pager,.badge {font-size:11px}
  #pager .actions {gap:3px}
  #pager label {gap:4px}
}
@media(max-width:390px) {
  .stat svg {display:none}
  #filters select {flex-basis:135px}
  #filters .tag {flex-basis:100px}
  .connection {display:none}
  #pager {padding-inline:9px}
  .tabs {gap:10px}
  .badge {padding-inline:6px}
  nav {gap:12px}
}
@media(prefers-reduced-motion:reduce) {
  * {transition:none!important;animation:none!important}
}
`;
