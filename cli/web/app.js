const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

async function api(method, path, body) {
  const opts = { method, headers: {}, credentials: "same-origin" };
  if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  // A 401 on anything but the login call itself means the session expired —
  // drop back to the login view instead of leaving the page erroring silently.
  if (res.status === 401 && path !== "/api/login") { show("login"); }
  let data = null;
  try { data = await res.json(); } catch { /* no body */ }
  return { ok: res.ok, status: res.status, data };
}

function toast(msg, err = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.toggle("err", err);
  t.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), 4000);
}

function show(view) {
  ["login", "app", "detail"].forEach((v) => $("#" + v).classList.toggle("hidden", v !== view));
}
function openModal(sel) { $(sel).classList.remove("hidden"); }
function closeModals() { $$(".modal").forEach((m) => m.classList.add("hidden")); }
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

async function init() {
  const r = await api("GET", "/api/me");
  if (r.ok) { toDashboard(); } else { show("login"); }
}
function toDashboard() { show("app"); loadServices(); loadApps(); }

/* ---- auth ---- */
$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#login-error").textContent = "";
  const r = await api("POST", "/api/login", { password: $("#password").value });
  if (r.ok) { $("#password").value = ""; toDashboard(); }
  else { $("#login-error").textContent = (r.data && r.data.error) || "Login failed"; }
});
const logout = async () => { await api("POST", "/api/logout"); show("login"); };
$("#logout-btn").onclick = logout;
$("#detail-logout").onclick = logout;
$("#refresh-btn").onclick = () => { loadServices(); loadApps(); };
$("#new-btn").onclick = () => openModal("#new-modal");
$("#gh-btn").onclick = openGithub;
$("#back-btn").onclick = toDashboard;
$$("[data-close]").forEach((b) => (b.onclick = closeModals));
$$(".modal").forEach((m) => m.addEventListener("click", (e) => { if (e.target === m) closeModals(); }));
$$(".theme-toggle").forEach((b) => (b.onclick = toggleTheme));

/* ---- services ---- */
let baseDomain = "";
async function loadServices() {
  const r = await api("GET", "/api/services");
  baseDomain = (r.data && r.data.baseDomain) || baseDomain;
  const box = $("#services");
  box.innerHTML = "";
  const svcs = (r.data && r.data.services) || [];
  if (!svcs.length) { box.innerHTML = '<p class="muted">No services.</p>'; return; }
  svcs.forEach((s) => box.appendChild(svcCard(s)));
}
function credRow(label, val, mask) {
  return `<div class="cred"><span class="ck">${label}</span><code>${mask ? "••••••••" : esc(val)}</code><button class="copy" data-val="${esc(val)}" title="Copy ${label}">copy</button></div>`;
}
// Inline line icons (no external assets) keyed by service, representing what
// each one does rather than its brand mark.
function svcIcon(name) {
  const p = {
    Adminer: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/>',
    OpenObserve: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
    Dozzle: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
    RabbitMQ: '<path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><path d="M2 12h6l2 3h4l2-3h6"/>',
  }[name] || '<circle cx="12" cy="12" r="9"/>';
  return `<svg class="svc-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
}
function svcCard(s) {
  const el = document.createElement("div");
  el.className = "svc-card" + (s.running ? "" : " offline");
  const creds = (s.user || s.pass)
    ? `<div class="creds">${s.user ? credRow("user", s.user) : ""}${s.pass ? credRow("pass", s.pass, true) : ""}</div>`
    : "";
  const icon = svcIcon(s.name);
  const head = s.running
    ? `<a class="svc-open" href="${esc(s.url)}" target="_blank" rel="noopener" title="${esc(s.desc)}">${icon}<span class="svc-name">${esc(s.name)}</span><span class="ext">↗</span></a>`
    : `<span class="svc-open" title="${esc(s.desc)} — not running">${icon}<span class="svc-name">${esc(s.name)}</span><span class="off-tag">offline</span></span>`;
  el.innerHTML = head + creds;
  el.querySelectorAll(".copy").forEach((b) => (b.onclick = () => copyText(b.dataset.val)));
  return el;
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast("Copied to clipboard"); }
  catch { toast("Copy failed — copy it manually", true); }
}

/* ---- theme ---- */
function initTheme() { document.documentElement.setAttribute("data-theme", localStorage.getItem("theme") || "dark"); }
function toggleTheme() {
  const next = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light";
  document.documentElement.setAttribute("data-theme", next);
  localStorage.setItem("theme", next);
}

/* ---- GitHub (device-flow login + repo list) ---- */
let ghPolling = false;
async function openGithub() {
  openModal("#github-modal");
  const body = $("#gh-body");
  body.innerHTML = '<div class="loading"><span class="spinner"></span> Checking…</div>';
  const r = await api("GET", "/api/github/status");
  if (r.data && r.data.connected) ghRenderRepos(r.data.user);
  else ghRenderConnect();
}
function ghRenderConnect() {
  ghPolling = false;
  $("#gh-body").innerHTML = `<p class="muted">Connect your GitHub account to deploy a repo — no token, no YAML.</p>
    <button class="primary" id="gh-connect">Connect GitHub</button><div id="gh-status"></div>`;
  $("#gh-connect").onclick = ghStartConnect;
}
async function ghStartConnect() {
  const st = $("#gh-status");
  st.innerHTML = '<div class="loading"><span class="spinner"></span> Requesting a code…</div>';
  const r = await api("POST", "/api/github/connect");
  if (!r.ok) { st.innerHTML = `<p class="error">${esc((r.data && r.data.error) || "Failed")}</p>`; return; }
  const { userCode, verificationUri, interval } = r.data;
  st.innerHTML = `<div class="device"><p>1. Open <a href="${esc(verificationUri)}" target="_blank" rel="noopener">${esc(verificationUri)} ↗</a></p>
    <p>2. Enter this code:</p>
    <div class="device-code-row"><div class="device-code">${esc(userCode)}</div><button class="copy" id="gh-copy">copy</button></div>
    <p class="muted"><span class="spinner"></span> Waiting for you to authorize…</p></div>`;
  $("#gh-copy").onclick = () => copyText(userCode);
  ghPolling = true;
  const ms = Math.max(5, interval || 5) * 1000;
  setTimeout(() => ghPoll(ms), ms); // wait one interval before the first poll
}
async function ghPoll(ms) {
  if (!ghPolling) return;
  const r = await api("POST", "/api/github/poll");
  const d = r.data || {};
  if (d.status === "connected") { ghPolling = false; toast("GitHub connected"); ghRenderRepos(); return; }
  if (d.detail === "access_denied" || d.detail === "expired_token") {
    ghPolling = false;
    const msg = d.detail === "access_denied" ? "Authorization was denied." : "The code expired.";
    $("#gh-status").innerHTML = `<p class="error">${msg}</p><button class="primary" id="gh-retry">Try again</button>`;
    $("#gh-retry").onclick = ghStartConnect;
    return;
  }
  if (d.detail === "slow_down") ms += 5000; // GitHub asked us to poll slower
  setTimeout(() => ghPoll(ms), ms);
}
async function ghRenderRepos(user) {
  ghPolling = false;
  const body = $("#gh-body");
  body.innerHTML = '<div class="loading"><span class="spinner"></span> Loading repos…</div>';
  const r = await api("GET", "/api/github/repos");
  if (!r.ok) { body.innerHTML = `<p class="error">${esc((r.data && r.data.error) || "Failed to load repos")}</p>`; return; }
  const repos = r.data || [];
  body.innerHTML = `<div class="gh-head"><span class="muted small">${user ? "Connected as " + esc(user) + " · " : ""}pick a repo</span><button class="ghost small" id="gh-disconnect">Disconnect</button></div>
    <input id="repo-search" placeholder="Search repositories…" autocomplete="off">
    <div class="repo-list"></div>`;
  $("#gh-disconnect").onclick = async () => { await api("POST", "/api/github/disconnect"); ghRenderConnect(); };
  const list = $(".repo-list");
  const draw = (q) => {
    list.innerHTML = "";
    const hits = repos.filter((rp) => !q || rp.name.toLowerCase().includes(q) || (rp.fullName || "").toLowerCase().includes(q));
    if (!hits.length) { list.innerHTML = '<p class="muted small">No matching repositories.</p>'; return; }
    hits.forEach((rp) => {
      const el = document.createElement("div");
      el.className = "repo-item";
      el.innerHTML = `<div class="ri-info"><b>${esc(rp.name)}</b> ${rp.private ? '<span class="off-tag">private</span>' : ""}<div class="muted small">${esc(rp.fullName)}${rp.language ? " · " + esc(rp.language) : ""}</div></div><button class="primary small">Deploy</button>`;
      el.querySelector("button").onclick = () => ghDeployRepo(rp);
      list.appendChild(el);
    });
  };
  draw("");
  const search = $("#repo-search");
  search.oninput = () => draw(search.value.trim().toLowerCase());
}
function ghDeployRepo(rp) {
  const dom = baseDomain ? `${rp.name}.${baseDomain}` : `${rp.name}.example.com`;
  $("#gh-body").innerHTML = `<button class="ghost small" id="gh-back">← repos</button>
    <h3 class="gh-repo-title">${esc(rp.fullName)}</h3>
    <form id="gh-deploy-form" class="form">
      <label>App name<input name="name" value="${esc(rp.name)}" pattern="[a-z0-9][a-z0-9-]*" required></label>
      <label>Domain<input name="domain" value="${esc(dom)}" required></label>
      <div class="row"><label>Port<input name="port" type="number" value="8080"></label><label>Health path<input name="health" value="/health"></label></div>
      <label>Branch<input name="branch" list="gh-branch-list" value="${esc(rp.defaultBranch || "main")}"></label>
      <datalist id="gh-branch-list"></datalist>
      <details class="adv">
        <summary>Advanced</summary>
        <div class="provision-box">
          <label class="check"><input type="checkbox" name="autoDeploy" checked> Auto-deploy on every push to the branch</label>
          <label>Only when these paths change<input name="paths" placeholder="optional, e.g. src/**, Dockerfile"></label>
        </div>
        <div class="provision-box">
          <label class="check"><input type="checkbox" name="provisionDB"> Create a Postgres database + user</label>
          <label class="check"><input type="checkbox" name="provisionRedis"> Create a scoped Redis user</label>
        </div>
      </details>
      <button type="submit" class="primary">Set up &amp; enable deploys</button>
      <div class="gh-deploy-status"></div>
      <p class="muted small">Writes the deploy workflow and secrets to the repo. The repo needs a Dockerfile. With auto-deploy on, pushing to the branch builds and deploys; turn it off to deploy only on demand. A first build starts either way.</p>
    </form>`;
  $("#gh-back").onclick = () => ghRenderRepos();
  $("#gh-deploy-form").addEventListener("submit", (e) => ghSubmitDeploy(e, rp));
  loadBranches(rp.owner, rp.name, "gh-branch-list");
}
async function ghSubmitDeploy(e, rp) {
  e.preventDefault();
  const f = e.target, g = (n) => f.elements[n];
  const st = $(".gh-deploy-status", f);
  const btn = $("button[type=submit]", f), orig = btn.textContent;
  btn.disabled = true; btn.textContent = "Setting up…";
  st.innerHTML = '<div class="loading"><span class="spinner"></span> Creating app, secrets and workflow…</div>';
  const body = {
    owner: rp.owner, repo: rp.name, name: g("name").value.trim() || rp.name,
    domain: g("domain").value.trim(), port: +g("port").value || 8080, health: g("health").value.trim() || "/health",
    branch: g("branch").value.trim() || rp.defaultBranch || "main",
    autoDeploy: g("autoDeploy").checked,
    paths: g("paths").value.split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
    provisionDB: g("provisionDB").checked, provisionRedis: g("provisionRedis").checked,
  };
  const r = await api("POST", "/api/github/deploy", body);
  btn.disabled = false; btn.textContent = orig;
  if (!r.ok) { st.innerHTML = `<p class="error">${esc((r.data && r.data.error) || "Failed")}</p>`; return; }
  const nm = (r.data && r.data.name) || body.name;
  const branch = (r.data && r.data.branch) || body.branch;
  const warns = (r.data && r.data.warnings) || [];
  if (warns.length) toast(warns.join("; "), true);
  else if (r.data && r.data.dispatched) toast(`${nm}: build started in Actions`);
  else toast(body.autoDeploy ? `${nm}: set up — push to ${branch}` : `${nm}: set up — deploy on demand`);
  closeModals();
  openDetail(nm); // go to the app page instead of leaving the modal open
}

/* ---- app list ---- */
async function loadApps() {
  const grid = $("#apps");
  if (!grid.children.length) grid.innerHTML = '<div class="loading"><span class="spinner"></span> Loading apps…</div>';
  const r = await api("GET", "/api/apps");
  if (!r.ok) { grid.innerHTML = '<div class="app-card"><span class="muted">Failed to load apps.</span></div>'; return; }
  grid.innerHTML = "";
  const apps = r.data || [];
  $("#empty").classList.toggle("hidden", apps.length > 0);
  apps.forEach((a) => grid.appendChild(appCard(a)));
}
function appCard(a) {
  const el = document.createElement("div");
  el.className = "app-card";
  el.innerHTML = `<span class="led ${a.state}" title="${a.state}"></span>
    <div class="ac-main"><h3>${esc(a.name)}</h3><span class="dom">${esc(a.domain)}</span></div>
    <div class="meta"><span class="chip">${esc(a.tag)}</span><span>${a.healthy}/${a.replicas}</span></div>`;
  el.onclick = () => openDetail(a.name);
  return el;
}

/* ---- detail page ---- */
// detailGen guards against a slow load from an earlier app clobbering a newer
// one: each openDetail bumps it, and every async loader bails if it changed
// (otherwise opening app A then B could render A's data — and A's owner/repo —
// into B's page, so "Save & redeploy" would rewrite the wrong repo).
let detailGen = 0;
async function openDetail(name) {
  const gen = ++detailGen;
  $("#detail-name").textContent = name;
  $("#detail-body").innerHTML = '<div class="loading"><span class="spinner"></span> Loading…</div>';
  show("detail");
  window.scrollTo(0, 0);
  const r = await api("GET", "/api/apps/" + encodeURIComponent(name));
  if (gen !== detailGen) return;
  if (!r.ok || !r.data || !r.data.app) { $("#detail-body").innerHTML = '<p class="muted" style="padding:1rem 0">Couldn’t load this app.</p>'; return; }
  const { app, history, db, redis } = r.data;
  $("#detail-name").textContent = app.name;
  const shortSha = (t) => (/^[0-9a-f]{7,}$/.test(t) ? t.slice(0, 10) : t);
  const hist = (history || []).slice().reverse().slice(0, 12)
    .map((h) => `<li data-sha="${esc(h.tag)}">
        <span class="${h.status === "success" ? "ok" : "fail"}">${h.status === "success" ? "✓" : "✗"}</span>
        <code class="h-sha" title="${esc(h.tag)}">${esc(shortSha(h.tag))}</code>
        <span class="h-msg muted"></span>
        <span class="muted h-time">${new Date(h.time).toLocaleString()}</span>
        <button class="ghost small h-deploy">Deploy this</button>
      </li>`)
    .join("") || '<li class="muted">no deployments yet</li>';
  const dbBadge = db ? '<span class="badge up">provisioned</span>' : '<span class="badge down">not set up</span>';
  const rdBadge = redis ? '<span class="badge up">scoped user</span>' : '<span class="badge down">not set up</span>';

  $("#detail-body").innerHTML = `
    <div class="detail-head">
      <div>
        <div class="sub"><span class="badge ${app.state}">${app.state}</span> ${esc(app.image)}:${esc(app.tag)}</div>
        <a class="dom-link" href="https://${esc(app.domain)}" target="_blank" rel="noopener">${esc(app.domain)} ↗</a>
        ${baseDomain ? `<a class="logs-link" href="https://tail.${esc(baseDomain)}/" target="_blank" rel="noopener" title="Open Dozzle to view this app's container logs">logs ↗</a>` : ""}
      </div>
      <div class="stat-row">
        <div class="stat"><b>${app.healthy}/${app.replicas}</b><span>healthy</span></div>
        <div class="stat"><b>${app.running}</b><span>running</span></div>
      </div>
    </div>
    <div class="tabs" id="detail-tabs">
      <button class="tab active" data-tab="deploy">Deploy</button>
      <button class="tab" data-tab="settings">Settings</button>
      <button class="tab" data-tab="env">Environment</button>
      <button class="tab" data-tab="data">Data</button>
      <button class="tab" data-tab="history">History</button>
    </div>
    <div class="tab-body">
      <section class="tab-panel active" data-panel="deploy">
        <div class="card sect">
          <h4>Deploy</h4>
          <div class="inline"><input id="deploy-tag" placeholder="tag — empty = latest build"><button class="primary" id="do-deploy">Deploy</button><button id="do-rollback">Rollback</button></div>
          <div class="inline" style="margin-top:.55rem"><button id="do-restart">Restart</button><button id="do-stop">Stop</button><span class="muted small">restart = recreate at current tag (applies .env changes) · stop = down (keeps files)</span></div>
          <pre id="op-log" class="op-log hidden"></pre>
        </div>
        <div class="card sect">
          <h4>Scale</h4>
          <div class="inline"><input id="scale-n" type="number" min="1" value="${app.replicas}" style="max-width:110px"><button id="do-scale">Scale</button></div>
        </div>
      </section>
      <section class="tab-panel" data-panel="settings">
        <div class="card sect">
          <h4>Settings</h4>
          <label class="fld">Image<input id="cfg-image" value="${esc(app.image)}"></label>
          <label class="fld">Domain<input id="cfg-domain" value="${esc(app.domain)}"></label>
          <div class="fld-row">
            <label class="fld">Port<input id="cfg-port" type="number" value="${app.port}"></label>
            <label class="fld">Health path<input id="cfg-health" value="${esc(app.health)}"></label>
          </div>
          <div class="inline" style="margin-top:.6rem"><button class="primary" id="cfg-save">Save settings</button><span class="muted small">deploy to apply</span></div>
        </div>
        <div class="card sect" id="deploy-settings-card" hidden>
          <h4>Deploy settings</h4>
          <div id="ds-body"><span class="muted small">Loading…</span></div>
        </div>
        <div class="card sect danger-card">
          <h4>Danger zone</h4>
          <p class="muted small" style="margin:.2rem 0 .7rem">Deletes apps/${esc(app.name)} and stops its containers. To only stop it (keeping files), use Stop above.</p>
          <button class="danger" id="do-remove">Remove app</button>
        </div>
      </section>
      <section class="tab-panel" data-panel="env">
        <div class="card sect">
          <h4>Environment</h4>
          <div id="env-list"></div>
          <button id="env-add" class="ghost">+ Add variable</button>
          <div class="inline" style="margin-top:.6rem"><button class="primary" id="env-save">Save env</button><span class="muted small">applied on next deploy</span></div>
        </div>
      </section>
      <section class="tab-panel" data-panel="data">
        <div class="card sect">
          <h4>Data</h4>
          <div class="data-row">Postgres ${dbBadge} <button class="ghost small" id="prov-db">${db ? "Reset" : "Create DB + user"}</button></div>
          <div class="data-row">Redis ${rdBadge} <button class="ghost small" id="prov-redis">${redis ? "Reset" : "Create scoped user"}</button></div>
          <p class="muted small">Credentials are written to the app's .env; apply with a deploy.</p>
        </div>
      </section>
      <section class="tab-panel" data-panel="history">
        <div class="card sect">
          <h4>History</h4>
          <ul class="hist">${hist}</ul>
        </div>
      </section>
    </div>`;

  const switchTab = (tab) => {
    $("#detail-tabs").querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x.dataset.tab === tab));
    $(".tab-body").querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.dataset.panel === tab));
  };
  $("#detail-tabs").querySelectorAll(".tab").forEach((t) => { t.onclick = () => switchTab(t.dataset.tab); });

  // History: "Deploy this" reuses the Deploy card (fills the tag, switches tab,
  // triggers the same streamed deploy).
  $(".hist").querySelectorAll("li[data-sha] .h-deploy").forEach((btn) => {
    btn.onclick = () => {
      $("#deploy-tag").value = btn.closest("li").dataset.sha;
      switchTab("deploy");
      $("#do-deploy").click();
    };
  });

  $("#do-deploy").onclick = () => actStream(name, "deploy", { tag: $("#deploy-tag").value.trim() }, "#do-deploy", "Deploying…");
  $("#do-rollback").onclick = () => actStream(name, "rollback", {}, "#do-rollback", "Rolling back…");
  $("#do-restart").onclick = () => actStream(name, "restart", {}, "#do-restart", "Restarting…");
  $("#do-stop").onclick = () => act(name, "stop", {}, "#do-stop", "Stopping…");
  $("#do-scale").onclick = () => act(name, "scale", { replicas: +$("#scale-n").value }, "#do-scale", "Scaling…");
  $("#cfg-save").onclick = () => saveConfig(name);
  $("#prov-db").onclick = () => provision(name, { db: true }, "#prov-db");
  $("#prov-redis").onclick = () => provision(name, { redis: true }, "#prov-redis");
  $("#do-remove").onclick = () => removeApp(name);
  $("#env-add").onclick = () => addEnvRow("", "");
  $("#env-save").onclick = () => saveEnv(name);
  loadEnv(name, gen);
  loadDeploySettings(name, app, gen);
  loadCommitMessages(name, gen);
}

// loadCommitMessages fills each history row with its commit's subject line (full
// message in the tooltip). Best-effort: only GitHub-backed apps return anything.
async function loadCommitMessages(name, gen) {
  const r = await api("GET", `/api/apps/${encodeURIComponent(name)}/commits`);
  if (gen !== detailGen || !r.ok || !r.data) return;
  $(".hist").querySelectorAll("li[data-sha]").forEach((li) => {
    const full = r.data[li.dataset.sha];
    if (!full) return;
    const span = li.querySelector(".h-msg");
    span.textContent = full.split("\n")[0];
    span.title = full;
  });
}

// loadDeploySettings shows the GitHub deploy trigger controls, but only for apps
// set up via "Deploy from GitHub" (their repo has a caller workflow to edit).
async function loadDeploySettings(name, app, gen) {
  const r = await api("GET", `/api/apps/${encodeURIComponent(name)}/deploy-settings`);
  if (gen !== detailGen) return;
  const card = $("#deploy-settings-card");
  if (!r.ok || !r.data || !r.data.available) { card.hidden = true; return; }
  const d = r.data;
  card.hidden = false;
  $("#ds-body").innerHTML = `
    <label class="fld">Branch<input id="ds-branch" list="ds-branch-list" value="${esc(d.branch || "")}"></label>
    <datalist id="ds-branch-list"></datalist>
    <label class="check" style="margin:.55rem 0"><input type="checkbox" id="ds-auto" ${d.autoDeploy ? "checked" : ""}> Auto-deploy on every push</label>
    <label class="fld">Only when these paths change<input id="ds-paths" value="${esc((d.paths || []).join(", "))}" placeholder="optional, e.g. src/**, Dockerfile"></label>
    <div class="inline" style="margin-top:.6rem"><button class="primary" id="ds-save">Save &amp; redeploy</button><span class="muted small">rewrites ${esc(d.owner)}/${esc(d.repo)}</span></div>`;
  $("#ds-save").onclick = () => saveDeploySettings(name, app, d);
  loadBranches(d.owner, d.repo, "ds-branch-list");
}

// loadBranches fills a <datalist> with a repo's branches for type-ahead. The
// input stays free-text, so a SHA or an unlisted ref still works.
async function loadBranches(owner, repo, listId) {
  const r = await api("GET", `/api/github/branches?owner=${encodeURIComponent(owner)}&repo=${encodeURIComponent(repo)}`);
  const dl = document.getElementById(listId);
  if (!dl || !r.ok || !Array.isArray(r.data)) return;
  dl.innerHTML = r.data.map((b) => `<option value="${esc(b)}"></option>`).join("");
}

async function saveDeploySettings(name, app, d) {
  const btn = $("#ds-save"), orig = btn.textContent;
  btn.disabled = true; btn.textContent = "Saving…";
  const body = {
    owner: d.owner, repo: d.repo, name,
    domain: app.domain, port: app.port, health: app.health,
    branch: $("#ds-branch").value.trim() || d.branch,
    autoDeploy: $("#ds-auto").checked,
    paths: $("#ds-paths").value.split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
  };
  const r = await api("POST", "/api/github/deploy", body);
  btn.disabled = false; btn.textContent = orig;
  if (!r.ok) { toast((r.data && r.data.error) || "Failed to save", true); return; }
  const warns = (r.data && r.data.warnings) || [];
  if (warns.length) toast(warns.join("; "), true);
  else toast(r.data && r.data.dispatched ? "Saved — build started in Actions" : "Saved");
}

async function act(name, action, body, btnSel, busy) {
  const btn = $(btnSel), orig = btn.textContent;
  btn.disabled = true; btn.textContent = busy;
  const r = await api("POST", `/api/apps/${encodeURIComponent(name)}/${action}`, body);
  btn.disabled = false; btn.textContent = orig;
  if (r.ok) { toast(`${action} succeeded`); openDetail(name); }
  else { toast((r.data && r.data.error) || `${action} failed`, true); }
}

// actStream streams a long operation's output (deploy/rollback/start) live into
// the op-log box instead of leaving the request pending with no feedback.
async function actStream(name, action, body, btnSel, busy) {
  const btn = $(btnSel), orig = btn.textContent;
  btn.disabled = true; btn.textContent = busy;
  const log = $("#op-log");
  if (log) { log.textContent = ""; log.classList.remove("hidden"); }
  let ok = false;
  try {
    const res = await fetch(`/api/apps/${encodeURIComponent(name)}/${action}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}), credentials: "same-origin",
    });
    const reader = res.body.getReader(), dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (log) { log.textContent += dec.decode(value, { stream: true }); log.scrollTop = log.scrollHeight; }
    }
    ok = !!log && log.textContent.includes("✔ done");
  } catch { /* network error — reported below */ }
  btn.disabled = false; btn.textContent = orig;
  toast(ok ? `${action} succeeded` : `${action} failed — see the log`, !ok);
  loadApps();
}

async function saveConfig(name) {
  const btn = $("#cfg-save"), orig = btn.textContent;
  btn.disabled = true; btn.textContent = "Saving…";
  const body = {
    image: $("#cfg-image").value.trim(), domain: $("#cfg-domain").value.trim(),
    port: +$("#cfg-port").value, health: $("#cfg-health").value.trim(),
  };
  const r = await api("PUT", `/api/apps/${encodeURIComponent(name)}/config`, body);
  btn.disabled = false; btn.textContent = orig;
  if (r.ok) { toast("Settings saved — deploy to apply"); openDetail(name); }
  else { toast((r.data && r.data.error) || "Save failed", true); }
}

async function provision(name, body, btnSel) {
  const btn = $(btnSel), orig = btn.textContent;
  btn.disabled = true; btn.textContent = "Working…";
  const r = await api("POST", `/api/apps/${encodeURIComponent(name)}/provision`, body);
  btn.disabled = false; btn.textContent = orig;
  const warns = (r.data && r.data.warnings) || [];
  if (r.ok && !warns.length) { toast("Provisioned — deploy to apply"); openDetail(name); }
  else { toast(warns.join("; ") || "Provision failed", true); }
}

/* ---- env editor ---- */
let envRemoved = new Set(), envOrig = {};
async function loadEnv(name, gen) {
  envRemoved = new Set(); envOrig = {};
  const r = await api("GET", `/api/apps/${encodeURIComponent(name)}/env`);
  if (gen !== undefined && gen !== detailGen) return;
  $("#env-list").innerHTML = "";
  (r.data || []).forEach((kv) => { envOrig[kv.key] = kv.value; addEnvRow(kv.key, kv.value); });
}
function addEnvRow(k, v) {
  const row = document.createElement("div");
  row.className = "env-row";
  row.innerHTML = `<input class="k" placeholder="KEY" value="${esc(k)}"><input class="v" placeholder="value" value="${esc(v)}"><button class="ghost" title="remove">✕</button>`;
  row.querySelector("button").onclick = () => {
    const key = row.querySelector(".k").value.trim();
    if (key && envOrig[key] !== undefined) envRemoved.add(key);
    row.remove();
  };
  $("#env-list").appendChild(row);
}
async function saveEnv(name) {
  const set = {};
  $$("#env-list .env-row").forEach((row) => {
    const k = row.querySelector(".k").value.trim();
    if (k) { set[k] = row.querySelector(".v").value; envRemoved.delete(k); }
  });
  const r = await api("PUT", `/api/apps/${encodeURIComponent(name)}/env`, { set, unset: [...envRemoved] });
  if (r.ok) { toast("Environment saved"); loadEnv(name); }
  else { toast((r.data && r.data.error) || "Env save failed", true); }
}

async function removeApp(name) {
  if (!confirm(`Remove ${name}? Its containers stop and apps/${name} is deleted.\nThe Postgres database and pushed images are left intact.`)) return;
  const r = await api("DELETE", `/api/apps/${encodeURIComponent(name)}?keepFiles=false`);
  if (r.ok) { toast(`${name} removed`); toDashboard(); }
  else { toast((r.data && r.data.error) || "Remove failed", true); }
}

/* ---- create ---- */
$("#new-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, g = (n) => f.elements[n];
  $(".new-error", f).textContent = "";
  const btn = $('button[type=submit]', f), orig = btn.textContent;
  btn.disabled = true; btn.textContent = "Creating…";
  const body = {
    name: g("name").value.trim(), image: g("image").value.trim(), domain: g("domain").value.trim(),
    port: +g("port").value || 8080, health: g("health").value.trim() || "/health",
    provisionDB: g("provisionDB").checked, provisionRedis: g("provisionRedis").checked,
  };
  const r = await api("POST", "/api/apps", body);
  btn.disabled = false; btn.textContent = orig;
  if (r.ok) {
    const o = r.data || {};
    if (o.Warnings && o.Warnings.length) toast(o.Warnings.join("; "), true);
    else toast("App created");
    f.reset(); closeModals(); loadApps();
  } else { $(".new-error", f).textContent = (r.data && r.data.error) || "Create failed"; }
});

initTheme();
init();
