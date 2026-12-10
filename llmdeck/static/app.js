"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const state = { meta: null, recipes: [], schedules: [], hosts: [], weights: [], busy: new Map(), tab: "recipes", blur: true, schedPaused: false };
try { state.blur = localStorage.getItem("llm.blur") !== "0"; } catch { /* storage unavailable */ }
const STATUS_LABEL = { ready: "Ready", loading: "Loading model", starting: "Starting", stopped: "Stopped", failed: "Failed", offline: "Host offline" };
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: opts.body ? { "Content-Type": "application/json" } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401 && path !== "/api/auth/login") {
    location.replace("/login");
    throw Object.assign(new Error("Login required"), { status: 401 });
  }
  if (res.status === 204) return null;
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* plain text */ }
  if (!res.ok) {
    let msg = (data?.detail ?? data) || res.statusText || `HTTP ${res.status}`;  // empty body → still a message
    if (Array.isArray(msg)) msg = msg.map((e) => `${(e.loc || []).slice(1).join(".")}: ${e.msg}`).join("\n");
    throw Object.assign(new Error(msg), { status: res.status });
  }
  return data;
}

function toast(msg, kind = "", action = null) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = msg;
  if (action) {
    const b = document.createElement("button");
    b.className = "toast-act";
    b.textContent = action.label;
    b.addEventListener("click", () => { el.remove(); action.fn(); });
    el.appendChild(b);
  }
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), kind === "bad" || action ? 9000 : 4500);
}

// One submit at a time per form: a double click must not create two schedules or two transfer jobs.
// The button stays disabled until the async handler settles (success closes the dialog, errors show
// inside it); the label is restored either way.
function oneSubmit(form, handler) {
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const btn = ev.submitter || form.querySelector('[type="submit"]');
    if (btn?.disabled) return;
    if (btn) btn.disabled = true;
    try { await handler(ev); } finally { if (btn) btn.disabled = false; }
  });
}

function fmtTime(iso) {
  if (!iso) return "–";
  const d = new Date(iso);
  return isNaN(d) ? iso : fmtHub(d, { dateStyle: "medium", timeStyle: "short" });
}
// Times are shown in the hub's zone (README: "all schedule times are in the hub's time zone"); the
// offset comes from /api/meta. Without a parseable offset, fall back to the browser's zone.
function fmtHub(d, opts) {
  const off = hubOffsetMinutes();
  if (off == null) return d.toLocaleString(undefined, opts);
  return new Date(d.getTime() + off * 60000).toLocaleString(undefined, { ...opts, timeZone: "UTC" });
}

/* ---------------- tabs ---------------- */

const TAB_TITLES = { recipes: "Recipes", live: "Live", benchmarks: "Benchmarks", schedules: "Schedules", activity: "Activity",
                     hosts: "Hosts", images: "Images", models: "Weights", users: "Users" };

function setNav(open) {
  $("#sidebar").classList.toggle("open", open);
  $("#nav-scrim").classList.toggle("hidden", !open);
  $("#btn-nav").setAttribute("aria-expanded", String(open));
}
function closeNav() { setNav(false); }

$$(".tab").forEach((btn) => btn.addEventListener("click", () => {
  state.tab = btn.dataset.tab;
  $$(".tab").forEach((b) => b.classList.toggle("active", b === btn));
  $$(".panel").forEach((p) => p.classList.toggle("hidden", p.id !== `tab-${state.tab}`));
  $("#section-title").textContent = TAB_TITLES[state.tab] ?? "";
  // Rack nav scrolls horizontally on narrow screens: keep the active module in view.
  btn.scrollIntoView({ block: "nearest", inline: "nearest" });
  closeNav();
  if (state.tab === "live") { renderLiveModels(); renderLiveCards(); }
  if (state.tab === "benchmarks") loadBenchmarks();
  if (state.tab === "schedules") loadSchedules();
  if (state.tab === "activity") loadEvents();
  if (state.tab === "hosts") renderHosts();
  if (state.tab === "images") loadImages();
  if (state.tab === "models") loadWeights();
  if (state.tab === "users") loadUsers();
}));

$("#btn-nav").addEventListener("click", () => setNav(!$("#sidebar").classList.contains("open")));
$("#btn-nav-close").addEventListener("click", closeNav);
$("#nav-scrim").addEventListener("click", closeNav);
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeNav(); });
window.addEventListener("resize", () => { if (window.innerWidth > 900) closeNav(); });

// Dialogs with unsaved edits ask before discarding them (Esc, × and Cancel). Programmatic closes
// after a successful save are not guarded. "dirty" is set by user input only, cleared on close.
$$("dialog form").forEach((form) => {
  form.addEventListener("input", () => { form.dataset.dirty = "1"; });
});
$$("dialog").forEach((dlg) => {
  dlg.addEventListener("close", () => { const f = dlg.querySelector("form"); if (f) delete f.dataset.dirty; });
  dlg.addEventListener("cancel", (ev) => {  // Esc
    if (dlg.querySelector("form")?.dataset.dirty && !confirm("Discard unsaved changes?")) ev.preventDefault();
  });
});
$$("[data-close]").forEach((b) => b.addEventListener("click", () => {
  const dlg = b.closest("dialog");
  if (dlg.querySelector("form")?.dataset.dirty && !confirm("Discard unsaved changes?")) return;
  dlg.close();
}));

/* ---------------- hosts ---------------- */

const multiHost = () => state.hosts.length > 1;
const hostById = (id) => state.hosts.find((h) => h.id === Number(id));
const hostName = (id) => hostById(id)?.name ?? `#${id}`;
const hostPlatform = (id) => hostById(id)?.info?.platform ?? "";
const PLATFORM = { darwin: "macOS", linux: "Linux" };

function memText(m) { return `${m.used_gb} / ${m.total_gb} GB`; }

/* Blur a host name / IP when the "Blur" toggle in the top bar is on, for screenshots and screen
 * shares. Nothing of the real name is shown: each name becomes a stable alias such as "host-3f2a"
 * (an IPv4 address "ip-…"), so different machines still look different. Only display strings are
 * masked; the underlying values stay untouched. */
function aliasHash(s) {
  let h = 0x811c9dc5;  // FNV-1a
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0").slice(0, 4);
}
function maskAddr(name) {
  const s = String(name ?? "").trim();
  if (!s) return "–";
  if (!state.blur) return s;
  if (s === "localhost" || s === "127.0.0.1" || s === "::1") return s;
  // IPv4, IPv6 (incl. IPv4-mapped ::ffff:a.b.c.d) and MAC-like hex tokens all become "ip-…".
  const isIP = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(s) || (s.includes(":") && /^[0-9a-fA-F:.]+$/.test(s));
  return `${isIP ? "ip" : "host"}-${aliasHash(s.toLowerCase())}`;
}
function maskUrl(url) {
  if (!url) return "–";
  if (!state.blur) return url;
  try {
    const u = new URL(url);
    const host = maskAddr(u.hostname);
    return u.port ? `${host}:${u.port}` : host;
  } catch {
    return maskAddr(url);
  }
}
// Full endpoint URL (http://host:port/v1) with only the host part masked, so it stays recognisable.
function maskEndpoint(urlStr) {
  if (!state.blur) return urlStr;
  try {
    const u = new URL(urlStr);
    return urlStr.replace(`//${u.hostname}`, `//${maskAddr(u.hostname)}`);
  } catch {
    return maskAddr(urlStr);
  }
}
// Mask a host's own name (from its URL) and any IPv4 address inside free text such as an error message.
function blurHostText(text, url) {
  let str = String(text ?? "");
  if (!state.blur) return str;
  try { const h = new URL(url).hostname; if (h) str = str.split(h).join(maskAddr(h)); } catch { /* no URL */ }
  return blurText(blurHostNames(str));
}
// Replace every known host name (dashboard name and machine name) inside free text, e.g. in an error
// such as "Host 'LocalPC' is not reachable" – longest first, so "pc-2" is not cut by "pc".
function blurHostNames(str) {
  const names = [...new Set((state.hosts || []).flatMap((h) => [h.name, h.info?.hostname]).filter((n) => n && n.length > 1))]
    .sort((a, b) => b.length - a.length);
  for (const n of names) str = str.split(n).join(maskAddr(n));
  return str;
}
// Mask bare IP addresses (IPv4 and IPv6) inside free text (e.g. activity log messages).
function blurText(s) {
  const str = String(s ?? "");
  if (!state.blur) return str;
  return str
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, (m) => maskAddr(m))
    .replace(/(?:[0-9a-fA-F]{0,4}:){2,}[0-9a-fA-F]{0,4}(?:\.\d{1,3}){0,3}/g, (m) => {
      // A hex-colon token is only masked when it looks like an address: "::" compression, four or
      // more groups, or letters in three groups (MAC-like). Clock times such as 12:34:56 stay.
      const groups = m.split(":").length;
      return m.includes("::") || groups >= 4 || (groups === 3 && /[a-fA-F]/.test(m)) ? maskAddr(m) : m;
    });
}
function memPct(m) { return m.total_gb ? (m.used_gb / m.total_gb) * 100 : 0; }
// CPU temperature (°C) from a host's readings; null when the machine reports none (e.g. macOS, older agents).
const cpuTemp = (h) => h.system?.cpu?.temperature ?? null;
function tempHtml(t) {
  return `<span class="temp ${t >= 90 ? "crit" : t >= 85 ? "warn" : ""}" title="CPU temperature">CPU ${t}°C</span>`;
}
/* Host meters: one bar per reading, 0-100 (% or °C). Temperatures turn yellow / red at the same
   thresholds as the health findings (85 / 90 °C), memory at 75 / 90 % used; GPU load is never "bad". */
const TEMP_WARN = 85, TEMP_CRIT = 90;
function meterRow(label, pct, value, cls = "", title = "", mark = null) {
  const p = Math.max(0, Math.min(100, pct));
  return `<div class="meter" title="${esc(title || `${label}: ${value}`)}">
      <span class="meter-label">${label}</span>
      <span class="meter-bar"><span class="meter-fill ${cls}" style="width:${p.toFixed(1)}%"></span>${mark != null ? `<i class="meter-mark" style="left:${mark}%"></i>` : ""}</span>
      <span class="meter-value ${cls}">${value}</span>
    </div>`;
}
const tempClass = (t) => t >= TEMP_CRIT ? "crit" : t >= TEMP_WARN ? "warn" : "";
function hostMetersHtml(h) {
  const m = h.system?.memory;
  if (!m) return "";
  const gpus = (h.system.gpus || []).filter((g) => g);
  const util = gpus.map((g) => g.utilization).filter((v) => typeof v === "number");
  const temps = gpus.map((g) => g.temperature).filter((v) => typeof v === "number");
  const many = gpus.length > 1 ? ` ×${gpus.length}` : "";
  const pct = memPct(m);
  const rows = [meterRow("Memory", pct, `${Math.round(pct)}%`, pct > 90 ? "crit" : pct > 75 ? "warn" : "",
    `Memory: ${memText(m)} used, ${m.available_gb} GB free`), `<small class="meter-sub">${esc(memText(m))} · ${m.available_gb} GB free</small>`];
  if (util.length) {
    const u = util.reduce((a, b) => a + b, 0) / util.length;
    rows.push(meterRow(`GPU${many}`, u, `${Math.round(u)}%`, "load", `GPU load${many ? " (average)" : ""}: ${util.map((v) => `${v}%`).join(", ")}`));
  }
  if (temps.length) {
    const t = Math.max(...temps);
    rows.push(meterRow("GPU °C", t, `${Math.round(t)}°`, tempClass(t),
      `GPU temperature${many ? " (hottest)" : ""}: ${temps.map((v) => `${v} °C`).join(", ")} · warning from ${TEMP_WARN} °C`, TEMP_WARN));
  }
  const c = cpuTemp(h);
  if (c != null) rows.push(meterRow("CPU °C", c, `${Math.round(c)}°`, tempClass(c), `CPU temperature: ${c} °C · warning from ${TEMP_WARN} °C`, TEMP_WARN));
  return `<div class="topo-meters">${rows.join("")}</div>`;
}

function barClass(pct) { return "bar-fill" + (pct > 90 ? " crit" : pct > 75 ? " warn" : ""); }

// Address of a model endpoint: the host's own name for remote hosts, else the one in the address bar.
function endpointHost(hostId) {
  const h = hostById(hostId);
  if (h?.url) { try { return new URL(h.url).hostname; } catch { /* fall through */ } }
  return location.hostname;
}

let hostsSeq = 0;
async function loadHosts() {
  const seq = ++hostsSeq;
  try {
    const [hosts, joins] = await Promise.all([api("/api/hosts"), api("/api/join-requests").catch(() => state.joins ?? [])]);
    if (seq !== hostsSeq) return;  // stale answer: a newer load won
    state.hosts = hosts; state.joins = joins;
    pollOk();
  } catch { pollFailed(); return; }
  renderHostsStrip();
  renderHostStrip();
  renderHostOptions();
  renderJoinRequests();
  if (state.tab === "hosts") renderHosts();
}

/* ---------------- live playground ---------------- */

const LIVE_EXAMPLES = [
  "Explain quantum entanglement in one paragraph.",
  "Write a haiku about a GPU.",
  "What is the capital of France?",
  "List three uses of a local LLM, briefly.",
];
const live = { rows: [], running: false, controller: null, history: [], selected: "", showThinking: false };

const LIVE_MODELS = () => state.recipes.filter((r) => kindOf(r) === "model" && r.status === "ready");

function renderLiveModels() {
  const sel = $("#live-model");
  const models = LIVE_MODELS();
  const cur = live.selected || sel.value;
  sel.innerHTML = models.length
    ? models.map((r) => `<option value="${r.id}">${esc(recipeTitle(r))}${engineOf(r) ? ` · ${esc(engineOf(r))}` : ""}</option>`).join("")
    : `<option value="">No running model — start one on the Recipes tab</option>`;
  if (cur && models.some((r) => String(r.id) === cur)) sel.value = cur;
  live.selected = sel.value;
  const chosen = models.find((r) => String(r.id) === sel.value);
  $("#live-endpoint").textContent = chosen ? maskEndpoint(`${endpointUrl(chosen)}`) : "–";
  $("#live-maxtokens").disabled = !chosen;
  $("#live-agents").disabled = !chosen;
  $("#btn-live-run").disabled = !chosen || live.running;
}

function liveRow(row) {
  const n = row.index + 1;
  const tps = row.tps != null ? Number(row.tps).toFixed(1) : (row.finished ? "–" : "…");
  const state = row.error ? "error" : row.finished ? "done" : "live";
  const ttft = row.ttft != null ? `${Number(row.ttft).toFixed(2)}s` : "…";
  const ptok = row.prompt_tokens != null ? `${row.prompt_estimated ? "~" : ""}${row.prompt_tokens}` : "…";
  return `<article class="live-card ${state}" data-live-row="${row.index}">
    <div class="live-card-head"><span class="live-card-num mono">AGENT ${String(n).padStart(3, "0")}</span>
      <span class="live-card-speed mono">${tps}<small> tok/s</small></span></div>
    <div class="live-prompt" title="${esc(row.prompt)}">${esc(row.prompt)}</div>
    ${live.showThinking && row.reasoning ? `<pre class="live-thinking" title="The model's reasoning tokens (not part of the answer)">${esc(row.reasoning)}</pre>` : ""}
    <pre class="live-output">${esc(row.output || (row.error || (live.showThinking && row.reasoning) ? "" : "…"))}${row.error ? `\n<span class="live-error">${esc(row.error)}</span>` : ""}</pre>
    <div class="live-card-foot mono"><span>${row.tokens || 0} tok</span><span>TTFT ${ttft}</span><span>prefill ${ptok} tok</span><span>${row.elapsed || 0}s</span></div>
  </article>`;
}

function renderLiveCards() {
  $("#live-empty").classList.toggle("hidden", live.rows.length > 0);
  $("#live-cards").innerHTML = live.rows.map(liveRow).join("");
}

function smoothPath(values) {
  // Catmull-Rom points -> cubic Bézier: a smooth curve instead of a jagged polyline.
  const n = values.length;
  if (!n) return "";
  const max = Math.max(1, ...values);
  const pts = values.map((v, i) => [i * 300 / Math.max(1, n - 1), 56 - (v / max) * 50]);
  if (n === 1) return `M ${pts[0][0]} ${pts[0][1]} L 300 ${pts[0][1]}`;
  let d = `M ${pts[0][0]} ${pts[0][1]}`;
  for (let i = 0; i < n - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(n - 1, i + 2)];
    d += ` C ${p1[0] + (p2[0] - p0[0]) / 6} ${p1[1] + (p2[1] - p0[1]) / 6},`
       + ` ${p2[0] - (p3[0] - p1[0]) / 6} ${p2[1] - (p3[1] - p1[1]) / 6}, ${p2[0]} ${p2[1]}`;
  }
  return d;
}

function updateLiveSummary(data) {
  const tps = data.total_tps ?? 0;
  // EMA on the client too: the big number glides rather than jumping between samples.
  live.displayTps = live.displayTps == null ? tps : live.displayTps + 0.4 * (tps - live.displayTps);
  $("#live-total-tps").textContent = Number(live.displayTps).toFixed(1);
  $("#live-total-tokens").textContent = data.tokens ?? 0;
  $("#live-elapsed").textContent = `${Number(data.elapsed || 0).toFixed(1)} s`;
  $("#live-ttft").textContent = data.ttft != null ? `${Number(data.ttft).toFixed(2)} s` : "–";
  $("#live-prefill").textContent = data.prefill_tps != null
    ? `${data.prompt_estimated ? "~" : ""}${Number(data.prefill_tps).toFixed(1)}` : "–";
  const speeds = (data.prompts || []).map((p) => p.tps).filter((v) => v != null);
  $("#live-per-agent").textContent = speeds.length
    ? `${(speeds.reduce((a, b) => a + b, 0) / speeds.length).toFixed(1)} tok/s`
    : "–";
  $("#live-running").textContent = `${(data.prompts || []).filter((p) => !p.finished).length} / ${live.rows.length}`;
  const hist = live.history;
  const d = smoothPath(hist);
  $("#live-spark-line").setAttribute("d", d);
  $("#live-spark-area").setAttribute("d", d ? `${d} L 300 60 L 0 60 Z` : "");
}

function setLiveRunning(on) {
  live.running = on;
  $("#btn-live-run").disabled = on || !LIVE_MODELS().length;
  $("#btn-live-stop").classList.toggle("hidden", !on);
  $("#live-capture").classList.toggle("hidden", !on);
  $("#live-status").textContent = on ? "Running…" : "";
}

function stopLive() {
  if (live.controller) { live.controller.abort(); live.controller = null; }
  setLiveRunning(false);
  $("#live-status").textContent = "Stopped";
}

async function runLive() {
  const chosen = LIVE_MODELS().find((r) => String(r.id) === live.selected);
  if (!chosen) { toast("Start a model first", "bad"); return; }
  const prompt = $("#live-prompts").value.trim();
  if (!prompt) { toast("Enter a prompt", "bad"); return; }
  const agents = Math.max(1, Math.min(128, Number($("#live-agents").value) || 8));
  const maxTokens = Math.max(1, Math.min(32768, Number($("#live-maxtokens").value) || 256));
  const prompts = Array.from({ length: agents }, () => prompt);  // same prompt for every agent
  live.rows = prompts.map((p, index) => ({ index, prompt: p, output: "", tokens: 0, tps: null, finished: false, error: null, elapsed: 0 }));
  live.history = [];
  live.displayTps = null;
  renderLiveCards();
  updateLiveSummary({ prompts: live.rows, tokens: 0, total_tps: 0, elapsed: 0, ttft: null, prefill_tps: null });
  setLiveRunning(true);
  live.controller = new AbortController();
  try {
    const res = await fetch("/api/live/run", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipe_id: chosen.id, model: servedName(chosen) || chosen.model || chosen.name,
                             prompts, max_tokens: maxTokens }),
      signal: live.controller.signal,
    });
    if (!res.ok || !res.body) {
      let msg = ""; try { msg = (await res.json()).detail ?? ""; } catch { /* plain */ }
      throw new Error(msg || `HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "", failed = false, gotDone = false;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let at;
      while ((at = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, at); buf = buf.slice(at + 2);
        let event = "message", data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data += line.slice(5).trim();
        }
        if (!data) continue;
        let payload; try { payload = JSON.parse(data); } catch { continue; }
        if (event === "error") { failed = true; toast(payload.message || "Run failed", "bad"); continue; }
        if (event === "progress" || event === "done") {
          if (event === "done") gotDone = true;
          live.rows = payload.prompts || live.rows;
          renderLiveCards();
          updateLiveSummary(payload);
          if (event === "progress") {
            live.history.push(payload.total_tps || 0);
            if (live.history.length > 200) live.history.shift();
          }
        }
      }
    }
    $("#live-status").textContent = failed && !gotDone ? "Failed" : "Finished";
  } catch (e) {
    if (e.name !== "AbortError") { toast(`Live run failed: ${e.message}`, "bad"); $("#live-status").textContent = "Failed"; }
  } finally {
    live.controller = null;
    const finalStatus = $("#live-status").textContent;
    setLiveRunning(false);
    $("#live-status").textContent = finalStatus;  // keep "Finished" / "Failed" visible after the run
  }
}

$("#live-model").addEventListener("change", (ev) => { live.selected = ev.target.value; renderLiveModels(); });
$("#btn-live-run").addEventListener("click", runLive);
$("#btn-live-stop").addEventListener("click", stopLive);
$("#btn-live-example").addEventListener("click", () => { $("#live-prompts").value = LIVE_EXAMPLES[0]; });
$("#btn-live-thinking").addEventListener("click", () => {
  live.showThinking = !live.showThinking;
  const b = $("#btn-live-thinking");
  b.textContent = live.showThinking ? "💭 Thinking: on" : "💭 Thinking: off";
  b.setAttribute("aria-pressed", String(live.showThinking));
  renderLiveCards();
});

/* Machines asking to be added (DGXM_HUB_URL on that machine): approve only if the codes match. */
function renderJoinRequests() {
  const pending = (state.joins || []).filter((r) => r.state === "pending");
  const rejected = (state.joins || []).filter((r) => r.state === "rejected");
  $("#join-count").textContent = pending.length || "";
  $("#join-count").classList.toggle("hidden", !pending.length);
  const box = $("#join-requests");
  box.classList.toggle("hidden", !pending.length && !rejected.length);
  if (!pending.length && !rejected.length) { box.innerHTML = ""; return; }
  const info = (r) => [r.info?.platform && (PLATFORM[r.info.platform] ?? r.info.platform), r.info?.machine, r.info?.version && `v${r.info.version}`].filter(Boolean).join(" · ");
  box.innerHTML = `<h3>🔔 Asking to be added</h3>
    <p class="hint">Approve a machine only if <b>it shows the same code</b> – in its installer output, its log
      (<code>journalctl -u llmdeck</code>) or its start page. Another machine using the same name has another code.</p>
    ${pending.map((r) => `<div class="join-row" data-join="${r.id}">
      <div><b>${esc(maskAddr(r.name))}</b> ${transportBadge(r)}<br><small class="muted">${esc(maskUrl(r.url))} · from ${esc(blurText(r.ip))}${info(r) ? ` · ${esc(info(r))}` : ""}<br>asked ${esc(fmtTime(r.created_at))}</small></div>
      <div class="join-code mono" title="Compare with the code the machine shows">${esc(r.code)}</div>
      <div class="join-actions"><button class="btn small primary" data-join-act="approve">Codes match – add</button>
        <button class="btn small ghost danger" data-join-act="reject">Reject</button></div></div>`).join("")}
    ${rejected.length ? `<small class="muted">Rejected (blocked for a week): ${rejected.map((r) => `${esc(maskAddr(r.name))} <span class="mono">${esc(r.code)}</span>`).join(", ")}</small>` : ""}`;
}

$("#join-requests").addEventListener("click", async (ev) => {
  const b = ev.target.closest("[data-join-act]");
  if (!b) return;
  const id = Number(b.closest("[data-join]").dataset.join);
  const r = state.joins.find((x) => x.id === id);
  try {
    if (b.dataset.joinAct === "approve") {
      if (!confirm(`Add “${maskAddr(r.name)}” (${maskUrl(r.url)})?\n\nOnly if the machine shows the code ${r.code}.`)) return;
      let res;
      try {
        res = await api(`/api/join-requests/${id}/approve`, { method: "POST", body: {} });
      } catch (e) {
        if (!/exists already/.test(e.message)) throw e;
        const name = prompt(`${e.message}\n\nName for this machine:`, `${r.name}-2`);
        if (!name) return;
        res = await api(`/api/join-requests/${id}/approve`, { method: "POST", body: { name } });
      }
      toast(`${maskAddr(res.name)} added${res.online ? "" : " – not reachable yet at its address"}`, res.online ? "ok" : "bad");
    } else {
      if (!confirm(`Reject “${maskAddr(r.name)}” (code ${r.code})? It is blocked for a week.`)) return;
      await api(`/api/join-requests/${id}/reject`, { method: "POST" });
    }
    loadHosts();
  } catch (e) { toast(e.message, "bad"); }
});

function healthBadge(h) {
  const live = liveFindings(hostFindings(h));
  if (!live.length) return "";
  const crit = live.some((f) => f.severity === "critical");
  const lines = live.map((f) => `${SEV_ICON[f.severity]} ${f.title}: ${f.message}`).join("\n");
  return `<span class="host-badge${crit ? " crit" : ""}" title="${esc(blurHostText(lines))}">${crit ? "✖" : "⚠"} ${live.length}</span>`;
}

function renderHostsStrip() {
  $("#hosts-strip").innerHTML = state.hosts.map((h) => {
    if (!h.online) {
      return `<button class="host-chip offline" data-host="${h.id}" title="${esc(blurHostText(h.error || "offline", h.url))}">
        <span class="host-name">${esc(maskAddr(h.name))}${healthBadge(h)}</span><span class="host-mem">offline</span></button>`;
    }
    const m = h.system.memory;
    const pct = memPct(m);
    const gpu = h.system.gpus[0];
    const title = `${maskAddr(h.name)}: ${memText(m)} used, ${m.available_gb} GB free` + (gpu ? `\nGPU ${gpu.utilization ?? "?"}% · ${gpu.temperature ?? "?"}°C · ${gpu.power_w ?? "?"} W` : "")
      + (cpuTemp(h) != null ? `\nCPU ${cpuTemp(h)}°C` : "");
    return `<button class="host-chip" data-host="${h.id}" title="${esc(title)}">
        <span class="host-name">${esc(maskAddr(h.name))} ${h.is_local ? '<span class="host-note">this machine</span>' : '<span class="host-note">remote</span>'}${healthBadge(h)}</span>
        <span class="bar"><span class="${barClass(pct)}" style="width:${pct.toFixed(1)}%"></span></span>
        <span class="host-mem">${esc(memText(m))}${gpu ? ` · GPU ${gpu.utilization ?? "?"}%` : ""}</span>
      </button>`;
  }).join("");
}

$("#hosts-strip").addEventListener("click", () => $('.tab[data-tab="hosts"]').click());

/* ---- memory fit: the number every start / switch decision depends on ----
 * est_memory_gb when set; otherwise the engine's memory fraction (--gpu-memory-utilization for
 * vLLM, --mem-fraction-static for SGLang) times the host's total memory. Native engines without
 * such a flag report null: the UI then makes no fit claim and the backend's own check decides. */
const CARD_COLOR_HEX = { green: "#22c58b", teal: "#2cc4c9", blue: "#4f8cff", purple: "#a77bf3",
  pink: "#ec6fb4", orange: "#f2884b", yellow: "#f0c93a", red: "#ef5b5b" };
function estFootprint(r) {
  if (kindOf(r) === "agent") return null;
  if (r.est_memory_gb) return r.est_memory_gb;
  const total = hostById(r.host_id)?.system?.memory?.total_gb;
  if (!total) return null;
  const m = (r.args || "").match(/--gpu-memory-utilization(?:=|\s+)([\d.]+)/)
    || (r.args || "").match(/--mem-fraction-static(?:=|\s+)([\d.]+)/);
  return m ? Math.round(total * parseFloat(m[1])) : null;
}
const hostFreeGb = (h) => h?.online ? (h.system?.memory?.available_gb ?? null) : null;
const runningModelsOn = (hostId) => state.recipes.filter((r) => r.host_id === hostId && kindOf(r) === "model" && RUNNING.includes(r.status));
function fitInfo(r) {
  const est = estFootprint(r);
  const free = hostFreeGb(hostById(r.host_id));
  if (est == null || free == null) return { primary: "start", cls: "", text: "" };
  if (est <= free + 0.5) return { primary: "start", cls: "ok", text: `Fits now — ${free.toFixed(1)} GB free, needs ~${est} GB` };
  const others = runningModelsOn(r.host_id);
  if (others.length) {
    const freed = others.reduce((a, o) => a + (estFootprint(o) ?? 0), 0);
    return { primary: "switch", cls: "swap", text: `Switch stops ${others.map((o) => recipeTitle(o)).join(", ")}${freed ? ` → frees ~${freed} GB` : ""}` };
  }
  return { primary: "start", cls: "warn", text: `Needs ~${est} GB but only ${free.toFixed(1)} GB free` };
}
// Same served model on the same host, other engines: one decision with several engine options.
function variantsOf(r) {
  const served = servedName(r);
  if (!served || kindOf(r) !== "model") return [];
  return state.recipes.filter((x) => x.id !== r.id && kindOf(x) === "model" && x.host_id === r.host_id && servedName(x) === served);
}
const segColor = (r) => CARD_COLOR_HEX[r.color] || `var(--eng-${engineOf(r)})`;

/* ---- host command strip: the machine's state, big enough to decide by ---- */
function nextScheduleHtml() {
  const enabled = (state.schedules || []).filter((s) => s.enabled && s.next_run);
  if (!enabled.length) return "";
  const next = [...enabled].sort((a, b) => String(a.next_run).localeCompare(String(b.next_run)))[0];
  return `<div class="hs-next"><div class="k">Next schedule</div><b>${esc(fmtTime(next.next_run))}</b> ${esc(next.name)}</div>`;
}
function renderHostStrip() {
  const box = $("#host-strip");
  if (!box) return;
  box.innerHTML = state.hosts.map((h) => {
    if (!h.online) {
      return `<div class="hs-card offline" data-host="${h.id}">
        <div class="hs-host"><span class="hs-name"><span class="hs-dot"></span>${esc(maskAddr(h.name))} ${healthBadge(h)}</span>
          <span class="hs-plat bad">${esc(blurHostText(h.error || "offline", h.url))}</span></div>
        <div class="hs-actions"><button type="button" class="btn small ghost" data-hs="recheck">Check again</button></div></div>`;
    }
    const m = h.system?.memory;
    const gpus = (h.system?.gpus || []).filter((g) => g);
    const gpu = gpus[0];
    const mine = state.recipes.filter((r) => r.host_id === h.id && kindOf(r) === "model");
    const running = mine.filter((r) => RUNNING.includes(r.status));
    const total = m?.total_gb ?? 0;
    const free = m?.available_gb ?? 0;
    // Segment per running model; without an estimate, share the measured usage equally.
    const segs = total ? running.map((r) => {
      const v = estFootprint(r) ?? (m.used_gb / running.length);
      return `<span class="vram-seg" style="width:${Math.min(100, v / total * 100).toFixed(2)}%;background:${segColor(r)}"
        title="${esc(recipeTitle(r))} · ~${Math.round(v)} GB (estimated)"></span>`;
    }).join("") : "";
    const legend = running.map((r) => `<span><i style="background:${segColor(r)}"></i>${esc(recipeTitle(r))} <b>~${estFootprint(r) ?? Math.round(m.used_gb / running.length)} GB</b></span>`).join("")
      + `<span><i style="background:var(--panel-2);border:1px solid var(--border-strong)"></i><b class="hs-free${free < total * 0.1 ? " low" : ""}">${free.toFixed(1)} GB free</b></span>`;
    const util = gpus.map((g) => g.utilization).filter((v) => typeof v === "number");
    const temps = gpus.map((g) => g.temperature).filter((v) => typeof v === "number");
    const u = util.length ? Math.round(util.reduce((a, b) => a + b, 0) / util.length) : null;
    const t = temps.length ? Math.max(...temps) : null;
    const stats = [
      u != null ? `<div class="hs-stat"><span class="v">${u}%</span><span class="k">GPU${gpus.length > 1 ? " avg" : ""}</span></div>` : "",
      t != null ? `<div class="hs-stat"><span class="v ${tempClass(t)}">${Math.round(t)}°</span><span class="k">GPU °C</span></div>` : "",
      gpu?.power_w != null ? `<div class="hs-stat"><span class="v">${Math.round(gpu.power_w)} W</span><span class="k">Power</span></div>` : "",
      cpuTemp(h) != null ? `<div class="hs-stat"><span class="v ${tempClass(cpuTemp(h))}">${Math.round(cpuTemp(h))}°</span><span class="k">CPU °C</span></div>` : "",
    ].join("");
    const platform = h.info ? `${PLATFORM[h.info.platform] ?? h.info.platform} · ${h.info.machine}` : "";
    return `<div class="hs-card" data-host="${h.id}">
      <div class="hs-host">
        <button type="button" class="hs-name" data-hs="open" title="Open the Hosts tab"><span class="hs-dot"></span>${esc(maskAddr(h.name))} ${healthBadge(h)}</button>
        <span class="hs-plat">${esc(platform)}${platform ? " · " : ""}${mine.length} model${mine.length === 1 ? "" : "s"} · ${running.length} running${h.is_local ? " · this machine" : ""}</span>
      </div>
      <div class="hs-vram">
        <div class="hs-vram-lbl"><span>${gpus.length ? "GPU memory" : "Memory"}${h.info?.platform === "linux" && gpus.length ? " (unified)" : ""}</span>
          <span><b>${m ? m.used_gb.toFixed(1) : "?"} / ${total} GB</b> · <span class="hs-free${free < total * 0.1 ? " low" : ""}">${free.toFixed(1)} GB free</span></span></div>
        <div class="vram-bar">${segs}</div>
        <div class="vram-legend">${legend}</div>
      </div>
      <div class="hs-stats">${stats}</div>
      ${nextScheduleHtml()}
    </div>`;
  }).join("");
}
$("#host-strip").addEventListener("click", async (ev) => {
  const b = ev.target.closest("[data-hs]");
  if (!b) return;
  if (b.dataset.hs === "open") { $('.tab[data-tab="hosts"]').click(); return; }
  if (b.dataset.hs === "recheck") {
    const id = Number(b.closest("[data-host]").dataset.host);
    state.busy.set(`host-${id}`, "Checking…");
    await loadHosts();
    state.busy.delete(`host-${id}`);
    renderHostStrip();
  }
});

/* ---------------- blur toggle (top bar) ---------------- */

function renderBlurToggle() {
  const b = $("#btn-blur");
  b.classList.toggle("on", state.blur);
  b.setAttribute("aria-pressed", String(state.blur));
  b.textContent = state.blur ? "🙈 Blur" : "👁 Show";
  b.title = state.blur ? "IP addresses and host names are blurred – click to show them"
    : "IP addresses and host names are visible – click to blur them";
}

$("#btn-blur").addEventListener("click", () => {
  state.blur = !state.blur;
  try { localStorage.setItem("llm.blur", state.blur ? "1" : "0"); } catch { /* ignore */ }
  renderBlurToggle();
  renderHostsStrip();
  renderHostStrip();
  if (drawerId != null) renderDrawer();
  loadDashActivity();
  renderHostOptions();
  renderRecipes();
  if (state.tab === "hosts") renderHosts();
  if (state.tab === "live") renderLiveModels();
  if (state.tab === "schedules") loadSchedules();
  if (state.tab === "activity") loadEvents();
  if (state.tab === "images") renderImages();
  if (state.tab === "models") renderWeights();
  renderJoinRequests();
  renderJobs();
  if ($("#dlg-logs").open) renderLogs();
});
renderBlurToggle();

/* ---------------- theme toggle (top bar) ---------------- */

try { state.theme = ["light", "auto"].includes(localStorage.getItem("llm.theme")) ? localStorage.getItem("llm.theme") : "dark"; } catch { state.theme = "dark"; }

function effectiveTheme() {
  return state.theme === "auto" ? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark") : state.theme;
}
function applyTheme() {
  document.documentElement.dataset.theme = effectiveTheme();
}
matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => { if (state.theme === "auto") applyTheme(); });

function renderThemeToggle() {
  const b = $("#btn-theme");
  b.textContent = { dark: "🌙 Dark", light: "☀️ Light", auto: "🌗 Auto" }[state.theme];
  b.title = { dark: "Dark theme – click for light", light: "Light theme – click to follow the system", auto: `Following the system (currently ${effectiveTheme()}) – click for dark` }[state.theme];
}

$("#btn-theme").addEventListener("click", () => {
  state.theme = { dark: "light", light: "auto", auto: "dark" }[state.theme];
  try { localStorage.setItem("llm.theme", state.theme); } catch { /* ignore */ }
  applyTheme();
  renderThemeToggle();
});
renderThemeToggle();

function renderHostOptions() {
  renderHostFilter();
  // Editor selects are refreshed when their dialog opens, so an open form keeps its choice.
}

// Hub ↔ agent traffic (and copies between machines) is only encrypted over Tailscale or HTTPS.
const TRANSPORT = {
  tailscale: ["ok", "🔒 Tailscale", "Encrypted by Tailscale (WireGuard)"],
  https: ["ok", "🔒 HTTPS", "Encrypted by HTTPS"],
  plain: ["warn", "⚠ plain HTTP", "Not encrypted: the agent token, commands and copied weights travel readable on the network. Use the host's Tailscale name (or HTTPS) as its address."],
};
function transportBadge(h) {
  const t = TRANSPORT[h.transport];
  return t ? `<span class="chip small ${t[0] === "ok" ? "secret ok" : "warn-chip"}" title="${esc(t[2])}">${t[1]}</span>` : "";
}
const plainHosts = (ids) => state.hosts.filter((h) => ids.includes(h.id) && h.transport === "plain");

/* ---------------- hosts: topology graph ----------------
 * The hub (this machine, running the dashboard) on top, a line to every agent machine below it, and
 * on each machine what runs there: models (🧠) and agents such as a Hermes gateway (🤖). Stopped
 * recipes are only counted, so a busy host stays readable. Click a machine to edit it, a recipe to
 * open its editor. */
function topoNode(h, role) {
  const mine = state.recipes.filter((r) => r.host_id === h.id).sort(byName);
  const shown = mine.filter((r) => RUNNING.includes(r.status) || r.status === "failed")
    .sort((a, b) => (kindOf(a) === kindOf(b) ? 0 : kindOf(a) === "model" ? -1 : 1));
  const stoppedItems = mine.filter((r) => !shown.includes(r));
  const stopped = stoppedItems.length;
  const platform = h.info ? `${PLATFORM[h.info.platform] ?? h.info.platform} · ${h.info.machine}` : "";
  // One row per model/agent. Failed: the reason and Retry / Logs right below it. Running: Copy and
  // Stop appear on hover or keyboard focus, so a calm card stays calm.
  const item = (r) => {
    const agent = kindOf(r) === "agent";
    const label = (agent ? AGENT_STATUS_LABEL : STATUS_LABEL)[r.status] ?? r.status;
    const stats = agent ? "" : metricsText(r.metrics);
    const busy = state.busy.get(r.id);
    const running = RUNNING.includes(r.status);
    const why = r.status === "failed" ? (r.findings || []).find((f) => !f.muted)?.message ?? "" : "";
    const logs = `<button type="button" class="btn small ghost" data-tact="logs" ${r.container ? "" : "disabled title=\"No logs yet (never started / host offline)\""}>Logs</button>`;
    const acts = busy ? `<span class="topo-busy">${esc(busy)}</span>`
      : r.status === "failed" ? `<button type="button" class="btn small go" data-tact="start">Retry</button>${logs}`
      : running ? `${agent ? "" : `<button type="button" class="btn small ghost" data-tact="copy" title="Copy endpoint">Copy</button>`}
          <button type="button" class="btn small ghost" data-tact="stop">Stop</button>` : "";
    return `<div class="topo-row ${r.status}${busy ? " busy" : ""}" data-recipe="${r.id}">
      <button type="button" class="topo-item ${agent ? "agent" : "model"} ${r.status}" data-open="${r.id}"
        title="${esc(`${agent ? "Agent" : "Model"} · ${label}${agent ? "" : ` · port ${r.host_port}`}${stats ? ` · ${stats}` : ""} – click to edit`)}">
        <span class="topo-dot"></span><span class="topo-kind">${agent ? "🤖" : "🧠"}</span><span class="topo-name">${esc(r.name)}</span>
        ${r.status === "ready" ? "" : `<span class="topo-state">${esc(label)}</span>`}
        ${agent ? "" : `<span class="topo-port">:${r.host_port}</span>`}</button>
      ${why ? `<div class="topo-why" title="${esc(blurHostText(why, h.url))}">${esc(blurHostText(why, h.url))}</div>` : ""}
      ${acts ? `<div class="topo-acts">${acts}</div>` : ""}
    </div>`;
  };
  const live = liveFindings(hostFindings(h));
  // On the card only what concerns the machine itself: a recipe's problem is already shown on its own
  // row (red dot + "Failed"), and an offline machine gets one plain sentence instead of a chip.
  const machineFindings = (h.findings || []).filter((f) => !f.recipe_id && !(f.rule === "host_offline" && !h.online));
  const nRunning = mine.filter((r) => RUNNING.includes(r.status)).length;
  const hostBusy = state.busy.get(`host-${h.id}`);
  const offlineBox = `<div class="topo-offline"><b>Can't reach this machine</b>
      <span>Is it switched on and is the manager running there?</span>
      ${h.error ? `<small title="${esc(blurHostText(h.error, h.url))}">${esc(blurHostText(h.error, h.url))}</small>` : ""}</div>`;
  const worst = live.some((f) => f.severity === "critical") ? "crit" : live.length ? "warn" : "";
  return `<div class="topo-node ${role} ${h.online ? "" : "offline"} ${worst ? `health-${worst}` : ""}" data-host="${h.id}" role="button" tabindex="0" title="Edit host">
      <div class="topo-head">
        <span class="topo-icon">${role === "hub" ? "🛰️" : "🖥️"}</span>
        <b class="topo-host">${esc(maskAddr(h.name))}</b>
        <span class="topo-role">${role === "hub" ? "Hub" : "Agent PC"}</span>
      </div>
      <div class="topo-sub">${h.online ? `<span class="ok">● online</span>` : `<span class="bad">● offline</span>`}${platform ? ` · ${esc(platform)}` : ""}</div>
      ${hostMetersHtml(h)}
      ${machineFindings.length ? `<div class="topo-health">${findingChips(machineFindings, true)}${
        h.online && machineFindings.some((f) => f.rule === "mem_low" && !f.muted)
          ? `<button type="button" class="btn small ghost" data-hact="free" ${hostBusy ? "disabled" : ""} title="Stop all models on this machine and drop the page cache">Free memory</button>` : ""}</div>` : ""}
      ${h.online ? `<div class="topo-items">${shown.map(item).join("") || `<span class="topo-none">Nothing running</span>`}</div>` : offlineBox}
      <div class="topo-foot">
        ${mine.length ? `<span class="topo-stopped" title="${esc(stoppedItems.map((r) => r.name).join("\n"))}">${nRunning} running${stopped ? ` · ${stopped} stopped` : ""}</span>` : "<span></span>"}
        <span class="topo-hacts">${hostBusy ? `<span class="topo-busy">${esc(hostBusy)}</span>`
          : h.online ? (nRunning ? `<button type="button" class="btn small ghost" data-hact="stop-all">Stop all</button>` : "")
          : `<button type="button" class="btn small ghost" data-hact="recheck" title="Try to reach this machine again">Check again</button>`}</span>
      </div>
    </div>`;
}

function renderTopology() {
  const hub = state.hosts.find((h) => h.is_local) ?? state.hosts[0];
  $("#topology").classList.toggle("hidden", !hub);
  if (!hub) return;
  const agents = state.hosts.filter((h) => h !== hub);
  $("#topo-hub").innerHTML = topoNode(hub, "hub");
  $("#topo-agents").innerHTML = agents.length ? agents.map((h) => topoNode(h, "agent")).join("")
    : `<div class="topo-empty">No agent PCs yet – add one with <b>+ Add host</b> and it appears here, linked to the hub.</div>`;
  requestAnimationFrame(drawTopoLinks);
}

// Lines from the hub to each agent PC, drawn over the laid-out cards (so they follow wrapping).
function drawTopoLinks() {
  const box = $("#topology"), svg = $("#topo-links");
  const hubEl = $("#topo-hub .topo-node");
  if (!hubEl || !box.offsetParent) return;
  // Narrow screens stack the agent PCs, so the lines run down a trunk on the left instead of
  // through the cards.
  box.classList.toggle("narrow", box.clientWidth < 600);
  const narrow = box.classList.contains("narrow");
  // Hub and agent PCs side by side when they fit in one line (cards 270 px, hub 310, gaps), linked by a
  // bus above the cards; otherwise the hub on top and the agents below.
  const nAgents = $$("#topo-agents .topo-node").length;
  box.classList.toggle("row", !narrow && nAgents > 0 && box.clientWidth >= 310 + 56 + nAgents * 290 + 24);
  const row = box.classList.contains("row");
  // One track per agent above the cards, so links of different colours do not hide each other.
  box.style.paddingTop = row ? `${22 + 7 * nAgents}px` : "";
  const o = box.getBoundingClientRect();
  svg.setAttribute("viewBox", `0 0 ${o.width} ${o.height}`);
  const hr = hubEl.getBoundingClientRect();
  const x1 = narrow ? 14 : hr.left + hr.width / 2 - o.left;
  const y1 = narrow ? hr.top + hr.height / 2 - o.top : row ? hr.top - o.top : hr.bottom - o.top;
  const bus = (i) => y1 - 12 - 7 * i;  // row layout: agent i's track above the cards
  const hubLink = narrow ? `<path class="topo-link trunk" d="M${hr.left - o.left},${y1} H${x1}"></path>` : "";
  svg.innerHTML = hubLink + $$("#topo-agents .topo-node").map((el, i) => {
    const h = hostById(el.dataset.host);
    const r = el.getBoundingClientRect();
    const cls = !h?.online ? "offline" : h.transport === "plain" ? "plain" : "ok";
    const tip = !h?.online ? "offline" : TRANSPORT[h.transport]?.[2] ?? "online";
    let x2, y2, d;
    if (narrow) {
      x2 = r.left - o.left; y2 = Math.min(r.top - o.top + 22, r.bottom - o.top - 8);
      d = `M${x1},${y1} V${y2 - 10} Q${x1},${y2} ${x1 + 10},${y2} H${x2}`;
    } else if (row) {
      x2 = r.left + r.width / 2 - o.left; y2 = r.top - o.top;
      const b = bus(i);
      d = `M${x1},${y1} V${b + 6} Q${x1},${b} ${x1 + 6},${b} H${x2 - 6} Q${x2},${b} ${x2},${b + 6} V${y2}`;
    } else {
      x2 = r.left + r.width / 2 - o.left; y2 = r.top - o.top;
      const my = (y1 + y2) / 2;
      d = `M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`;
    }
    return `<path class="topo-link ${cls}" d="${d}"><title>${esc(tip)}</title></path>
      <circle class="topo-end ${cls}" cx="${x2}" cy="${y2}" r="3.5"></circle>`;
  }).join("") + `<circle class="topo-end hub" cx="${x1}" cy="${y1}" r="4"></circle>`;
}

if (window.ResizeObserver) new ResizeObserver(() => drawTopoLinks()).observe($("#topology"));

$("#topology").addEventListener("click", async (ev) => {
  const node = ev.target.closest(".topo-node");
  if (!node) return;
  const h = hostById(node.dataset.host);
  const ract = ev.target.closest("[data-tact]");
  if (ract) {
    if (ract.disabled) return;
    const id = Number(ract.closest("[data-recipe]").dataset.recipe);
    const r = state.recipes.find((x) => x.id === id);
    if (!r) return;
    const act = ract.dataset.tact;
    if (act === "start") {
      const res = await runAction(id, `/api/recipes/${id}/start`, null, await startBusyLabel(r));
      if (res instanceof Error && /memory/i.test(res.message) && confirm(`${blurHostText(res.message)}\n\nStart anyway?`)) {
        await runAction(id, `/api/recipes/${id}/start?force=true`, null, "Starting…");
      }
    } else if (act === "stop") {
      await runAction(id, `/api/recipes/${id}/stop`, null, "Stopping…");
    } else if (act === "logs") {
      openLogs(r);
    } else if (act === "copy") {
      const ep = endpointUrl(r);
      try { await navigator.clipboard.writeText(ep); toast("Endpoint copied", "ok"); }
      catch { prompt("Copy the endpoint:", ep); }
    }
    return;
  }
  const hact = ev.target.closest("[data-hact]");
  if (hact) {
    if (hact.disabled) return;
    const act = hact.dataset.hact;
    if (act === "stop-all") {
      if (confirm(`Stop all models on ${maskAddr(h.name)}?`)) await runAction(`host-${h.id}`, `/api/system/stop-all?host_id=${h.id}`, null, "Stopping all…");
    } else if (act === "free") {
      if (confirm(`Stop all models on ${maskAddr(h.name)} and drop its page cache?`)) await runAction(`host-${h.id}`, `/api/system/free-memory?host_id=${h.id}`, null, "Freeing memory…");
    } else if (act === "recheck") {
      state.busy.set(`host-${h.id}`, "Checking…");
      renderTopology();
      await loadHosts();
      state.busy.delete(`host-${h.id}`);
      renderTopology();
      const now = hostById(h.id);
      toast(now?.online ? `${maskAddr(now.name)} is online` : `${maskAddr(h.name)} is still not reachable`, now?.online ? "ok" : "bad");
    }
    return;
  }
  if (ev.target.closest("[data-act]")) return;  // a finding chip
  const it = ev.target.closest("[data-open]");
  if (it) { const r = state.recipes.find((x) => x.id === Number(it.dataset.open)); if (r) openRecipeEditor(r); return; }
  openHostEditor(h);
});
$("#topology").addEventListener("keydown", (ev) => {
  if ((ev.key === "Enter" || ev.key === " ") && ev.target.classList.contains("topo-node")) {
    ev.preventDefault();
    openHostEditor(hostById(ev.target.dataset.host));
  }
});

function renderHosts() {
  renderTopology();
  renderPorts();
  const running = (id) => state.recipes.filter((r) => r.host_id === id && RUNNING.includes(r.status)).length;
  const total = (id) => state.recipes.filter((r) => r.host_id === id).length;
  $("#hosts").innerHTML = state.hosts.map((h) => {
    const m = h.system?.memory;
    const gpu = h.system?.gpus?.[0];
    return `<tr data-id="${h.id}">
      <td><b>${esc(maskAddr(h.name))}</b>${h.is_local ? ` <span class="chip small on">this machine</span>` : `<br><small class="host-url">${esc(maskUrl(h.url))}</small> ${transportBadge(h)}`}</td>
      <td>${h.online ? `<span class="ok">● online</span>` : `<span class="bad">● offline</span><br><small>${esc(blurHostText(h.error || "", h.url))}</small>`}</td>
      <td>${h.info ? `${esc(PLATFORM[h.info.platform] ?? h.info.platform)} · ${esc(h.info.machine)}<br><small>${esc(maskAddr(h.info.hostname))} · v${esc(h.info.version)}</small>` : "–"}</td>
      <td style="min-width:160px">${m ? `<div class="bar"><div class="${barClass(memPct(m))}" style="width:${memPct(m).toFixed(1)}%"></div></div>
        <small>${esc(memText(m))} · ${m.available_gb} GB free</small>` : "–"}</td>
      <td>${gpu ? `GPU ${gpu.utilization ?? "?"}% · ${gpu.temperature ?? "?"}°C` : ""}${gpu && cpuTemp(h) != null ? "<br>" : ""}${cpuTemp(h) != null ? tempHtml(cpuTemp(h)) : ""}${!gpu && cpuTemp(h) == null ? "–" : ""}</td>
      <td>${running(h.id)} running / ${total(h.id)}</td>
      <td style="white-space:nowrap">
        <button class="btn small ghost" data-act="stop-all" ${h.online ? "" : "disabled"}>Stop all</button>
        <button class="btn small ghost" data-act="free" ${h.online ? "" : "disabled"} title="Stop all models on this host and drop the page cache">Free memory</button>
        <button class="btn small ghost" data-act="edit">Edit</button>
        ${h.is_local ? "" : `<button class="btn small ghost danger" data-act="delete">Remove</button>`}
      </td></tr>`;
  }).join("");
}

$("#hosts").addEventListener("click", async (ev) => {
  const btn = ev.target.closest("button[data-act]");
  if (!btn) return;
  const h = hostById(btn.closest("tr").dataset.id);
  const act = btn.dataset.act;
  if (act === "stop-all") {
    if (confirm(`Stop all models on ${maskAddr(h.name)}?`)) await runAction(`host-${h.id}`, `/api/system/stop-all?host_id=${h.id}`);
  } else if (act === "free") {
    if (confirm(`Stop all models on ${maskAddr(h.name)} and drop its page cache?`)) await runAction(`host-${h.id}`, `/api/system/free-memory?host_id=${h.id}`);
  } else if (act === "edit") {
    openHostEditor(h);
    return;
  } else if (act === "delete") {
    await removeHost(h);
    return;
  }
  loadHosts();
});

async function removeHost(h) {
  if (!confirm(`Remove host ${maskAddr(h.name)} from this dashboard? (Nothing is changed on the machine.)`)) return;
  try {
    await api(`/api/hosts/${h.id}`, { method: "DELETE" });
    $("#dlg-host").close();
    toast("Host removed", "ok");
    await loadHosts();
    loadRecipes();
  } catch (e) {
    toast(e.message, "bad");
    if ($("#dlg-host").open) $("#host-error").textContent = e.message;
  }
}

const hostForm = $("#form-host");
let editingHost = null;

function openHostEditor(h) {
  editingHost = h;
  hostForm.reset();
  $("#host-error").textContent = "";
  $("#host-title").textContent = h ? `Edit host – ${maskAddr(h.name)}` : "Add host";
  hostForm.elements.name.value = h?.name ?? "";
  hostForm.elements.url.value = h?.url ?? "";
  const local = h?.is_local;
  $("#lbl-host-url").classList.toggle("hidden", !!local);
  $("#lbl-host-token").classList.toggle("hidden", !!local);
  $("#btn-delete-host").classList.toggle("hidden", !h || !!local);
  $("#host-token-hint").textContent = h ? "leave empty to keep the current token" : "the agent's DGXM_AGENT_TOKEN";
  $("#dlg-host").showModal();
}

$("#btn-new-host").addEventListener("click", () => openHostEditor(null));
$("#btn-delete-host").addEventListener("click", () => { if (editingHost) removeHost(editingHost); });

oneSubmit(hostForm, async (ev) => {
  ev.preventDefault();
  const body = { name: hostForm.elements.name.value, url: hostForm.elements.url.value, token: hostForm.elements.token.value };
  try {
    const h = editingHost
      ? await api(`/api/hosts/${editingHost.id}`, { method: "PUT", body })
      : await api("/api/hosts", { method: "POST", body });
    $("#dlg-host").close();
    toast(h.online ? `${maskAddr(h.name)} is online` : `Saved, but ${maskAddr(h.name)} is not reachable: ${blurHostText(h.error)}`, h.online ? "ok" : "bad");
    await loadHosts();
    loadRecipes();
  } catch (e) {
    $("#host-error").textContent = e.message;
  }
});

/* ---------------- recipes ---------------- */

// UI-14: a small topbar badge when the hub stops answering (repeated poll failures), gone on recovery.
let pollFails = 0;
function pollOk() { pollFails = 0; $("#conn-state").classList.add("hidden"); }
function pollFailed() {
  if (++pollFails >= 2) {
    const el = $("#conn-state");
    el.classList.remove("hidden");
    el.title = "The hub is not answering — check the network and the hub service.";
  }
}

let recipesSeq = 0;
async function loadRecipes() {
  const seq = ++recipesSeq;
  try {
    const data = await api("/api/recipes");
    if (seq !== recipesSeq) return;  // a newer load already answered: don't overwrite with stale data
    state.recipes = data;
    pollOk();
    recordMetrics(state.recipes);
    if (watchStarts(state.recipes)) await loadStartTimes();  // a boot just finished
    renderRecipes();
    if (typeof renderBenchForm === "function") renderBenchForm();
    if (state.hosts.length) { renderHostsStrip(); renderHostStrip(); }  // health badges + VRAM segments follow the recipes
    if (state.tab === "hosts") { renderTopology(); renderPorts(); }
  } catch (e) {
    if (seq !== recipesSeq) return;
    pollFailed();
    $("#recipes").innerHTML = `<div class="empty">Failed to load recipes: ${esc(e.message)}</div>`;
  }
}

/* ---------------- recipe list: filter, sort, group ---------------- */

const VIEW_KEY = "dgxm.recipeView";
const view = { search: "", tags: [], sort: "name", group: "", host: "", kind: "", status: "", layout: "cards", order: [], collapsed: {} };
try { Object.assign(view, JSON.parse(localStorage.getItem(VIEW_KEY) || "{}")); } catch { /* storage unavailable */ }
if (typeof view.group === "boolean") view.group = view.group ? "tag" : "";  // older saved views
if (!["cards", "list"].includes(view.layout)) view.layout = "cards";  // older "rows"/"tiles" toggles
if (!Array.isArray(view.order)) view.order = [];
const saveView = () => { try { localStorage.setItem(VIEW_KEY, JSON.stringify(view)); } catch { /* ignore */ } };

/* Calm by default: grouping, sorting, list view, filters and saved views sit behind "View options".
 * The panel opens by itself when one of them is in use, so a filtered list never looks broken. */
const VIEW_OPTS_KEY = "dgxm.viewOpts";
let viewOptsOpen = false;
try { viewOptsOpen = localStorage.getItem(VIEW_OPTS_KEY) === "1"; } catch { /* storage unavailable */ }
const viewOptsChanged = () => Boolean(view.group || (view.sort && view.sort !== "name") || view.layout === "list"
  || view.host || view.engine || view.tags.length);

/* Plain-language help: one "next step" tip at a time, each dismissible for good. */
const TIPS_KEY = "dgxm.tipsDone";
let tipsDone = [];
try { tipsDone = JSON.parse(localStorage.getItem(TIPS_KEY) || "[]"); if (!Array.isArray(tipsDone)) tipsDone = []; } catch { tipsDone = []; }
function dismissTip(key) {
  if (!tipsDone.includes(key)) tipsDone.push(key);
  try { localStorage.setItem(TIPS_KEY, JSON.stringify(tipsDone)); } catch { /* ignore */ }
}

// A recipe whose command/volumes use {weights} but has none picked cannot start (the hub refuses with
// 409): show "Pick weights" instead of a Start button that can only fail.
const needsWeights = (r) => !((r.weights_ids || []).length || r.weights_id) && usesWeightsField(r);

// Every tip that applies now, most important first; the first one not dismissed is shown.
function currentTips() {
  const tips = [];
  const recipes = state.recipes;
  const models = recipes.filter((r) => kindOf(r) === "model");
  const blocked = recipes.filter((r) => !RUNNING.includes(r.status) && needsWeights(r));
  const ready = models.filter((r) => r.status === "ready");
  if (blocked.length) {
    tips.push({ key: "weights", icon: "⛁",
      text: `${blocked.length === 1 ? "1 recipe needs model weights before it" : `${blocked.length} recipes need model weights before they`} can start.
        ${state.weights.length ? "Click <b>Pick weights</b> on a card and choose the files to load."
          : "First tell the manager where the model files are under <b>Weights</b>, then click <b>Pick weights</b> on a card."}`,
      action: state.weights.length ? "" : `<button type="button" class="btn small" data-tip-tab="models">Open Weights</button>` });
  }
  if (models.some((r) => !needsWeights(r)) && !models.some((r) => RUNNING.includes(r.status))) {
    tips.push({ key: "start", icon: "▶",
      text: "Nothing is serving yet. Press <b>▶ Start</b> on a model. Loading can take a few minutes; when it is ready it moves to <b>Now serving</b> with an address to copy." });
  }
  if (ready.length) {
    tips.push({ key: "endpoint", icon: "🔗",
      text: "Your model is live. Copy its endpoint (the address ending in <code>/v1</code>) into any app that speaks the OpenAI API. To change models without running out of memory, use <b>⇄ Switch to</b> on another card: it stops the others first." });
  }
  return tips;
}

function renderTip() {
  const box = $("#dash-tip");
  const tip = state.recipes.length ? currentTips().find((t) => !tipsDone.includes(t.key)) : null;
  if (!tip) { box.innerHTML = ""; return; }
  box.innerHTML = `<div class="dash-tip" role="note"><span class="dash-tip-ico" aria-hidden="true">${tip.icon}</span>
    <div class="dash-tip-text"><b class="dash-tip-label">Next step</b> ${tip.text}</div>
    <div class="dash-tip-act">${tip.action || ""}<button type="button" class="btn small ghost" data-tip-done="${tip.key}" title="Hide this tip">Got it</button></div></div>`;
}

// First run: what a recipe is and the three steps to a running model, instead of an empty page.
function guideHtml() {
  return `<div class="guide">
    <h2>Welcome! Let's get your first model running</h2>
    <p class="guide-lead">A <b>recipe</b> is a saved way to start one model server (or an agent) on a machine.
      You start and stop recipes here, and every running model gets an address that any OpenAI-compatible app can use.</p>
    <ol class="guide-steps">
      <li><span class="guide-n">1</span><div><b>Add a recipe</b>
        <p>Paste the <code>docker run</code> command or shell script you already use, or a YAML recipe. The manager reads it for you.</p>
        <button type="button" class="btn primary small" data-guide="add">＋ Add recipe</button></div></li>
      <li><span class="guide-n">2</span><div><b>Point it at the model files</b>
        <p>Under <b>Weights</b>, say where the downloaded model lives on each machine, then pick it in the recipe.</p>
        <button type="button" class="btn small" data-tip-tab="models">Open Weights</button></div></li>
      <li><span class="guide-n">3</span><div><b>Start it and copy the address</b>
        <p>Press <b>▶ Start</b>. When the model is ready it appears under <b>Now serving</b> with an endpoint to copy.</p></div></li>
    </ol>
    <p class="guide-foot">Have more than one machine? Add it under <b>Hosts</b>. Press <kbd>?</kbd> any time to see keyboard shortcuts.</p>
  </div>`;
}

const RUNNING = ["ready", "loading", "starting"];
const STATUS_ORDER = { ready: 0, loading: 1, starting: 2, failed: 3, stopped: 4, offline: 5 };
state.bulk = new Set();  // list view: selected recipe ids for bulk stop / delete

/* Start-duration history (server-measured trigger→ready) and a live timer while a model boots. */
state.startTimes = {};                       // recipe id -> [seconds, newest first]
const startWatch = new Map();                // recipe id -> ts of first "starting" observation
async function loadStartTimes() { try { state.startTimes = await api("/api/start-times"); } catch { /* keep last */ } }
function watchStarts(recipes) {
  const now = Date.now();
  let finished = false;
  for (const r of recipes) {
    const booting = r.status === "starting" || r.status === "loading";
    if (booting && !startWatch.has(r.id)) startWatch.set(r.id, now);
    if (!booting && startWatch.has(r.id)) { startWatch.delete(r.id); finished = true; }
  }
  return finished;
}
// Update only the ⏳ nodes of booting cards (the 1 s tick); the full render stays with the 5 s poll.
function tickStartElapsed() {
  for (const [id, ts] of startWatch) {
    for (const el of document.querySelectorAll(`.card[data-id="${id}"] .start-live`)) {
      el.textContent = `⏳ ${fmtDur((Date.now() - ts) / 1000)}`;
    }
  }
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
// Median measured trigger→ready time for a recipe (null until it has booted once).
function bootMedian(r) { const h = state.startTimes[r.id]; return h?.length ? median(h.slice(0, 8)) : null; }
function fmtDur(s) {
  s = Math.round(s);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${Math.floor(s / 3600)}h ${Math.round(s % 3600 / 60)}m`;
}
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
const SORTS = {
  name: byName,
  status: (a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) || byName(a, b),
  port: (a, b) => a.host_port - b.host_port || byName(a, b),
  updated: (a, b) => (b.updated_at || "").localeCompare(a.updated_at || "") || byName(a, b),
  vram: (a, b) => (estFootprint(b) ?? -1) - (estFootprint(a) ?? -1) || byName(a, b),
  boot: (a, b) => (bootMedian(a) ?? 1e9) - (bootMedian(b) ?? 1e9) || byName(a, b),
  manual: (a, b) => (view.order.indexOf(a.id) + 1 || 1e9) - (view.order.indexOf(b.id) + 1 || 1e9) || byName(a, b),
};

function allTags() {
  const counts = new Map();
  for (const r of state.recipes) for (const t of r.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { sensitivity: "base", numeric: true }));
}

function visibleRecipes() {
  const q = view.search.trim().toLowerCase();
  const want = view.tags.map((t) => t.toLowerCase());
  return state.recipes.filter((r) => {
    if (view.host && String(r.host_id) !== view.host) return false;
    if (view.kind && kindOf(r) !== view.kind) return false;
    if (view.status === "running" && !RUNNING.includes(r.status)) return false;
    if (view.status === "stopped" && RUNNING.includes(r.status)) return false;
    if (view.engine && (kindOf(r) === "agent" || engineOf(r) !== view.engine)) return false;
    const tags = (r.tags || []).map((t) => t.toLowerCase());
    if (!want.every((t) => tags.includes(t))) return false;
    if (!q) return true;
    return [r.name, r.model, r.description, r.image, r.container_name, r.framework, hostName(r.host_id), ...tags]
      .some((v) => String(v || "").toLowerCase().includes(q));
  }).sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (SORTS[view.sort] || byName)(a, b));
}

const kindOf = (r) => r.kind === "agent" ? "agent" : "model";

/* Engine family of a recipe: Docker and native presets of the same engine belong together. */
const ENGINE_OF = { vllm: "vllm", sglang: "sglang", tensorfold: "tensorfold", llamacpp: "llamacpp",
  "llamacpp-native": "llamacpp", mlx: "mlx", custom: "custom", "process-custom": "custom" };
const ENGINE_LABEL = { vllm: "vLLM", sglang: "SGLang", tensorfold: "TensorFold", llamacpp: "llama.cpp", mlx: "MLX", custom: "Custom" };
const ENGINE_ORDER = ["vllm", "sglang", "tensorfold", "llamacpp", "mlx", "custom"];
const engineOf = (r) => ENGINE_OF[r.framework] ?? "custom";
const groupedByHost = () => view.group === "host" || view.group === "host-engine";
const runtimeMark = (r) => r.runtime === "process"
  ? `<span class="rt" title="Native process">⚙</span>` : `<span class="rt" title="Docker container">🐳</span>`;
/* One pet per engine family: the badge/chip icon, drawn in the engine's colour (currentColor). */
const PET_EYE = 'fill="currentColor" stroke="none"';
const ENGINE_PETS = {
  vllm: `<path d="M3.5 3.5 8 8h8l4.5-4.5L20 11l-8 9.5L4 11z"/><path d="M4 11l4.5 1.5M20 11l-4.5 1.5"/><circle class="pet-eye" cx="9.5" cy="11" r="1" ${PET_EYE}/><circle class="pet-eye" cx="14.5" cy="11" r="1" ${PET_EYE}/><circle cx="12" cy="17.4" r="1" ${PET_EYE}/>`,
  sglang: `<path d="M5 10V3.5l4.2 3.3a8 8 0 0 1 5.6 0L19 3.5V10"/><path d="M5 10c0 5.5 3 9 7 9s7-3.5 7-9"/><circle class="pet-eye" cx="9.3" cy="11.5" r="1.1" ${PET_EYE}/><circle class="pet-eye" cx="14.7" cy="11.5" r="1.1" ${PET_EYE}/><path d="M11.2 14.3h1.6l-.8.9z" ${PET_EYE}/>`,
  tensorfold: `<path d="M12 2.5c-4 0-6 4.5-6 9.5s2 9.5 6 9.5 6-4.5 6-9.5-2-9.5-6-9.5z"/><path d="M9 20c-.5-2-.6-4 0-6 .7-2 5.3-2 6 0 .6 2 .5 4 0 6"/><path d="M6.2 11 3.5 15M17.8 11l2.7 4"/><circle class="pet-eye" cx="10.2" cy="8.5" r="1" ${PET_EYE}/><circle class="pet-eye" cx="13.8" cy="8.5" r="1" ${PET_EYE}/><path d="M11 10.6h2l-1 1.4z" ${PET_EYE}/>`,
  llamacpp: `<path d="M8.5 7.5 7 2.5l3 3.2M15.5 7.5 17 2.5l-3 3.2"/><path d="M7 11a5 5 0 0 1 10 0v4a5 5 0 0 1-10 0z"/><circle class="pet-eye" cx="9.8" cy="11.5" r="1" ${PET_EYE}/><circle class="pet-eye" cx="14.2" cy="11.5" r="1" ${PET_EYE}/><path d="M10.5 16.5c.8.6 2.2.6 3 0"/>`,
  mlx: `<path d="M9.5 9 8.5 2.5c1.6 0 2.4 2 2.5 6M14.5 9l1-6.5c-1.6 0-2.4 2-2.5 6"/><circle cx="12" cy="14.5" r="6"/><circle class="pet-eye" cx="9.8" cy="13.5" r="1" ${PET_EYE}/><circle class="pet-eye" cx="14.2" cy="13.5" r="1" ${PET_EYE}/><path d="M11.3 16.3h1.4l-.7.8z" ${PET_EYE}/>`,
  custom: `<rect x="4.5" y="7" width="15" height="12" rx="4"/><path d="M12 7V4"/><circle cx="12" cy="3" r="1" ${PET_EYE}/><circle class="pet-eye" cx="9.3" cy="12.5" r="1.3" ${PET_EYE}/><circle class="pet-eye" cx="14.7" cy="12.5" r="1.3" ${PET_EYE}/><path d="M10 16h4M2.5 12v2M21.5 12v2"/>`,
};
function enginePet(engine) {
  const body = ENGINE_PETS[engine] || ENGINE_PETS.custom;
  return `<svg class="eng-pet" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}
// Engine + Docker/native; under an engine heading only the Docker/native mark is left.
function engineBadge(r) {
  const e = engineOf(r);
  const full = state.meta?.frameworks[r.framework]?.label ?? r.framework;
  const short = view.group === "engine" || view.group === "host-engine";
  return `<span class="badge eng eng-${e}" title="${esc(full)}">${enginePet(e)}${short ? "" : `${esc(ENGINE_LABEL[e])} `}${runtimeMark(r)}</span>`;
}

function renderToolbar() {
  $$("#recipe-kind button").forEach((b) => b.classList.toggle("on", b.dataset.kind === view.kind));
  $("#recipe-group").value = view.group || "";
  $("#recipe-sort").value = SORTS[view.sort] ? view.sort : "name";
  $$("#layout-seg button").forEach((b) => b.classList.toggle("on", b.dataset.layout === view.layout));
  const run = state.recipes.filter((r) => RUNNING.includes(r.status)).length;
  const chip = (val, label, n) => `<button type="button" class="chip${view.status === val ? " on" : ""}" data-status="${val}">${label}${n != null ? ` <span>${n}</span>` : ""}</button>`;
  $("#status-filter").innerHTML = chip("", "Any status") + chip("running", "● Running", run) + chip("stopped", "○ Stopped", state.recipes.length - run);
  const nFilters = (view.host ? 1 : 0) + (view.engine ? 1 : 0) + view.tags.length;
  $("#filter-count").textContent = nFilters || "";
  $("#filter-count").classList.toggle("hidden", !nFilters);
  const tags = allTags();
  // Drop filters for tags that no longer exist.
  const known = new Set(tags.map(([t]) => t.toLowerCase()));
  view.tags = view.tags.filter((t) => known.has(t.toLowerCase()));
  const active = new Set(view.tags.map((t) => t.toLowerCase()));
  $("#tag-filter").innerHTML = tags.length
    ? `<button class="chip ${active.size ? "" : "on"}" data-tag="">All <span>${state.recipes.length}</span></button>` +
      tags.map(([t, n]) => `<button class="chip ${active.has(t.toLowerCase()) ? "on" : ""}" data-tag="${esc(t)}">${esc(t)} <span>${n}</span></button>`).join("")
    : `<span class="hint">Add tags to recipes (e.g. the model name) to filter and group them here.</span>`;
  $("#tag-list").innerHTML = tags.map(([t]) => `<option value="${esc(t)}">`).join("");
  renderEngineFilter();
  renderHostFilter();
  renderSavedViews();
  // Nothing to search or filter yet: the first-run guide carries its own "Add recipe" button.
  $(".dash-toolbar").classList.toggle("hidden", !state.recipes.length);
  const open = viewOptsOpen || viewOptsChanged();
  $("#view-opts").classList.toggle("hidden", !open);
  $("#btn-view-opts").setAttribute("aria-expanded", String(open));
  $("#btn-view-opts").classList.toggle("on", open);
  $("#view-opts-dot").classList.toggle("hidden", !viewOptsChanged());
}

/* Named views: the current search, filters, grouping, sort and layout under one chip. */
const SAVED_VIEWS_KEY = "dgxm.savedViews";
let savedViews = [];
try { savedViews = JSON.parse(localStorage.getItem(SAVED_VIEWS_KEY) || "[]"); if (!Array.isArray(savedViews)) savedViews = []; } catch { savedViews = []; }
const persistSavedViews = () => { try { localStorage.setItem(SAVED_VIEWS_KEY, JSON.stringify(savedViews)); } catch { /* ignore */ } };
function renderSavedViews() {
  $("#saved-views").innerHTML = savedViews.length
    ? `<span>Saved views:</span>` + savedViews.map((v, i) =>
      `<button type="button" class="chip" data-sv="${i}" title="Apply this view">${esc(v.name)}<span class="sv-x" data-sv-del="${i}" title="Remove this view">✕</span></button>`).join("")
    : "";
}

// Chips with counts: one per engine family in use (models only), and one per host.
// The engine filter lives here only: a second segmented control at the top of the rail showed the
// same four choices without counts and overflowed the 250 px rail (its longest label clipped).
function renderEngineFilter() {
  const models = state.recipes.filter((r) => kindOf(r) === "model");
  const used = ENGINE_ORDER.filter((e) => models.some((r) => engineOf(r) === e));
  if (view.engine && !used.includes(view.engine)) view.engine = "";
  const chip = (e, label, n, running) => `<button class="chip${(view.engine || "") === e ? " on" : ""}" data-engine="${e}">
      ${e ? `<span style="color:var(--eng-${e})">${enginePet(e)}</span>` : ""}${esc(label)} <span>${n}${running ? ` · ${running}▶` : ""}</span></button>`;
  const run = (list) => list.filter((r) => RUNNING.includes(r.status)).length;
  $("#engine-filter").innerHTML = chip("", "All", models.length, run(models))
    + used.map((e) => { const l = models.filter((r) => engineOf(r) === e); return chip(e, ENGINE_LABEL[e], l.length, run(l)); }).join("");
  // A single engine has nothing to filter; with two or more the block is worth its space.
  $("#engine-filter-block").classList.toggle("hidden", used.length < 2);
}
function renderHostFilter() {
  if (view.host && !state.hosts.some((h) => String(h.id) === view.host)) view.host = "";
  const chip = (id, label, n) => `<button class="chip${(view.host || "") === id ? " on" : ""}" data-host-filter="${id}">${esc(label)} <span>${n}</span></button>`;
  $("#host-filter").innerHTML = chip("", "All", state.recipes.length)
    + state.hosts.map((h) => chip(String(h.id), maskAddr(h.name), state.recipes.filter((r) => r.host_id === h.id).length)).join("");
  $("#host-filter-block").classList.toggle("hidden", !multiHost());
}

function fmtTps(v) { return v >= 100 ? Math.round(v).toLocaleString() : +v.toFixed(1); }

// Live numbers from the server's /metrics (rates since the previous poll), or else from its last
// stats line in the logs (see servermetrics.py / logstats.py); refreshed with the status poll.
const STALE_LOG_S = 30;  // vLLM prints a stats line every ~10 s while busy and none while idle

/* Per-recipe generation-throughput history (client side, sampled at the status poll). */
const sparkHist = new Map();
const SPARK_MAX = 40;   // ~3–4 min at the 5 s poll
function recordMetrics(recipes) {
  const now = Date.now();
  const ids = new Set(recipes.map((r) => r.id));
  for (const id of sparkHist.keys()) if (!ids.has(id)) sparkHist.delete(id);  // deleted recipes don't pile up
  for (const r of recipes) {
    const v = r.metrics?.gen_tps;
    if (!RUNNING.includes(r.status) || v == null) continue;
    let a = sparkHist.get(r.id);
    if (!a) sparkHist.set(r.id, a = []);
    const last = a[a.length - 1];
    if (last && now - last.t < 3000) { last.v = v; last.t = now; }  // coalesce re-renders
    else a.push({ t: now, v });
    if (a.length > SPARK_MAX) a.shift();
  }
}
function sparkline(id) {
  const a = sparkHist.get(id);
  if (!a || a.length < 3) return "";
  const w = 72, h = 16;
  const vs = a.map((p) => p.v);
  const max = Math.max(...vs), min = Math.min(...vs), range = max - min || 1;
  const pts = a.map((p, i) =>
    `${((i / (a.length - 1)) * (w - 2) + 1).toFixed(1)},${(h - 1.5 - ((p.v - min) / range) * (h - 3)).toFixed(1)}`).join(" ");
  const secs = Math.round((a[a.length - 1].t - a[0].t) / 1000);
  const tip = `Output tok/s over the last ~${fmtAge(secs)}\nnow ${fmtTps(a[a.length - 1].v)} · peak ${fmtTps(max)}`;
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><title>${esc(tip)}</title><polyline points="${pts}"/></svg>`;
}

function metricsHtml(r) {
  const m = r.metrics;
  if (!m || !RUNNING.includes(r.status)) return "";
  const parts = [];
  if (m.prompt_tps != null) parts.push(`<span title="Prompt (input) throughput">${fmtTps(m.prompt_tps)} tok/s in</span>`);
  if (m.gen_tps != null) {
    const per = m.running > 1 && m.gen_tps ? ` (≈${fmtTps(m.gen_tps / m.running)}/req)` : "";
    parts.push(`<span title="Generation (output) throughput">${fmtTps(m.gen_tps)} tok/s out${per}</span>`);
  }
  if (m.running != null) parts.push(`<span title="Requests running / waiting">${m.running} req${m.waiting ? ` · +${m.waiting} queued` : ""}</span>`);
  const kvCls = m.kv_cache > 85 ? " hot" : m.kv_cache > 60 ? " warm" : "";
  if (m.kv_cache != null) parts.push(`<span class="kv${kvCls}" title="KV cache usage">${m.kv_cache}% KV</span>`);
  if (m.prefix_hit != null) parts.push(`<span title="Prefix cache hit rate">${m.prefix_hit}% hit</span>`);
  if (!parts.length) return "";
  const stale = m.source === "log" && m.age_s != null && m.age_s > STALE_LOG_S;
  if (stale) parts.push(`<span>${fmtAge(m.age_s)} ago</span>`);
  const title = m.source === "metrics" ? "Live from the server's /metrics, over the last poll interval"
    : `From the server's last stats line in the log${m.age_s != null ? ` (${fmtAge(m.age_s)} ago)` : ""}`;
  const idle = !(m.running > 0) && !(m.waiting > 0) && !(m.prompt_tps > 0) && !(m.gen_tps > 0) && !(m.kv_cache > 0);
  // While idle the zeros are noise: one slim line (💤 idle · 0% KV · 0 tok/s), no chart.
  // The full metrics line + sparkline only appear when there is traffic.
  const body = idle
    ? `<span class="idle-word">idle</span>${m.kv_cache != null ? ` · <span class="kv${kvCls}">${m.kv_cache}% KV</span>` : ""} · 0 tok/s`
    : parts.join(" · ");
  return `<div class="card-metrics mono${stale ? " stale" : ""}${idle ? " idle" : ""}" title="${title}">${idle ? "💤" : "📈"} ${body}${idle ? "" : sparkline(r.id)}</div>`;
}

function fmtAge(s) { return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`; }

// One compact line for a table cell (the model cards use the richer metricsHtml).
function metricsText(m) {
  if (!m) return "";
  const parts = [];
  if (m.gen_tps != null) parts.push(`${fmtTps(m.gen_tps)} tok/s out`);
  if (m.prompt_tps != null) parts.push(`${fmtTps(m.prompt_tps)} tok/s in`);
  if (m.running != null) parts.push(`${m.running} req${m.waiting ? ` +${m.waiting} queued` : ""}`);
  if (m.kv_cache != null) parts.push(`${m.kv_cache}% KV`);
  if (m.prefix_hit != null) parts.push(`${m.prefix_hit}% hit`);
  return parts.join(" · ");
}
function metricsSummary(r) {
  if (!RUNNING.includes(r.status)) return `<span class="muted">–</span>`;
  const m = r.metrics;
  const text = metricsText(m);
  if (!text) return `<span class="muted">waiting…</span>`;
  const stale = m.source === "log" && m.age_s != null && m.age_s > STALE_LOG_S;
  const title = m.source === "metrics" ? "Live from the server's /metrics"
    : `From the server's last stats line in the log${m.age_s != null ? ` (${fmtAge(m.age_s)} ago)` : ""}`;
  return `<span class="mono${stale ? " muted" : ""}" title="${esc(title)}">${esc(text)}</span>`;
}

// What a model card shows for "Model": a container path like /model says nothing, so follow the volume
// it is mounted from and show that folder's name; the full path stays in the tooltip.
function modelShown(r) {
  const model = r.model || "";
  const ids = r.weights_ids ?? (r.weights_id ? [r.weights_id] : []);
  const ws = ids.map((id) => state.weights.find((x) => x.id === id)).filter(Boolean);
  if (ws.length) {
    const desc = ws.map((w) => {
      const path = w.locations[r.host_id];
      return `${w.name} · ${path ? `on this host: ${path}` : "no path set on this host"}`;
    }).join("\n");
    const label = ws.length > 1 ? `${ws[0].name} +${ws.length - 1}` : ws[0].name;
    return { label, title: `Registered weights\n${desc}` };
  }
  if (r.runtime === "docker" && model.startsWith("/")) {
    for (const line of (r.volumes || "").split("\n")) {
      const [src, dst] = line.trim().split(":");
      if (!src || !dst || !(model === dst || model.startsWith(`${dst.replace(/\/$/, "")}/`))) continue;
      const host = src + model.slice(dst.replace(/\/$/, "").length);
      return { label: host.replace(/\/+$/, "").split("/").pop() || model, title: `${model} ← ${host}` };
    }
  }
  if (model.startsWith("/") || model.startsWith("~")) return { label: model.replace(/\/+$/, "").split("/").pop() || model, title: model };
  return { label: model || "–", title: model };
}
// The name clients send as "model" (vLLM/SGLang --served-model-name), when the recipe sets one.
// TensorFold spells the same thing --name.
function servedName(r) {
  const a = r.args || "";
  const clean = (s) => s?.replace(/^['"]|['"]$/g, "") ?? "";
  return clean(a.match(/(?:^|\s)--served-model-name(?:=|\s+)(\S+)/)?.[1])
    || (engineOf(r) === "tensorfold" ? clean(a.match(/(?:^|\s)--name(?:=|\s+)(\S+)/)?.[1]) : "")
    || "";
}
// "vllm/vllm-openai:nightly-3f1bcfd8…" → short enough for a card, full in the tooltip.
function imageShort(image) {
  const [repo, tag = "latest"] = image.split(/:(?=[^/]*$)/);
  const t = tag.length > 18 ? `${tag.slice(0, 16)}…` : tag;
  return `${repo.split("/").pop()}:${t}`;
}

// A copy is named "<original> · <host>": with Blur on, its host part is masked like everywhere else.
function recipeTitle(r) {
  const host = hostName(r.host_id);
  return state.blur && r.copy_of && host ? r.name.split(host).join(maskAddr(host)) : r.name;
}

// Copies on other hosts: on the original how many and whether all match, on a copy whether it matches.
function copiesFact(r) {
  if (r.copy_of) {
    const o = state.recipes.find((x) => x.id === r.copy_of);
    const same = !r.differs?.length;
    return ["Copy of", `${esc(o?.name ?? "?")} ${same ? `<span class="ok" title="Same settings as the original">✓ in sync</span>`
      : `<span class="warn" title="Differs in: ${esc(r.differs.join(", "))}">⟳ differs</span>
         <button class="copy-mini" data-act="sync" title="Take the original's settings">sync</button>`}
      <button class="copy-mini" data-act="unlink" title="Make this an original of its own: syncing no longer changes it">unlink</button>`];
  }
  if (!r.copies?.length) return null;
  const copies = r.copies.map((id) => state.recipes.find((x) => x.id === id)).filter(Boolean);
  const stale = copies.filter((c) => c.differs?.length);
  const where = copies.map((c) => maskAddr(hostName(c.host_id))).join(", ");
  return ["Copies", `<span title="${esc(where)}">on ${copies.length} host${copies.length === 1 ? "" : "s"}</span> ${stale.length
    ? `<span class="warn" title="Differ: ${esc(stale.map((c) => maskAddr(hostName(c.host_id))).join(", "))}">⟳ ${stale.length} differ${stale.length === 1 ? "s" : ""}</span>
       <button class="copy-mini" data-act="sync" title="Give all copies this recipe's settings">sync all</button>`
    : `<span class="ok">✓ in sync</span>`}`];
}

/* ---------------- health findings (health.py) ---------------- */

const SEV_ICON = { warning: "⚠", critical: "✖" };
const liveFindings = (list) => (list || []).filter((f) => !f.muted);
function findingTitle(f) {
  return `${f.title}: ${f.message}` + (f.muted ? `\nMuted until ${fmtTime(f.muted_until)}` : `\nSince ${fmtTime(f.since)}`);
}
// Short chips next to the status pill. Muted findings are hidden completely - muting means "gone",
// not "dimmed". They can still be reviewed in Activity, and a new occurrence of the same rule shows again.
function findingChips(list, short = false) {
  return liveFindings(list).map((f) => `<button type="button" class="hf ${f.severity}"
      data-act="finding" data-key="${esc(f.key)}"
      title="${esc(blurHostText(findingTitle(f)))}">${SEV_ICON[f.severity]} ${esc(blurHostText(short && f.recipe_id ? `${f.label} · ${f.target}` : f.label))}</button>`).join("");
}
// What happened, why, what helps - under the card. Muted findings are not shown at all.
function findingDetails(list) {
  return liveFindings(list).map((f) => `<div class="hf-box ${f.severity}">
      <b>${SEV_ICON[f.severity]} ${esc(f.title)}</b> – ${esc(blurHostText(f.message))}
      ${f.detail ? `<code class="hf-detail">${esc(blurHostText(f.detail))}</code>` : ""}
      <div class="hf-why">${esc(f.hint)}</div>
      <div class="hf-act"><button type="button" class="btn small ghost" data-act="mute" data-key="${esc(f.key)}" title="Hide this finding for 24 hours">Mute 24 h</button></div>
    </div>`).join("");
}
// Host findings plus those of the recipes on that host.
function hostFindings(h) {
  return [...(h.findings || []), ...state.recipes.filter((r) => r.host_id === h.id).flatMap((r) => r.findings || [])];
}
async function muteFinding(key) {
  try {
    await api("/api/health/mute", { method: "POST", body: { key, hours: 24 } });
    toast("Finding hidden for 24 hours", "ok");
    await Promise.all([loadRecipes(), loadHosts()]);
  } catch (e) { toast(e.message, "bad"); }
}

function cardHtml(r) {
  const busy = state.busy.has(r.id);
  const busyLabel = state.busy.get(r.id) ?? "Working…";
  const running = RUNNING.includes(r.status);
  const fit = kindOf(r) === "model" && !running ? fitInfo(r) : null;
  const vars = variantsOf(r);
  const est = estFootprint(r);
  const med = bootMedian(r);
  const booting = !busy && (r.status === "starting" || r.status === "loading");
  const served = servedName(r);
  const active = new Set(view.tags.map((t) => t.toLowerCase()));
  let bootLine = "";
  if (booting) {
    const elapsed = (Date.now() - (startWatch.get(r.id) ?? Date.now())) / 1000;
    bootLine = `<div class="bootline"><span class="start-live mono" title="Time since the start was triggered">⏳ ${fmtDur(elapsed)}</span>`
      + (med ? `<span class="start-hint mono" title="Median time to ready over the last starts">/ ~${fmtDur(med)}</span>`
        + `<span class="bar eta-bar" title="Elapsed vs. typical startup time"><span class="${elapsed > med * 1.5 ? "bar-fill warn" : "bar-fill"}" style="width:${Math.min(100, Math.round(elapsed / med * 100))}%"></span></span>` : "")
      + `</div>`;
  }
  const noWeights = !busy && !running && needsWeights(r);
  const primary = busy ? `<button class="btn small" disabled>${esc(busyLabel)}</button>`
    : running ? `<button class="btn small stop" data-act="stop">■ Stop</button>`
    : noWeights ? `<button class="btn small" data-act="edit" title="Choose which model files this recipe loads">⛁ Pick weights</button>`
    : fit?.primary === "switch" ? `<button class="btn small primary" data-act="switch" title="Stop all other models on this host, free its memory, then start this one">⇄ Switch to</button>`
    : `<button class="btn small go" data-act="start">▶ Start</button>`;
  const facts = [
    est != null ? `<span title="Estimated VRAM footprint${r.est_memory_gb ? "" : " (from the engine's memory fraction)"}">⛁ <b>~${est} GB</b></span>` : "",
    med ? `<span title="Median time from Start to ready (last ${Math.min((state.startTimes[r.id] || []).length, 8)} start${(state.startTimes[r.id] || []).length > 1 ? "s" : ""})">⏱ <b>~${fmtDur(med)}</b></span>` : "",
    `<span title="Host port">:<b>${r.host_port}</b></span>`,
    r.runtime === "process" ? `<span title="Native process, no Docker">⚙ native</span>` : "",
  ].filter(Boolean).join("");
  const servedChip = vars.length
    ? `<span class="served-chip" title="Same served model on ${vars.length + 1} engines – open the card to switch between them">⇄ <b>${esc(served)}</b> · ${vars.length + 1} engines</span>`
    : served && served !== r.name ? `<span class="served-chip">serves <b>${esc(served)}</b></span>` : "";
  return `
      <article class="card lib-card is-${r.status}" data-id="${r.id}" data-engine="${engineOf(r)}" data-color="${esc(r.color || "")}" tabindex="0" draggable="${view.sort === "manual"}">
        <div class="card-head">
          <div class="card-title">${esc(recipeTitle(r))}</div>
          <div class="card-head-right">
            <button class="btn small ghost pin${r.pinned ? " on" : ""}" data-act="pin" title="${r.pinned ? "Unpin: back to normal sort" : "Pin: always keep this recipe on top"}">${r.pinned ? "★" : "☆"}</button>
            ${engineBadge(r)}
          </div>
        </div>
        <div class="status-row"><span class="pill ${busy ? "busy" : r.status}">${busy ? busyLabel : STATUS_LABEL[r.status] ?? r.status}</span>
          ${multiHost() && !groupedByHost() ? `<span class="card-host" title="Runs on this host">⌂ ${esc(maskAddr(hostName(r.host_id)))}</span>` : ""}
          ${findingChips(r.findings)}</div>
        ${r.description ? `<div class="card-desc">${esc(r.description)}</div>` : `<div class="card-desc" title="${esc(modelShown(r).title)}">${esc(modelShown(r).label)}</div>`}
        ${facts ? `<div class="card-facts">${facts}</div>` : ""}
        ${bootLine || (fit?.text ? `<div class="fit-line ${fit.cls}"><span>${fit.primary === "switch" ? "⇄" : fit.cls === "ok" ? "✓" : "⚠"}</span><span>${esc(fit.text)}</span></div>` : "")}
        ${findingDetails(r.findings)}
        <div class="card-actions">${primary}<button class="btn small ghost" data-act="more" title="More actions" aria-label="More actions">⋯</button></div>
        <div class="card-foot">
          ${(r.tags || []).map((t) => `<button class="chip small ${active.has(t.toLowerCase()) ? "on" : ""}" data-tag="${esc(t)}" title="Filter by this tag">${esc(t)}</button>`).join("")}
          ${servedChip}
        </div>
      </article>`;
}

/* Running models get one wide row: endpoint to copy, live metrics, and the stop/restart controls.
 * Status becomes structure (a "Now serving" section), not just a border colour. */
function servingCardHtml(r) {
  const busy = state.busy.has(r.id);
  const busyLabel = state.busy.get(r.id) ?? "Working…";
  const booting = !busy && (r.status === "starting" || r.status === "loading");
  const med = bootMedian(r);
  const url = endpointUrl(r);
  const model = modelShown(r);
  const served = servedName(r);
  let boot = "";
  if (booting) {
    const elapsed = (Date.now() - (startWatch.get(r.id) ?? Date.now())) / 1000;
    boot = `<div class="bootline"><span class="start-live mono" title="Time since the start was triggered">⏳ ${fmtDur(elapsed)}</span>`
      + (med ? `<span class="start-hint mono">/ ~${fmtDur(med)}</span>`
        + `<span class="bar eta-bar" title="Elapsed vs. typical startup time"><span class="${elapsed > med * 1.5 ? "bar-fill warn" : "bar-fill"}" style="width:${Math.min(100, Math.round(elapsed / med * 100))}%"></span></span>` : "")
      + `</div>`;
  }
  const endpoint = `<div class="endpoint-box">${r.status === "ready"
    ? `<a href="${esc(url)}/models" target="_blank" rel="noopener" title="Open the model list">${esc(maskEndpoint(url))}</a>`
    : `<code>${esc(maskEndpoint(url))}</code>`}
    <button class="copy-mini" data-act="copy" title="Copy the endpoint">copy</button></div>`;
  const actions = busy ? `<button class="btn small" disabled>${esc(busyLabel)}</button>`
    : booting ? `${boot}<button class="btn small ghost" data-act="logs" ${r.container ? "" : "disabled"}>Logs</button>`
    : `<button class="btn small stop" data-act="stop">■ Stop</button>
       <div class="row2"><button class="btn small" data-act="restart">↺ Restart</button><button class="btn small ghost" data-act="logs" ${r.container ? "" : "disabled"}>Logs</button></div>
       <button class="btn small ghost" data-act="more">⋯ More</button>`;
  return `
      <article class="card serving-card is-${r.status}" data-id="${r.id}" data-engine="${engineOf(r)}" data-color="${esc(r.color || "")}" tabindex="0">
        <div>
          <div class="sv-title"><span class="card-title">${esc(recipeTitle(r))}</span>${engineBadge(r)}
            <button class="btn small ghost pin${r.pinned ? " on" : ""}" data-act="pin" title="${r.pinned ? "Unpin" : "Pin to top"}">${r.pinned ? "★" : "☆"}</button></div>
          <div class="sv-sub">${esc(model.label)}${served && served !== model.label ? ` · serves <code>${esc(served)}</code>` : ""}${multiHost() ? ` · ⌂ ${esc(maskAddr(hostName(r.host_id)))}` : ""}</div>
          <div class="sv-status"><span class="pill ${busy ? "busy" : r.status}">${busy ? busyLabel : STATUS_LABEL[r.status] ?? r.status}</span>
            ${findingChips(r.findings)}
            ${r.status === "ready" && r.container?.status ? `<span>${esc(r.container.status)}</span>` : ""}</div>
          ${endpoint}
        </div>
        <div class="sv-metrics">${metricsHtml(r) || `<div class="card-metrics idle mono">💤 waiting for metrics…</div>`}</div>
        <div class="sv-actions">${actions}</div>
      </article>`;
}

// Agents (e.g. a Hermes gateway) serve no LLM API: a wide row with what matters for them - running or
// not, the secrets they need, stray copies - instead of a model card's endpoint and engine numbers.
const AGENT_STATUS_LABEL = { ...STATUS_LABEL, ready: "Running", loading: "Starting" };

function agentCardHtml(r) {
  const busy = state.busy.has(r.id);
  const busyLabel = state.busy.get(r.id) ?? "Working…";
  const running = RUNNING.includes(r.status);
  const active = new Set(view.tags.map((t) => t.toLowerCase()));
  const uptime = r.container?.status ? `<span class="muted mono agent-uptime">${esc(r.container.status)}</span>` : "";
  const secrets = Object.entries(r.secrets || {});
  const dups = r.duplicates || [];
  return `
      <article class="card agent-card is-${r.status}" data-id="${r.id}" data-color="${esc(r.color || "")}" tabindex="0">
        <div class="agent-icon" aria-hidden="true">🤖</div>
        <div class="agent-main">
          <div class="agent-title-row">
            <span class="card-title">${esc(recipeTitle(r))}</span>
            <span class="badge agent" title="An agent: uses a model, kept running by “Switch to”">Agent · ${r.runtime === "process" ? "native" : "Docker"}</span>
            ${multiHost() && !groupedByHost() ? `<span class="card-host" title="Runs on this host">⌂ ${esc(maskAddr(hostName(r.host_id)))}</span>` : ""}
            <button class="btn small ghost pin${r.pinned ? " on" : ""}" data-act="pin" title="${r.pinned ? "Unpin: back to normal sort" : "Pin: always keep this recipe on top"}">${r.pinned ? "★" : "☆"}</button>
          </div>
          <div class="status-row"><span class="pill ${busy ? "busy" : r.status}">${busy ? busyLabel : AGENT_STATUS_LABEL[r.status] ?? r.status}</span>${uptime}${findingChips(r.findings)}</div>
          ${r.description ? `<div class="card-desc">${esc(r.description)}</div>` : ""}
          <div class="agent-facts">
            ${r.model ? `<span class="agent-uses" title="The model this agent talks to">uses <b>${esc(r.model)}</b></span>` : ""}
            ${secrets.map(([k, ok]) => ok
              ? `<span class="chip small secret ok" title="Set in the manager's environment on this host (value hidden)">🔑 ${esc(k)} ✓</span>`
              : `<span class="chip small secret bad" title="Not set in the manager's environment on this host: the agent will not get it. Add it to the manager's .env and restart the manager.">🔑 ${esc(k)} ✗ not set</span>`).join("")}
            ${(r.tags || []).map((t) =>
              `<button class="chip small ${active.has(t.toLowerCase()) ? "on" : ""}" data-tag="${esc(t)}" title="Filter by this tag">${esc(t)}</button>`).join("")}
          </div>
          ${copiesFact(r) ? `<div class="agent-copies">${copiesFact(r)[0]}: ${copiesFact(r)[1]}</div>` : ""}
          ${dups.length ? `<div class="agent-warn">⚠ ${dups.length === 1 ? "Another copy" : `${dups.length} other copies`} of this command
            ${dups.length === 1 ? "runs" : "run"} outside the manager (pid ${dups.map(Number).join(", ")}). Two gateways on one bot
            token lose messages: kill ${dups.length === 1 ? "it" : "them"}, then restart this recipe.</div>` : ""}
          ${findingDetails(r.findings)}
        </div>
        <div class="actions">
          ${running
            ? `<button class="btn small stop" data-act="stop" ${busy ? "disabled" : ""}>Stop</button>
               <button class="btn small" data-act="restart" ${busy ? "disabled" : ""}>Restart</button>`
            : `<button class="btn small go" data-act="start" ${busy ? "disabled" : ""}>Start</button>`}
          <button class="btn small ghost" data-act="logs" ${r.container ? "" : "disabled"}>Logs</button>
          <button class="btn small ghost" data-act="edit">Edit</button>
          <button class="btn small ghost" data-act="duplicate">Duplicate</button>
          ${multiHost() ? `<button class="btn small ghost" data-act="copyto" title="Copy to other hosts – kept in sync with this one">Copy to hosts</button>` : ""}
          <button class="btn small ghost danger" data-act="delete" ${running ? "disabled" : ""}>Delete</button>
        </div>
      </article>`;
}

// A section head per kind.
function kindHeadHtml(kind, items) {
  const running = items.filter((r) => RUNNING.includes(r.status)).length;
  const count = `${items.length} ${kind === "agent" ? "agent" : "model"}${items.length === 1 ? "" : "s"}${running ? ` · ${running} running` : ""}`;
  return kind === "agent"
    ? `<div class="kind-head agents"><h3>🤖 Agents <span>${count}</span></h3>
        <span class="kind-sub">Programs that use a model. “Switch to” keeps them running.</span></div>`
    : `<div class="kind-head models"><h3>🧠 Models <span>${count}</span></h3>
        <span class="kind-sub">LLM servers with an OpenAI-compatible API.</span></div>`;
}

// Agents above models: as rows, then as the usual card grid.
function kindsHtml(items, hostId = "") {
  const agents = items.filter((r) => kindOf(r) === "agent");
  const models = items.filter((r) => kindOf(r) === "model");
  return (agents.length ? `<section class="kind-section agents">${kindHeadHtml("agent", agents)}
      <div class="agent-list">${agents.map(agentCardHtml).join("")}</div></section>` : "")
    + (models.length ? `<section class="kind-section models">${kindHeadHtml("model", models)}
      <div class="grid">${models.map(cardHtml).join("")}</div></section>` : "");
}

function renderRecipes() {
  renderToolbar();
  renderBulkBar();
  renderTip();
  const servingSec = $("#serving-sec");
  if (!state.recipes.length) {
    $("#recipes").innerHTML = guideHtml();
    $("#pinned-list").innerHTML = "";
    servingSec.innerHTML = "";
    const ps = $("#pinned-list").closest(".pinned-section");
    if (ps) ps.classList.add("hidden");
    return;
  }
  const list = visibleRecipes();
  // Pinned: always on top, as compact cards (a running pinned recipe keeps its Stop button there).
  const pinned = list.filter((r) => r.pinned);
  const rest = list.filter((r) => !r.pinned);
  const pinnedSection = $("#pinned-list").closest(".pinned-section");
  if (pinnedSection) pinnedSection.classList.toggle("hidden", !pinned.length);
  $("#pinned-list").innerHTML = pinned.length
    ? `<div class="grid">${pinned.map((r) => RUNNING.includes(r.status) && kindOf(r) === "model" ? servingCardHtml(r) : cardHtml(r)).join("")}</div>`
    : "";
  // List view: one dense, sortable table with bulk selection instead of cards.
  if (view.layout === "list") {
    servingSec.innerHTML = "";
    $("#recipes").innerHTML = list.length ? listViewHtml(list) : `<div class="empty">No recipe matches the current filter.</div>`;
    if (drawerId != null) renderDrawer();
    return;
  }
  // Now serving: running models as wide rows with the endpoint and live metrics up front.
  const serving = rest.filter((r) => RUNNING.includes(r.status));
  const stopped = rest.filter((r) => !RUNNING.includes(r.status));
  servingSec.innerHTML = serving.length ? `
    <div class="dash-sec-head"><h2>Now serving</h2><span class="cnt">${serving.length} running · copy an endpoint into any OpenAI-compatible app</span></div>
    ${serving.map((r) => kindOf(r) === "agent" ? agentCardHtml(r) : servingCardHtml(r)).join("")}` : "";
  let html = "";
  if (!view.kind && rest.length < 3 && !rest.some((r) => kindOf(r) === "agent")) {
    html += `<div class="agent-empty">🤖 No agents yet. To add one (e.g. a Hermes gateway), use “Add recipe” with
      <code>kind: agent</code> in a YAML recipe.</div>`;
  }
  const libHead = stopped.length ? `<div class="dash-sec-head"><h2>Model library</h2><span class="cnt">${stopped.length} not running · ▶ Start loads one into memory</span>
    <span class="hint">${view.sort === "manual" ? "drag cards to reorder" : "click a card for details · ⋯ for actions"}</span></div>` : "";
  $("#recipes").innerHTML = html + (stopped.length
    ? libHead + (view.group ? groupedHtml(stopped) : plainCardsHtml(stopped))
    : (list.length ? "" : `<div class="empty">No recipe matches the current filter.</div>`));
  if (drawerId != null) renderDrawer();
}

/* Dense table: every recipe once, sortable columns, bulk selection, primary action per row. */
function listViewHtml(list) {
  const mark = (k) => view.sort === k ? " ▾" : "";
  const allChecked = list.length && list.every((r) => state.bulk.has(r.id));
  return `<div class="table-wrap"><table class="list-view">
    <thead><tr>
      <th><input type="checkbox" id="bulk-all" title="Select all shown" ${allChecked ? "checked" : ""}></th>
      <th data-sort="name">Name${mark("name")}</th>
      <th data-sort="status">Status${mark("status")}</th>
      <th>Serves</th>
      <th data-sort="vram">VRAM${mark("vram")}</th>
      <th data-sort="boot">Boot${mark("boot")}</th>
      <th data-sort="port">Port${mark("port")}</th>
      <th>Endpoint</th><th></th>
    </tr></thead>
    <tbody>${list.map((r) => {
      const running = RUNNING.includes(r.status);
      const busy = state.busy.has(r.id);
      const fit = kindOf(r) === "model" && !running ? fitInfo(r) : null;
      const est = estFootprint(r);
      const med = bootMedian(r);
      const primary = busy ? `<button class="btn small" disabled>${esc(state.busy.get(r.id))}</button>`
        : running ? `<button class="btn small stop" data-act="stop">■ Stop</button>`
        : needsWeights(r) ? `<button class="btn small" data-act="edit" title="Choose which model files this recipe loads">⛁ Pick weights</button>`
        : fit?.primary === "switch" ? `<button class="btn small primary" data-act="switch">⇄ Switch</button>`
        : `<button class="btn small go" data-act="start">▶ Start</button>`;
      return `<tr data-id="${r.id}" class="${running ? "running" : ""}">
        <td><input type="checkbox" data-bulk="${r.id}" ${state.bulk.has(r.id) ? "checked" : ""} title="Select"></td>
        <td><span class="nm">${esc(recipeTitle(r))} ${engineBadge(r)}</span></td>
        <td><span class="pill ${busy ? "busy" : r.status}">${busy ? esc(state.busy.get(r.id)) : STATUS_LABEL[r.status] ?? r.status}</span></td>
        <td class="mono">${esc(servedName(r) || "–")}</td>
        <td class="mono">${est != null ? `~${est} GB` : "–"}</td>
        <td class="mono">${med ? `~${fmtDur(med)}` : "–"}</td>
        <td class="mono">${r.host_port}</td>
        <td class="mono ep">${running ? esc(maskEndpoint(endpointUrl(r))) : "–"} ${running ? `<button class="copy-mini" data-act="copy" title="Copy the endpoint">copy</button>` : ""}</td>
        <td style="white-space:nowrap">${primary} <button class="btn small ghost" data-act="more" title="More actions">⋯</button></td>
      </tr>`;
    }).join("")}</tbody></table></div>`;
}

function renderBulkBar() {
  const bar = $("#bulk-bar");
  const n = state.bulk.size;
  const show = n > 0 && view.layout === "list";
  bar.classList.toggle("hidden", !show);
  bar.innerHTML = show ? `<b>${n} selected</b>
    <button type="button" class="btn small stop" data-bulk-act="stop">■ Stop</button>
    <button type="button" class="btn small ghost danger" data-bulk-act="delete">🗑 Delete</button>
    <button type="button" class="btn small ghost" data-bulk-act="clear" style="margin-left:auto">Clear</button>` : "";
}

// Group by host, or by each recipe's first tag (e.g. the model name); every recipe appears once, and
// each group stacks its agents above its models.
function groupOf(r) {
  if (view.group === "host" || view.group === "host-engine") {
    return { key: String(state.hosts.findIndex((h) => h.id === r.host_id)).padStart(3, "0"),
      label: maskAddr(hostName(r.host_id)), icon: "⌂ ", hostId: r.host_id };
  }
  if (view.group === "engine") return engineGroup(r);
  const tag = r.tags?.[0] ?? "";
  return { key: tag.toLowerCase(), label: tag || "Untagged", icon: "" };
}
function engineGroup(r) {
  if (kindOf(r) === "agent") return { key: "9", label: "Agents", icon: "🤖 ", engine: "agent" };
  const e = engineOf(r);
  return { key: String(ENGINE_ORDER.indexOf(e)), label: ENGINE_LABEL[e], icon: "", engine: e };
}
function bucket(list, fn) {
  const groups = new Map();
  for (const r of list) {
    const g = fn(r);
    if (!groups.has(g.key)) groups.set(g.key, { ...g, items: [] });
    groups.get(g.key).items.push(r);
  }
  return [...groups.keys()].sort((a, b) => (a === "") - (b === "") || a.localeCompare(b, undefined, { numeric: true }))
    .map((k) => groups.get(k));
}
function groupCounts(items) {
  const running = items.filter((r) => RUNNING.includes(r.status)).length;
  const nAgents = items.filter((r) => kindOf(r) === "agent").length;
  const nModels = items.length - nAgents;
  const parts = [nAgents && `${nAgents} agent${nAgents === 1 ? "" : "s"}`, nModels && `${nModels} model${nModels === 1 ? "" : "s"}`].filter(Boolean);
  // Docker and native side by side (e.g. llama.cpp): say how many of each.
  const docker = items.filter((r) => kindOf(r) === "model" && r.runtime !== "process").length;
  const native = items.filter((r) => kindOf(r) === "model" && r.runtime === "process").length;
  const split = docker && native ? ` (${docker} 🐳 · ${native} ⚙)` : "";
  return `${parts.join(" · ")}${split}${running ? ` · ${running} running` : ""}`;
}
// Cards without the Models / Agents headings (the group heading already says which).
function plainCardsHtml(items) {
  const agents = items.filter((r) => kindOf(r) === "agent");
  const models = items.filter((r) => kindOf(r) === "model");
  return (agents.length ? `<div class="agent-list">${agents.map(agentCardHtml).join("")}</div>` : "")
    + (models.length ? `<div class="grid">${models.map(cardHtml).join("")}</div>` : "");
}
function groupSection(g, key, body, level = 3) {
  const collapsed = !!view.collapsed[`${view.group}:${key}`];
  const dot = g.engine && g.engine !== "agent" ? `<span style="color:var(--eng-${g.engine})">${enginePet(g.engine)}</span>` : "";
  return `<section class="group${level > 3 ? " sub" : ""}${collapsed ? " is-collapsed" : ""}" data-gkey="${esc(key)}">
      <h${level} class="group-title" title="Click to ${collapsed ? "expand" : "collapse"}"><span class="group-caret">${collapsed ? "▸" : "▾"}</span>${dot}${g.icon}${esc(g.label)} <span>${groupCounts(g.items)}</span></h${level}>
      <div class="group-body">${body}</div>
    </section>`;
}
// Group by host, engine, host → engine, or each recipe's first tag; every recipe appears once.
function groupedHtml(list) {
  return bucket(list, groupOf).map((g) => {
    let body;
    if (view.group === "host-engine") {
      body = bucket(g.items, engineGroup).map((e) => groupSection(e, `${g.key}/${e.key}`, plainCardsHtml(e.items), 4)).join("");
    } else if (view.group === "engine") {
      body = plainCardsHtml(g.items);
    } else {
      body = kindsHtml(g.items, g.hostId ?? "");
    }
    return groupSection(g, g.key, body);
  }).join("");
}

function toggleTagFilter(tag) {
  if (!tag) view.tags = [];
  else if (view.tags.some((t) => t.toLowerCase() === tag.toLowerCase())) view.tags = view.tags.filter((t) => t.toLowerCase() !== tag.toLowerCase());
  else view.tags = [...view.tags, tag];
  saveView();
  renderRecipes();
}

$("#tag-filter").addEventListener("click", (ev) => {
  const chip = ev.target.closest("[data-tag]");
  if (chip) toggleTagFilter(chip.dataset.tag);
});
$("#recipe-search").addEventListener("input", (ev) => { view.search = ev.target.value; saveView(); renderRecipes(); });
$("#recipe-sort").addEventListener("change", (ev) => { view.sort = ev.target.value; saveView(); renderRecipes(); });
$("#recipe-group").addEventListener("change", (ev) => { view.group = ev.target.value; saveView(); renderRecipes(); });
$("#status-filter").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-status]");
  if (!b) return;
  view.status = b.dataset.status;
  saveView();
  renderRecipes();
});
$("#layout-seg").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-layout]");
  if (!b) return;
  view.layout = b.dataset.layout;
  state.bulk.clear();
  saveView();
  renderRecipes();
});
$("#btn-view-opts").addEventListener("click", () => {
  // While an option is in use the panel stays open (closing it would hide why the list is filtered).
  viewOptsOpen = !(viewOptsOpen || viewOptsChanged());
  if (!viewOptsOpen && viewOptsChanged()) {
    toast("View options stay open while a filter, grouping, sort or list view is in use", "");
  }
  try { localStorage.setItem(VIEW_OPTS_KEY, viewOptsOpen ? "1" : "0"); } catch { /* ignore */ }
  if (!viewOptsOpen) { $("#filter-pop").classList.add("hidden"); $("#btn-filters").setAttribute("aria-expanded", "false"); }
  renderToolbar();
});
// Help on the dashboard: the first-run guide and the "next step" tip.
$("#tab-recipes").addEventListener("click", (ev) => {
  const el = ev.target.closest("[data-guide], [data-tip-tab], [data-tip-done]");
  if (!el) return;
  if (el.dataset.guide === "add") openRecipeWizard();
  else if (el.dataset.tipTab) $(`.tab[data-tab="${el.dataset.tipTab}"]`)?.click();
  else if (el.dataset.tipDone) { dismissTip(el.dataset.tipDone); renderTip(); }
});
$("#btn-filters").addEventListener("click", () => {
  const pop = $("#filter-pop");
  const open = pop.classList.toggle("hidden") === false;
  $("#btn-filters").setAttribute("aria-expanded", String(open));
});
$("#btn-save-view").addEventListener("click", () => {
  const name = prompt("Name this view (current search, filters, grouping, sort and layout):", "My view");
  if (!name?.trim()) return;
  savedViews.push({ name: name.trim(), view: JSON.parse(JSON.stringify(view)) });
  persistSavedViews();
  renderSavedViews();
  toast(`Saved view “${name.trim()}”`, "ok");
});
$("#saved-views").addEventListener("click", (ev) => {
  const del = ev.target.closest("[data-sv-del]");
  if (del) { savedViews.splice(Number(del.dataset.svDel), 1); persistSavedViews(); renderSavedViews(); return; }
  const b = ev.target.closest("[data-sv]");
  if (!b) return;
  const v = savedViews[Number(b.dataset.sv)];
  if (!v) return;
  Object.assign(view, JSON.parse(JSON.stringify(v.view)));
  state.bulk.clear();
  saveView();
  $("#recipe-search").value = view.search;
  renderRecipes();
});
$("#recipe-kind").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-kind]");
  if (!b) return;
  view.kind = b.dataset.kind;
  saveView();
  renderRecipes();
});
$("#host-filter").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-host-filter]");
  if (!b) return;
  view.host = b.dataset.hostFilter;
  saveView();
  renderRecipes();
});
$("#engine-filter").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-engine]");
  if (!b) return;
  view.engine = b.dataset.engine;
  saveView();
  renderRecipes();
});
$("#recipe-search").value = view.search;
if (!SORTS[view.sort]) view.sort = "name";  // e.g. the former "framework" sort
if (!["host", "engine", "host-engine", "tag"].includes(view.group)) view.group = "";

async function runAction(key, path, okMsg, busyLabel = "Working…", opts = {}) {
  state.busy.set(key, busyLabel);
  renderRecipes();
  if (state.tab === "hosts") renderTopology();
  try {
    const res = await api(path, { method: "POST" });
    if (!opts.silent) toast(okMsg ?? res?.message ?? "Done", "ok", opts.undo ?? null);
    return true;
  } catch (e) {
    toast(e.message, "bad");
    return e;
  } finally {
    state.busy.delete(key);
    await resumeJobs();  // a start / switch may have become a pull job on the hub: show it at once
    await loadRecipes();
    loadHosts();
  }
}

// The start request includes the image pull, which can take minutes. Say so instead of "Working…".
async function startBusyLabel(r) {
  if (r.runtime !== "docker" || !r.image) return "Starting…";
  try {
    const c = await api(`/api/images/check?host_id=${r.host_id}&image=${encodeURIComponent(r.image)}`);
    return c.state === "missing" ? "Pulling image…" : "Starting…";
  } catch {
    return "Starting…";
  }
}

// Every RecipeIn field except pinned (set separately below): a PUT replaces the whole recipe, so a
// field missing here would be reset to its default - e.g. weights_id to null, breaking {weights}.
// Kept in sync with RecipeIn by tests/test_ui.py.
const RECIPE_BODY_FIELDS = ["name", "description", "host_id", "runtime", "framework", "image", "model",
  "container_name", "host_port", "container_port", "command", "args", "env", "volumes", "docker_args",
  "gpus", "health_path", "est_memory_gb", "tags", "color", "kind", "weights_id", "weights_ids"];
function recipeBodyFrom(r, overrides = {}) {
  const body = { pinned: !!r.pinned };
  for (const f of RECIPE_BODY_FIELDS) body[f] = r[f];
  return { ...body, ...overrides };
}

$("#recipes").addEventListener("click", handleRecipeCardsClick);
$("#pinned-list").addEventListener("click", handleRecipeCardsClick);
$("#serving-sec").addEventListener("click", handleRecipeCardsClick);
$("#drawer").addEventListener("click", handleRecipeCardsClick);
async function handleRecipeCardsClick(ev) {
  const head = ev.target.closest(".group-title");
  if (head) {
    const key = head.closest(".group").dataset.gkey;
    if (ev.shiftKey) {
      // Shift+click: collapse every group, or expand them all when this one is collapsed.
      const anyOpen = $$(".group", $("#recipes")).some((s) => !s.classList.contains("is-collapsed"));
      for (const s of $$(".group", $("#recipes"))) {
        view.collapsed[`${view.group}:${s.dataset.gkey}`] = anyOpen;
      }
    } else {
      const id = `${view.group}:${key}`;
      view.collapsed[id] = !view.collapsed[id];
    }
    saveView();
    renderRecipes();
    return;
  }
  const chip = ev.target.closest(".card [data-tag], .drawer [data-tag]");
  if (chip) { toggleTagFilter(chip.dataset.tag); return; }
  const btn = ev.target.closest("button[data-act]");
  if (btn) {
    const holder = btn.closest("[data-id]");
    if (!holder) return;
    const id = Number(holder.dataset.id);
    const r = state.recipes.find((x) => x.id === id);
    if (!r) return;
    const act = btn.dataset.act;
    if (act === "start") {
      const res = await runAction(id, `/api/recipes/${id}/start`, null, await startBusyLabel(r));
      if (res instanceof Error && /memory/i.test(res.message) && confirm(`${blurHostText(res.message)}\n\nStart anyway?`)) {
        await runAction(id, `/api/recipes/${id}/start?force=true`, null, "Starting…");
      }
    } else if (act === "stop") {
      const ok = await runAction(id, `/api/recipes/${id}/stop`, null, "Stopping…", { silent: true });
      if (ok === true) toast(`Stopped “${recipeTitle(r)}”`, "ok", {
        label: "Undo", fn: async () => { await runAction(id, `/api/recipes/${id}/start`, `Started “${recipeTitle(r)}” again`, await startBusyLabel(r)); },
      });
    } else if (act === "restart") {
      await runAction(id, `/api/recipes/${id}/restart`, null, "Restarting…");
    } else if (act === "switch") {
      openSwitchDialog(r);
    } else if (act === "more") {
      openOverflowMenu(btn, r);
    } else if (act === "logs") {
      openLogs(r);
    } else if (act === "mute") {
      await muteFinding(btn.dataset.key);
    } else if (act === "finding") {
      btn.closest("[data-id]")?.querySelector(".hf-box")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    } else if (act === "edit") {
      openRecipeEditor(r);
    } else if (act === "copy") {
      const ep = endpointUrl(r);
      try { await navigator.clipboard.writeText(ep); toast("Endpoint copied", "ok"); }
      catch { prompt("Copy the endpoint:", ep); }
    } else if (act === "duplicate") {
      await duplicateRecipe(r);
    } else if (act === "copyto") {
      openCopyTo(r);
    } else if (act === "sync") {
      await syncCopies(r.id);
    } else if (act === "unlink") {
      if (!confirm(`Unlink “${recipeTitle(r)}” from its original? It keeps its settings, and syncing no longer changes it.`)) return;
      try { await api(`/api/recipes/${id}/unlink`, { method: "POST" }); await loadRecipes(); } catch (e) { toast(e.message, "bad"); }
    } else if (act === "pin") {
      try {
        await api(`/api/recipes/${id}`, { method: "PUT", body: recipeBodyFrom(r, { pinned: !r.pinned }) });
        await loadRecipes();
      } catch (e) { toast(e.message, "bad"); }
    } else if (act === "delete") {
      await deleteRecipe(r);
    }
    return;
  }
  // Click on the card / row body itself: open the detail drawer (buttons and links keep their job).
  const body = ev.target.closest(".card, tr[data-id]");
  if (body && !ev.target.closest("#drawer, input, select, textarea, a, button, label")) {
    openDrawer(Number(body.dataset.id));
  }
}

async function duplicateRecipe(r) {
  try {
    const copy = await api(`/api/recipes/${r.id}/duplicate`, { method: "POST" });
    await loadRecipes();
    openRecipeEditor(copy);
  } catch (e) { toast(e.message, "bad"); }
}

// Delete with an Undo that re-creates the recipe from its full body (schedules are gone for good —
// the confirm says so).
async function deleteRecipe(r) {
  if (!confirm(`Delete recipe “${recipeTitle(r)}”? Schedules using it are deleted too.`)) return;
  try {
    const body = recipeBodyFrom(r);
    await api(`/api/recipes/${r.id}`, { method: "DELETE" });
    if (drawerId === r.id) closeDrawer();
    loadRecipes();
    toast("Recipe deleted", "ok", {
      label: "Undo", fn: async () => {
        try { await api("/api/recipes", { method: "POST", body }); await loadRecipes(); toast("Recipe restored", "ok"); }
        catch (e) { toast(e.message, "bad"); }
      },
    });
  } catch (e) { toast(e.message, "bad"); }
}

/* List view: sortable headers, select-all, per-row checkboxes. */
$("#recipes").addEventListener("click", (ev) => {
  const th = ev.target.closest("th[data-sort]");
  if (th) { view.sort = th.dataset.sort; saveView(); renderRecipes(); return; }
  if (ev.target.id === "bulk-all") {
    const list = visibleRecipes();
    if (ev.target.checked) list.forEach((r) => state.bulk.add(r.id)); else state.bulk.clear();
    renderRecipes();
    return;
  }
  const cb = ev.target.closest("input[data-bulk]");
  if (cb) {
    const id = Number(cb.dataset.bulk);
    if (cb.checked) state.bulk.add(id); else state.bulk.delete(id);
    renderBulkBar();
    const all = $("#bulk-all");
    if (all) all.checked = visibleRecipes().every((r) => state.bulk.has(r.id));
  }
});

$("#bulk-bar").addEventListener("click", async (ev) => {
  const b = ev.target.closest("[data-bulk-act]");
  if (!b) return;
  const act = b.dataset.bulkAct;
  const sel = state.recipes.filter((r) => state.bulk.has(r.id));
  if (act === "clear") { state.bulk.clear(); renderRecipes(); return; }
  if (act === "stop") {
    const running = sel.filter((r) => RUNNING.includes(r.status));
    if (!running.length) { toast("Nothing running in the selection", "bad"); return; }
    try {
      await Promise.all(running.map((r) => api(`/api/recipes/${r.id}/stop`, { method: "POST" })));
      state.bulk.clear();
      await loadRecipes(); loadHosts();
      toast(`Stopped ${running.length} recipe${running.length > 1 ? "s" : ""}`, "ok", {
        label: "Undo", fn: async () => {
          for (const r of running) await api(`/api/recipes/${r.id}/start`, { method: "POST" }).catch(() => { /* best effort */ });
          await loadRecipes(); loadHosts();
        },
      });
    } catch (e) { toast(e.message, "bad"); await loadRecipes(); }
  } else if (act === "delete") {
    if (!confirm(`Delete ${sel.length} recipe${sel.length > 1 ? "s" : ""}? Schedules using them are deleted too.`)) return;
    const bodies = sel.map((r) => recipeBodyFrom(r));
    try {
      await Promise.all(sel.map((r) => api(`/api/recipes/${r.id}`, { method: "DELETE" })));
      state.bulk.clear();
      if (sel.some((r) => r.id === drawerId)) closeDrawer();
      await loadRecipes();
      toast(`Deleted ${sel.length} recipe${sel.length > 1 ? "s" : ""}`, "ok", {
        label: "Undo", fn: async () => {
          for (const body of bodies) await api("/api/recipes", { method: "POST", body }).catch(() => { /* best effort */ });
          await loadRecipes();
        },
      });
    } catch (e) { toast(e.message, "bad"); await loadRecipes(); }
  }
});

/* ---------------- detail drawer ----------------
 * Cards stay compact because depth is one click away: facts, variants of the same served model,
 * live metrics, findings and every action. "Edit" opens the full recipe editor (preview, import,
 * export included) rather than a second, weaker form. */
let drawerId = null;
function openDrawer(id) {
  drawerId = id;
  renderDrawer();
  $("#drawer").classList.add("show");
  $("#drawer-scrim").classList.remove("hidden");
}
function closeDrawer() {
  drawerId = null;
  $("#drawer").classList.remove("show");
  $("#drawer-scrim").classList.add("hidden");
}
$("#drawer-scrim").addEventListener("click", closeDrawer);

function renderDrawer() {
  const box = $("#drawer");
  const r = state.recipes.find((x) => x.id === drawerId);
  if (!r) { if (drawerId != null) closeDrawer(); return; }
  const scroll = $(".drawer-body", box)?.scrollTop ?? 0;
  const busy = state.busy.has(r.id);
  const running = RUNNING.includes(r.status);
  const fit = kindOf(r) === "model" && !running ? fitInfo(r) : null;
  const vars = variantsOf(r);
  const model = modelShown(r);
  const served = servedName(r);
  const url = endpointUrl(r);
  const est = estFootprint(r);
  const med = bootMedian(r);
  const facts = [
    ["Model", `<span title="${esc(model.title)}">${esc(model.label)}</span>`],
    served ? ["Served as", `<code>${esc(served)}</code>`] : null,
    ["Engine", `${esc(state.meta?.frameworks[r.framework]?.label ?? r.framework)}${r.runtime === "process" ? " · native process" : " · Docker"}`],
    r.runtime === "docker" && r.image ? ["Image", `<span title="${esc(r.image)}">${esc(imageShort(r.image))}</span>`] : null,
    ["Port", `<span class="mono">${r.host_port}</span>`],
    est != null ? ["Est. VRAM", `~${est} GB`] : null,
    med ? ["Typical boot", `~${fmtDur(med)}`] : null,
    multiHost() ? ["Host", esc(maskAddr(hostName(r.host_id)))] : null,
    copiesFact(r),
    r.container ? [r.runtime === "process" ? "Process" : "Container", `<span title="${esc(r.container_name)}">${esc(r.container.status)}</span>`] : null,
    r.tags?.length ? ["Tags", r.tags.map((t) => `<button class="chip small" data-tag="${esc(t)}" title="Filter by this tag">${esc(t)}</button>`).join(" ")] : null,
  ].filter(Boolean);
  const primary = busy ? `<button class="btn" disabled>${esc(state.busy.get(r.id))}</button>`
    : running ? `<button class="btn stop" data-act="stop">■ Stop</button><button class="btn" data-act="restart">↺ Restart</button>`
    : fit?.primary === "switch" ? `<button class="btn primary" data-act="switch">⇄ Switch to</button>`
    : `<button class="btn go" data-act="start">▶ Start</button>`;
  box.dataset.id = r.id;
  box.innerHTML = `
    <div class="drawer-head"><span class="card-title">${esc(recipeTitle(r))}</span>${engineBadge(r)}
      <button type="button" class="x" id="drawer-close" aria-label="Close details">&times;</button></div>
    <div class="drawer-body">
      <div class="dsec">
        <div class="status-row"><span class="pill ${busy ? "busy" : r.status}">${busy ? esc(state.busy.get(r.id)) : STATUS_LABEL[r.status] ?? r.status}</span>${findingChips(r.findings)}</div>
        ${r.description ? `<p class="card-desc" style="margin:0">${esc(r.description)}</p>` : ""}
        ${fit?.text && fit.primary !== "switch" ? `<div class="fit-line ${fit.cls}"><span>${fit.cls === "ok" ? "✓" : "⚠"}</span><span>${esc(fit.text)}</span></div>` : ""}
        ${findingDetails(r.findings)}
      </div>
      <div class="dsec"><h4>Endpoint</h4>
        <div class="endpoint-box">${r.status === "ready"
          ? `<a href="${esc(url)}/models" target="_blank" rel="noopener">${esc(maskEndpoint(url))}</a>`
          : `<code>${esc(maskEndpoint(url))}</code>`}
          <button class="copy-mini" data-act="copy" title="Copy the endpoint">copy</button></div>
        ${!running ? `<span class="logs-hint">Available once the recipe is running.</span>` : ""}
      </div>
      <div class="dsec"><h4>Facts</h4><dl class="kv">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl></div>
      ${vars.length ? `<div class="dsec"><h4>Variants</h4>
        ${[r, ...vars].map((v) => `<div class="variant-row ${v.id === r.id ? "current" : ""}">
          <span class="vname">${esc(recipeTitle(v))}</span>${engineBadge(v)}<span class="vport mono">:${v.host_port}</span>
          ${v.id === r.id ? `<span class="ok" style="font-size:11px">this one</span>`
            : RUNNING.includes(v.status) ? `<span class="pill ready" style="font-size:10.5px">running</span>`
            : `<button class="btn small primary" data-switch-to="${v.id}" title="Stop the others and start this variant">⇄ Switch</button>`}
        </div>`).join("")}</div>` : ""}
      ${running ? `<div class="dsec"><h4>Live metrics</h4>${metricsHtml(r) || `<span class="logs-hint">waiting for metrics…</span>`}</div>` : ""}
      <div class="dsec"><h4>Logs</h4>
        <button class="btn small ghost" data-act="logs" ${r.container ? "" : "disabled title=\"No logs yet (never started / host offline)\""} style="align-self:flex-start">Open logs →</button></div>
    </div>
    <div class="drawer-foot">${primary}
      <button class="btn ghost" data-act="edit">✎ Edit</button>
      <button class="btn ghost" data-act="duplicate">⧉ Duplicate</button>
      ${multiHost() ? `<button class="btn ghost" data-act="copyto" title="Copy to other hosts – kept in sync">⇉ Copy to hosts</button>` : ""}
      <button class="btn ghost danger" data-act="delete" ${running ? "disabled title=\"Stop it before deleting\"" : ""} style="margin-left:auto" aria-label="Delete">🗑</button>
    </div>`;
  $(".drawer-body", box).scrollTop = scroll;
  $("#drawer-close").addEventListener("click", closeDrawer);
  $$("[data-switch-to]", box).forEach((b) => b.addEventListener("click", () => {
    const v = state.recipes.find((x) => x.id === Number(b.dataset.switchTo));
    if (v) openSwitchDialog(v);
  }));
}

/* ---------------- switch preview ----------------
 * The old confirm() asked one question; this shows the whole deal: what stops, what it frees,
 * how long the boot takes, and whether client apps keep their endpoint. */
let pendingSwitch = null;
function openSwitchDialog(r) {
  pendingSwitch = r;
  const others = runningModelsOn(r.host_id).filter((x) => x.id !== r.id);
  const h = hostById(r.host_id);
  const total = h?.system?.memory?.total_gb ?? 0;
  const used = h?.system?.memory?.used_gb ?? 0;
  const freed = others.reduce((a, o) => a + (estFootprint(o) ?? 0), 0);
  const est = estFootprint(r);
  const med = bootMedian(r);
  const served = servedName(r);
  const sameEp = !!served && others.some((o) => o.host_port === r.host_port && servedName(o) === served);
  const seg = (v, color) => total ? `<span class="vram-seg" style="width:${Math.min(100, v / total * 100).toFixed(1)}%;background:${color}"></span>` : "";
  const beforeSegs = others.map((o) => seg(estFootprint(o) ?? used / others.length, segColor(o))).join("");
  $("#switch-title").textContent = `Switch to ${recipeTitle(r)}?`;
  $("#switch-body").innerHTML = `
    <ol class="switch-steps">
      ${others.length ? `<li><span class="n">1</span><span>Stop <b>${others.map((o) => esc(recipeTitle(o))).join(", ")}</b>${freed ? ` — frees ~${freed} GB of memory` : ""}</span></li>
      <li><span class="n">2</span><span>Drop the page cache so the weights load cleanly</span></li>
      <li><span class="n">3</span><span>Start <b>${esc(recipeTitle(r))}</b>${med ? ` — ready in <b>~${fmtDur(med)}</b> (median of recent starts)` : ""}</span></li>`
      : `<li><span class="n">1</span><span>Start <b>${esc(recipeTitle(r))}</b>${med ? ` — ready in <b>~${fmtDur(med)}</b> (median of recent starts)` : ""}</span></li>`}
    </ol>
    ${total ? `<div class="mem-compare">
      <div class="row"><span class="lab">Now</span><div class="vram-bar">${beforeSegs}</div><span class="val">${used.toFixed(1)} / ${total} GB</span></div>
      ${est != null ? `<div class="row"><span class="lab">After</span><div class="vram-bar">${seg(est, segColor(r))}</div><span class="val">~${est} / ${total} GB</span></div>
      <div class="row"><span class="lab"></span><span class="headroom">✓ ~${Math.max(0, total - est).toFixed(1)} GB headroom after the switch (estimated)</span></div>` : ""}
    </div>` : ""}
    ${sameEp
      ? `<div class="ep-note same">⇄ <span><b>Endpoint unchanged.</b> ${esc(recipeTitle(r))} serves <code>${esc(served)}</code> on port ${r.host_port} — client apps keep the same base URL <code>${esc(maskEndpoint(endpointUrl(r)))}</code> once it is ready.</span></div>`
      : `<div class="ep-note new">→ <span>Endpoint after the switch: <code>${esc(maskEndpoint(endpointUrl(r)))}</code>${served ? ` (serves <code>${esc(served)}</code>)` : ""}. Update your clients, or pick a variant that shares the port.</span></div>`}`;
  $("#dlg-switch").showModal();
}
$("#btn-switch-go").addEventListener("click", async () => {
  const r = pendingSwitch;
  pendingSwitch = null;
  $("#dlg-switch").close();
  if (!r) return;
  const before = runningModelsOn(r.host_id).filter((x) => x.id !== r.id);
  const label = await startBusyLabel(r);
  const ok = await runAction(r.id, `/api/recipes/${r.id}/switch`, null, label === "Pulling image…" ? label : "Switching…", { silent: true });
  if (ok === true) toast(`Switching to “${recipeTitle(r)}”`, "ok", before.length ? {
    label: "Undo", fn: () => runAction(before[0].id, `/api/recipes/${before[0].id}/switch`, `Switching back to “${recipeTitle(before[0])}”`, "Switching back…"),
  } : null);
});

/* ---------------- overflow menu: one primary action on the card, the rest here ---------------- */
function closeOverflowMenu() { $("#overflow-menu")?.remove(); }
function openOverflowMenu(anchor, r) {
  closeOverflowMenu();
  const running = RUNNING.includes(r.status);
  const m = document.createElement("div");
  m.className = "overflow-menu";
  m.id = "overflow-menu";
  m.innerHTML = `
    <button type="button" data-m="logs" ${r.container ? "" : "disabled"}>≣ Logs</button>
    <button type="button" data-m="edit">✎ Edit recipe</button>
    <button type="button" data-m="duplicate">⧉ Duplicate</button>
    ${multiHost() ? `<button type="button" data-m="copyto">⇉ Copy to hosts</button>` : ""}
    <button type="button" data-m="pin">${r.pinned ? "★ Unpin" : "☆ Pin to top"}</button>
    <hr><button type="button" data-m="delete" class="danger" ${running ? "disabled title=\"Stop it before deleting\"" : ""}>🗑 Delete${running ? " (stop first)" : ""}</button>`;
  document.body.appendChild(m);
  const rect = anchor.getBoundingClientRect();
  m.style.top = `${Math.max(8, Math.min(window.innerHeight - m.offsetHeight - 8, rect.bottom + 4))}px`;
  m.style.left = `${Math.max(8, Math.min(window.innerWidth - m.offsetWidth - 8, rect.right - m.offsetWidth))}px`;
  m.addEventListener("click", async (ev) => {
    const b = ev.target.closest("[data-m]");
    if (!b || b.disabled) return;
    closeOverflowMenu();
    const act = b.dataset.m;
    if (act === "logs") openLogs(r);
    else if (act === "edit") openRecipeEditor(r);
    else if (act === "duplicate") await duplicateRecipe(r);
    else if (act === "copyto") openCopyTo(r);
    else if (act === "pin") {
      try { await api(`/api/recipes/${r.id}`, { method: "PUT", body: recipeBodyFrom(r, { pinned: !r.pinned }) }); await loadRecipes(); }
      catch (e) { toast(e.message, "bad"); }
    } else if (act === "delete") await deleteRecipe(r);
  });
  setTimeout(() => document.addEventListener("click", closeOverflowMenu, { once: true }), 0);
}

/* ---------------- inline activity strip: cause and effect on one screen ---------------- */
async function loadDashActivity() {
  try {
    const events = await api("/api/events?limit=4");
    const box = $("#dash-activity");
    box.innerHTML = events.length ? `<h2>Recent activity</h2><ul>${events.map((e) => `
      <li><time>${esc(fmtClock(new Date(e.ts)))}</time>
        <span title="${esc(blurHostText(e.message || e.action))}"><b>${esc(blurHostText(e.target || e.source))}</b> ${esc(blurHostText(e.message || e.action))}</span>
        ${e.source !== "health" ? `<span class="${e.ok ? "ok" : "bad"}">${e.ok ? "✓" : "✗"}</span>` : ""}</li>`).join("")}
      </ul><button type="button" class="more" id="dash-activity-more">View all activity →</button>` : "";
    $("#dash-activity-more")?.addEventListener("click", () => $('.tab[data-tab="activity"]').click());
  } catch { /* keep the last strip */ }
}

/* ---------------- drag to reorder (Sort: custom) ---------------- */
let dragId = null;
document.addEventListener("dragstart", (ev) => {
  const c = ev.target.closest?.(".card[draggable='true']");
  if (!c) return;
  dragId = Number(c.dataset.id);
  c.classList.add("dragging");
  ev.dataTransfer.effectAllowed = "move";
  try { ev.dataTransfer.setData("text/plain", String(dragId)); } catch { /* some browsers require this */ }
});
document.addEventListener("dragend", () => {
  $$(".card.dragging, .card.drag-over").forEach((c) => c.classList.remove("dragging", "drag-over"));
  dragId = null;
});
document.addEventListener("dragover", (ev) => {
  const c = ev.target.closest?.(".card[draggable='true']");
  if (!c || dragId == null) return;
  ev.preventDefault();
  c.classList.add("drag-over");
});
document.addEventListener("dragleave", (ev) => { ev.target.closest?.(".card")?.classList.remove("drag-over"); });
document.addEventListener("drop", (ev) => {
  const c = ev.target.closest?.(".card[draggable='true']");
  if (!c || dragId == null) return;
  ev.preventDefault();
  const target = Number(c.dataset.id);
  if (target !== dragId) {
    const ids = state.recipes.map((r) => r.id);
    const order = view.order.filter((id) => ids.includes(id));
    for (const id of ids) if (!order.includes(id)) order.push(id);
    order.splice(order.indexOf(dragId), 1);
    order.splice(order.indexOf(target), 0, dragId);
    view.order = order;
    saveView();
    renderRecipes();
    toast("Order updated", "ok");
  }
  dragId = null;
});

/* ---------------- recipe editor ---------------- */

const recipeForm = $("#form-recipe");
let editingRecipe = null;
let previewTimer = null;

function recipeFromForm() {
  const f = new FormData(recipeForm);
  const data = Object.fromEntries(f.entries());
  data.host_port = Number(data.host_port) || 0;
  data.container_port = Number(data.container_port) || 0;
  data.est_memory_gb = data.est_memory_gb === "" ? null : Number(data.est_memory_gb);
  data.host_id = data.host_id ? Number(data.host_id) : null;
  data.tags = (data.tags || "").split(",").map((t) => t.trim()).filter(Boolean);
  data.weights_ids = selectedWeightIds();
  data.weights_id = data.weights_ids[0] ?? null;
  return data;
}

// The weights multi-select: read/write the ordered list of selected entry ids.
function selectedWeightIds() {
  return [...$("#sel-weights").selectedOptions].map((o) => Number(o.value)).filter(Boolean);
}
function setSelectedWeightIds(ids) {
  const sel = $("#sel-weights");
  sel.multiple = true;  // index.html may still ship a single-select: JS enables multi-selection itself
  const want = new Set((ids || []).map(Number));
  for (const o of sel.options) o.selected = want.has(Number(o.value));
}

function fillRecipeForm(r) {
  // Runtime first: it decides which frameworks are selectable.
  if (r.runtime) {
    recipeForm.elements.runtime.value = r.runtime;
    renderFrameworkOptions(r.runtime, r.framework);
  }
  for (const el of recipeForm.elements) {
    if (el.name === "weights_ids") continue;  // multi-select: set the selection below
    if (el.name && el.name in r) el.value = Array.isArray(r[el.name]) ? r[el.name].join(", ") : r[el.name] ?? "";
  }
  setSelectedWeightIds(r.weights_ids ?? (r.weights_id ? [r.weights_id] : []));
  syncRuntime();
  markSwatch();
}

function renderFrameworkOptions(runtime, keep) {
  const sel = $("#sel-framework");
  const current = keep ?? sel.value;
  // A recipe may serve its engine in the other runtime (TensorFold from a starter image in Docker);
  // keep that framework selectable, or editing such a recipe would silently move it to the first
  // framework of this runtime.
  sel.innerHTML = Object.entries(state.meta.frameworks)
    .filter(([k, v]) => v.runtime === runtime || k === current)
    .map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join("");
  if ([...sel.options].some((o) => o.value === current)) sel.value = current;
}

// Native processes run directly on the host: no image, volumes, docker flags or second port.
function syncRuntime() {
  const native = recipeForm.elements.runtime.value === "process";
  $$(".docker-only", recipeForm).forEach((el) => el.classList.toggle("hidden", native));
  recipeForm.elements.container_port.required = !native;  // docker needs it; native mirrors host_port
  $("#name-label").textContent = native ? "Process name" : "Container name";
  $("#port-label").textContent = native ? "Port" : "Host port";
  $("#model-hint").textContent = native ? "HF id or local path (~ allowed)" : "HF id or path inside the container";
  if (native) recipeForm.elements.container_port.value = recipeForm.elements.host_port.value;
  if (recipeForm.elements.kind.value === "agent") setKind("agent", false);
}

// Agents have no LLM API: by default no GPU (`--gpus all` fails on machines without NVIDIA) and no
// health check (the port is only a placeholder), so "running" means the process/container is up.
function setKind(kind, adjust) {
  const f = recipeForm.elements;
  f.kind.value = kind;
  $$("#kind-seg button").forEach((b) => b.classList.toggle("on", b.dataset.kind === kind));
  const agent = kind === "agent";
  if (adjust) {
    const preset = state.meta.frameworks[f.framework.value] || {};
    if (agent) {
      if (f.gpus.value.trim() === "all") f.gpus.value = "";
      if (f.health_path.value === (preset.health_path ?? "")) f.health_path.value = "";
    } else if (!f.health_path.value) {
      f.health_path.value = preset.health_path ?? "";
    }
  }
  $("#model-hint").textContent = agent ? "the model it talks to, shown on the card (optional)"
    : f.runtime.value === "process" ? "HF id or local path (~ allowed)" : "HF id or path inside the container";
  f.health_path.placeholder = agent ? "none: running = process/container is up" : "/health";
  $("#port-label").textContent = agent ? "Port (placeholder if it listens on none)" : f.runtime.value === "process" ? "Port" : "Host port";
  const noun = agent ? "agent" : "recipe";
  $("#recipe-title").textContent = editingRecipe ? `Edit ${noun} – ${recipeTitle(editingRecipe)}` : `New ${noun}`;
}

$("#kind-seg").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-kind]");
  if (!b || b.dataset.kind === recipeForm.elements.kind.value) return;
  setKind(b.dataset.kind, true);
  recipeForm.dispatchEvent(new Event("input"));
});

function markSwatch() {
  const current = recipeForm.elements.color.value;
  $$("#swatches .swatch").forEach((b) => b.classList.toggle("on", b.dataset.color === current));
}

$("#swatches").addEventListener("click", (ev) => {
  const b = ev.target.closest(".swatch");
  if (!b) return;
  recipeForm.elements.color.value = b.dataset.color;
  markSwatch();
});

function applyFramework(name, overwriteAll) {
  const p = state.meta.frameworks[name];
  recipeForm.elements.runtime.value = p.runtime;
  renderFrameworkOptions(p.runtime);
  recipeForm.elements.framework.value = name;
  const cur = recipeFromForm();
  const set = (k, v) => { if (overwriteAll || !cur[k]) recipeForm.elements[k].value = v ?? ""; };
  ["image", "command", "container_port", "health_path"].forEach((k) => { recipeForm.elements[k].value = p[k] ?? ""; });
  ["args", "docker_args", "volumes", "env"].forEach((k) => set(k, p[k]));
  syncRuntime();
  setKind(recipeForm.elements.kind.value, true);
  scheduleImageStatus();
}

// Ports are per host: the same port may be used on two different machines.
function recipesOnPort(hostId, port, exceptId) {
  return state.recipes.filter((r) => r.host_id === Number(hostId) && r.host_port === Number(port) && r.id !== exceptId);
}

function nextFreePort(hostId) {
  const used = new Set(state.recipes.filter((r) => r.host_id === Number(hostId)).map((r) => r.host_port));
  let p = 8100;
  while (used.has(p)) p++;
  return p;
}

function updatePortHint() {
  const f = recipeForm.elements;
  const hint = $("#port-hint");
  const port = Number(f.host_port.value);
  if (!port) { hint.textContent = ""; hint.className = "port-hint"; return; }
  const others = recipesOnPort(f.host_id.value, port, editingRecipe?.id);
  const where = multiHost() ? ` on ${maskAddr(hostName(f.host_id.value))}` : "";
  if (!others.length) {
    hint.textContent = `No other recipe uses port ${port}${where}.`;
    hint.className = "port-hint ok";
    return;
  }
  const running = others.filter((r) => RUNNING.includes(r.status));
  hint.textContent = running.length
    ? `Port ${port}${where} is in use by running “${running.map((r) => r.name).join("”, “")}” – this recipe can't start while it runs.`
    : `Also used by “${others.map((r) => r.name).join("”, “")}”${where} – only one of them can run at a time.`;
  hint.className = `port-hint ${running.length ? "bad" : "warn"}`;
}

$("#btn-next-port").addEventListener("click", () => {
  recipeForm.elements.host_port.value = nextFreePort(recipeForm.elements.host_id.value);
  recipeForm.dispatchEvent(new Event("input"));
});

function endpointUrl(r) { return `http://${endpointHost(r.host_id)}:${r.host_port}/v1`; }

/* Ports & endpoints: by default only what is running – the URL to copy is what most people need here.
 * The port is part of the URL; a second model on the same port is flagged next to it. */
let portsAll = false;
try { portsAll = localStorage.getItem("llm.portsAll") === "1"; } catch { /* storage unavailable */ }
// Running but nothing going on: "idle" instead of a row of zeros (the numbers stay in the tooltip).
function portLoad(r) {
  const m = r.metrics;
  if (RUNNING.includes(r.status) && m && metricsText(m) && !m.gen_tps && !m.prompt_tps && !m.running && !m.waiting) {
    return `<span class="muted" title="${esc(metricsText(m))}">idle</span>`;
  }
  return metricsSummary(r);
}
function renderPorts() {
  const order = (r) => state.hosts.findIndex((h) => h.id === r.host_id);
  const all = [...state.recipes].sort((a, b) => order(a) - order(b) || a.host_port - b.host_port || byName(a, b));
  const live = all.filter((r) => RUNNING.includes(r.status));
  const rows = portsAll ? all : live;
  const hidden = all.length - live.length;
  const toggle = $("#ports-all");
  toggle.classList.toggle("hidden", !hidden);
  toggle.setAttribute("aria-pressed", String(portsAll));
  toggle.textContent = portsAll ? "Only running" : `Show all (${hidden} not running)`;
  const multi = multiHost();
  const withLoad = rows.some((r) => kindOf(r) !== "agent" && RUNNING.includes(r.status) && metricsText(r.metrics));
  $("#ports-head").innerHTML = `<tr><th>Model</th><th>Status</th><th>Endpoint</th>${withLoad ? `<th title="Output / input speed, requests, KV cache">Load</th>` : ""}</tr>`;
  const cols = withLoad ? 4 : 3;
  $("#ports").innerHTML = rows.length ? rows.map((r) => {
    const shared = recipesOnPort(r.host_id, r.host_port, r.id);
    const running = RUNNING.includes(r.status);
    const agent = kindOf(r) === "agent";
    const sharedChip = shared.length ? ` <span class="chip small warn-chip" title="Port ${r.host_port} is also used by: ${esc(shared.map((x) => x.name).join(", "))} – only one of them can run at a time">shared port</span>` : "";
    const name = `${agent ? "🤖 " : ""}${esc(r.name)}${multi ? `<br><small class="muted">${esc(maskAddr(hostName(r.host_id)))}</small>` : ""}`;
    const endpoint = agent ? `<span class="muted">agent – no LLM API · port ${r.host_port}</span>${sharedChip}`
      : `${running ? `<a class="mono" href="${esc(endpointUrl(r))}/models" target="_blank" rel="noopener">${esc(maskEndpoint(endpointUrl(r)))}</a>` : `<span class="mono muted">${esc(maskEndpoint(endpointUrl(r)))}</span>`}
        <button class="btn small ghost copy" data-copy="${esc(endpointUrl(r))}" title="Copy endpoint">Copy</button>${sharedChip}`;
    return `<tr>
      <td>${name}</td>
      <td><span class="pill ${r.status}">${(agent ? AGENT_STATUS_LABEL : STATUS_LABEL)[r.status] ?? r.status}</span></td>
      <td>${endpoint}</td>
      ${withLoad ? `<td>${agent ? `<span class="muted">–</span>` : portLoad(r)}</td>` : ""}
    </tr>`;
  }).join("") : `<tr><td colspan="${cols}" class="empty">${all.length ? "Nothing is running right now." : "No recipes yet."}</td></tr>`;
}

$("#ports-all").addEventListener("click", () => {
  portsAll = !portsAll;
  try { localStorage.setItem("llm.portsAll", portsAll ? "1" : "0"); } catch { /* ignore */ }
  renderPorts();
});

$("#ports").addEventListener("click", async (ev) => {
  const b = ev.target.closest("[data-copy]");
  if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copy); toast("Endpoint copied", "ok"); }
  catch { prompt("Copy the endpoint:", b.dataset.copy); }
});

function openRecipeEditor(r, kind = "model", hostId = "") {
  editingRecipe = r;
  recipeForm.reset();
  $("#sel-host").innerHTML = state.hosts.map((h) =>
    `<option value="${h.id}">${esc(maskAddr(h.name))}${h.info ? ` (${esc(PLATFORM[h.info.platform] ?? h.info.platform)})` : h.online ? "" : " (offline)"}</option>`).join("");
  $("#sel-host").closest("label").classList.toggle("hidden", !multiHost());
  $("#recipe-error").textContent = "";
  showRecipeNote([]);
  recipeForm.elements.color.value = "";
  markSwatch();
  setKind(r ? kindOf(r) : kind, false);
  renderWeightOptions();
  if (r) {
    fillRecipeForm(r);
    setKind(kindOf(r), false);
  } else {
    hostId = hostId || view.host || state.hosts.find((h) => h.is_local)?.id;
    recipeForm.elements.host_id.value = hostId ?? "";
    // On a Mac, containers have no GPU access, so a native process is the sensible default.
    const mac = hostPlatform(hostId) === "darwin";
    recipeForm.elements.gpus.value = mac ? "" : "all";
    recipeForm.elements.host_port.value = nextFreePort(recipeForm.elements.host_id.value);
    // A new agent starts as a native process (e.g. `hermes gateway run`); Docker is one click away.
    applyFramework(kind === "agent" || mac ? "process-custom" : "vllm", true);
  }
  // A new recipe usually starts from a command that already works: offer importing it first.
  updateWeightsStatus();
  scheduleImageStatus();
  syncHostNetworkPorts();
  updatePortHint();
  updatePreview();
  $("#dlg-recipe").showModal();
}

// New recipes start in the guided 3-step wizard (weights → engine & port → review);
// "Paste YAML / script instead" inside it hands over to the import dialog, which then
// opens the full editor with the imported recipe.
let importForNew = false;
$("#btn-add-recipe").addEventListener("click", () => { openRecipeWizard(); });

$("#sel-host").addEventListener("change", (e) => {
  updatePortHint();
  updateWeightsStatus();
  scheduleImageStatus();
  // New recipe moved to a Mac: switch to a native process (Docker on macOS has no GPU access).
  if (!editingRecipe && hostPlatform(e.target.value) === "darwin" && recipeForm.elements.runtime.value === "docker"
      && recipeForm.elements.kind.value !== "agent") {
    recipeForm.elements.gpus.value = "";
    applyFramework("process-custom", true);
    updatePreview();
  }
});

$("#sel-runtime").addEventListener("change", (e) => {
  const first = Object.entries(state.meta.frameworks).find(([, v]) => v.runtime === e.target.value)[0];
  const overwrite = !editingRecipe || confirm("Replace arguments and env with this framework's defaults too?");
  applyFramework(first, overwrite);
  updatePreview();
});

$("#sel-framework").addEventListener("change", (e) => {
  const overwrite = !editingRecipe || confirm("Replace arguments, flags, volumes and env with this framework's defaults too?");
  applyFramework(e.target.value, overwrite);
  updatePreview();
});

// With --network host the server listens on the host port directly; keep the two ports equal.
function syncHostNetworkPorts() {
  const f = recipeForm.elements;
  const hostNet = f.runtime.value === "process" || /(^|\s)--(network|net)(=|\s+)host(\s|$)/.test(f.docker_args.value);
  f.container_port.readOnly = hostNet;
  f.container_port.title = hostNet ? "Same as the host port because of --network host" : "";
  if (hostNet) f.container_port.value = f.host_port.value;
}

recipeForm.addEventListener("input", () => {
  syncHostNetworkPorts();
  updatePortHint();
  scheduleImageStatus();
  clearTimeout(previewTimer);
  previewTimer = setTimeout(updatePreview, 250);
});

// One flag per line; docker's own flags (up to the image) and the framework's (after it) in two colours.
function previewHtml(command, image) {
  let inDocker = command.startsWith("docker ") && !!image;
  return command.replace(/ (--?[a-zA-Z])/g, " \\\n  $1").split("\n").map((line) => {
    const cont = / \\$/.test(line);
    const body = cont ? line.slice(0, -2) : line;
    const m = body.match(/^(\s*)(--?[\w.-]+)(.*)$/);
    const html = m ? `${m[1]}<span class="${inDocker ? "dflag" : "flag"}">${esc(m[2])}</span>${esc(m[3])}` : esc(body);
    if (inDocker && ` ${body} `.includes(` ${image} `)) inDocker = false;  // the image ends docker's flags
    return html + (cont ? ' <span class="cont">\\</span>' : "");
  }).join("\n");
}

async function updatePreview() {
  const id = editingRecipe?.id;
  try {
    const res = await api(`/api/recipes/preview${id ? `?recipe_id=${id}` : ""}`, { method: "POST", body: recipeFromForm() });
    $("#recipe-preview").dataset.command = res.command;
    $("#recipe-preview").innerHTML = previewHtml(res.command, recipeForm.elements.image.value.trim());
  } catch (e) {
    $("#recipe-preview").dataset.command = "";
    $("#recipe-preview").textContent = `(incomplete) ${e.message}`;
  }
}

$("#btn-copy-preview").addEventListener("click", async () => {
  const cmd = $("#recipe-preview").dataset.command;
  if (!cmd) return;
  try { await navigator.clipboard.writeText(cmd); toast("Command copied", "ok"); }
  catch { prompt("Copy the command:", cmd); }
});

/* Compact recipe files: the editor's fields as JSON/YAML, for another manager or examples/. */
let exportFormat = "yaml";
let exportSeq = 0;

async function refreshExport() {
  const seq = ++exportSeq;
  const fw = recipeForm.elements.framework.value;
  $("#export-framework").textContent = state.meta?.frameworks?.[fw]?.label || fw || "framework";
  $("#export-text").value = "";
  $("#export-error").textContent = "";
  const id = editingRecipe ? `&recipe_id=${editingRecipe.id}` : "";
  try {
    const text = await api(`/api/recipes/export?format=${exportFormat}${id}`, { method: "POST", body: recipeFromForm() });
    if (seq !== exportSeq) return;
    $("#export-text").value = typeof text === "string" ? text : JSON.stringify(text, null, 2);
    $("#export-error").textContent = "";
  } catch (e) {
    if (seq !== exportSeq) return;
    $("#export-text").value = "";
    $("#export-error").textContent = e.message;
  }
}

$("#btn-export-recipe").addEventListener("click", () => {
  $("#dlg-export").showModal();
  refreshExport();
});

$("#export-format").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-format]");
  if (!b || b.dataset.format === exportFormat) return;
  exportFormat = b.dataset.format;
  $$("#export-format button").forEach((x) => x.classList.toggle("on", x === b));
  refreshExport();
});

$("#btn-export-copy").addEventListener("click", async () => {
  const text = $("#export-text").value;
  if (!text) return;
  try { await navigator.clipboard.writeText(text); toast("Recipe file copied", "ok"); }
  catch { prompt("Copy the recipe file:", text); }
});

$("#btn-export-download").addEventListener("click", () => {
  const text = $("#export-text").value;
  if (!text) return;
  const ext = exportFormat === "json" ? "json" : "yaml";
  const name = (recipeForm.elements.name.value || "recipe").replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
  const blob = new Blob([text], { type: exportFormat === "json" ? "application/json" : "text/yaml" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${name || "recipe"}.${ext}`;
  a.click();
  URL.revokeObjectURL(a.href);
});

$("#btn-export-apply").addEventListener("click", async () => {
  const text = $("#export-text").value.trim();
  if (!text) return;
  const btn = $("#btn-export-apply");
  btn.disabled = true;
  btn.textContent = "Applying…";
  $("#export-error").textContent = "";
  try {
    const res = await api("/api/recipes/import", { method: "POST", body: { text } });
    const r = res.recipe;
    if (editingRecipe) {
      // The file holds the recipe's settings, not a new identity: keep its name and container.
      r.name = editingRecipe.name;
      r.container_name = editingRecipe.container_name;
      r.description = r.description || editingRecipe.description;
      r.est_memory_gb = editingRecipe.est_memory_gb;
      r.color = editingRecipe.color;
    }
    fillRecipeForm(r);
    useRegisteredWeights();
    syncHostNetworkPorts();
    updateWeightsStatus();
    scheduleImageStatus();
    const warnings = (res.warnings || []).filter((w) =>
      !(editingRecipe && w.startsWith("Container name changed to ")));
    showRecipeNote([
      "Applied from the recipe file – review the fields and the command preview, then save.",
      ...warnings.map((w) => `• ${w}`),
    ]);
    $("#dlg-export").close();
    updatePreview();
  } catch (e) {
    $("#export-error").textContent = e.message;
  } finally {
    btn.disabled = false;
    btn.textContent = "Apply to editor";
  }
});

oneSubmit(recipeForm, async (ev) => {
  ev.preventDefault();
  const body = recipeFromForm();
  try {
    let saved;
    if (editingRecipe) {
      saved = await api(`/api/recipes/${editingRecipe.id}`, { method: "PUT", body });
    } else {
      saved = await api("/api/recipes", { method: "POST", body });
    }
    $("#dlg-recipe").close();
    toast("Recipe saved", "ok");
    const copies = editingRecipe ? state.recipes.filter((x) => x.copy_of === editingRecipe.id) : [];
    if (copies.length && confirm(`“${recipeTitle(saved)}” has ${copies.length} cop${copies.length === 1 ? "y" : "ies"} on other hosts. Update ${copies.length === 1 ? "it" : "them"} too?`)) {
      await syncCopies(saved.id);
    }
    const wasRunning = editingRecipe && ["ready", "loading", "starting"].includes(editingRecipe.status);
    if (wasRunning && confirm("This model is running. Restart it now so the changes take effect?")) {
      await runAction(saved.id, `/api/recipes/${saved.id}/restart`);
    } else {
      loadRecipes();
    }
  } catch (e) {
    $("#recipe-error").textContent = e.message;
  }
});

/* ---------------- weights registry ---------------- */

async function loadWeightsList() {
  try { state.weights = (await api("/api/weights?check=false")).weights; } catch { return; }
  renderWeightOptions();
}

function renderWeightOptions() {
  const sel = $("#sel-weights");
  sel.multiple = true;  // the multi-select works even before index.html carries the attribute
  const cur = selectedWeightIds();
  sel.innerHTML = state.weights.map((w) => `<option value="${w.id}">${esc(w.name)}</option>`).join("");
  setSelectedWeightIds(cur.filter((id) => state.weights.some((w) => w.id === id)));
}

const usesWeightsField = (data) => ["model", "volumes", "command", "args", "env"].some((f) => /\{weights(?::[^{}]*)?\}/.test(data[f] || ""));

// Picking weights for a recipe that does not say where they go yet: mount them where the model is read.
function applyWeightsSelection() {
  const f = recipeForm.elements;
  const ids = selectedWeightIds();
  if (!ids.length || usesWeightsField(recipeFromForm())) return;
  const entries = ids.map((id) => state.weights.find((w) => w.id === id)).filter(Boolean);
  if (!entries.length) return;
  if (f.runtime.value === "process") { f.model.value = "{weights}"; return; }
  const clean = (lines) => lines.filter((l, j) => l.trim() || j < lines.length - 1).join("\n");
  if (entries.length === 1) {
    // One entry: mount it where the model is read (the usual {weights}:/model:ro).
    if (!f.model.value.trim().startsWith("/")) f.model.value = "/model";
    const dst = f.model.value.trim().replace(/\/+$/, "");
    const lines = f.volumes.value.split("\n");
    const i = lines.findIndex((l) => l.trim().split(":")[1]?.replace(/\/+$/, "") === dst);
    if (i >= 0) {
      const [, d, ...rest] = lines[i].trim().split(":");
      lines[i] = ["{weights}", d, ...rest].join(":");
    } else {
      lines.unshift(`{weights}:${dst}:ro`);
    }
    f.volumes.value = clean(lines);
    return;
  }
  // Several entries (e.g. a model and its drafter): mount each at /models/<name>, read the first as model.
  const mounts = entries.map((w) => `{weights:${w.name}}:/models/${w.name}:ro`);
  f.volumes.value = clean([...mounts, ...f.volumes.value.split("\n")]);
  if (!f.model.value.trim().startsWith("/")) f.model.value = `/models/${entries[0].name}`;
}

// After an import: if the model's own mount is the path a registered entry has on this host, switch the
// recipe to that entry. Returns the entry's name, or "".
function useRegisteredWeights() {
  const f = recipeForm.elements;
  if (f.runtime.value !== "docker" || selectedWeightIds().length) return "";
  const dst = f.model.value.trim().replace(/\/+$/, "");
  if (!dst.startsWith("/")) return "";
  const lines = f.volumes.value.split("\n");
  const i = lines.findIndex((l) => l.trim().split(":")[1]?.replace(/\/+$/, "") === dst);
  if (i < 0) return "";
  const src = lines[i].trim().split(":")[0].replace(/\/+$/, "");
  const hostId = Number(f.host_id.value) || state.hosts.find((h) => h.is_local)?.id;
  const w = state.weights.find((x) => (x.locations[hostId] || "").replace(/\/+$/, "") === src);
  if (!w) return "";
  const [, d, ...rest] = lines[i].trim().split(":");
  lines[i] = ["{weights}", d, ...rest].join(":");
  f.volumes.value = lines.join("\n");
  setSelectedWeightIds([w.id]);
  return w.name;
}

let weightsCheckSeq = 0;
async function updateWeightsStatus() {
  const box = $("#weights-status");
  const f = recipeForm.elements;
  const ids = selectedWeightIds();
  const hostId = Number(f.host_id.value) || state.hosts.find((h) => h.is_local)?.id;
  const seq = ++weightsCheckSeq;
  const show = (cls, html) => { if (seq === weightsCheckSeq) { box.className = `port-hint ${cls}`; box.innerHTML = html; } };
  if (!ids.length) {
    show(usesWeightsField(recipeFromForm()) ? "bad" : "", usesWeightsField(recipeFromForm())
      ? "✗ This recipe uses {weights} but no weights are selected." : "");
    return;
  }
  const host = esc(maskAddr(hostName(hostId)));
  show("", `Checking ${host}…`);
  const rows = [];
  let worst = "ok";
  for (const id of ids) {
    const w = state.weights.find((x) => x.id === id);
    const label = w ? esc(w.name) : `#${id}`;
    const fix = `<button type="button" class="link" data-edit-weight="${id}" data-host="${hostId}">set the path</button>`;
    try {
      const c = await api(`/api/weights/${id}/hosts/${hostId}`);
      if (c.state === "present") rows.push(`<span class="ok">✓ ${label}</span> <code>${esc(c.path)}</code>`);
      else if (c.state === "unset") { rows.push(`<span class="bad">✗ ${label}</span> no path on ${host} – ${fix}`); worst = "bad"; }
      else if (c.state === "missing") { rows.push(`<span class="bad">✗ ${label}</span> not at <code>${esc(c.location || c.path)}</code> – copy there or ${fix}`); worst = "bad"; }
      else { rows.push(`<span class="warn">? ${label}</span> ${host} could not check <code>${esc(c.path)}</code>${c.error ? ` (${esc(blurHostText(c.error, hostById(hostId)?.url))})` : ""}`); if (worst === "ok") worst = "warn"; }
    } catch (e) {
      rows.push(`<span class="warn">? ${label}</span> ${esc(e.message)}`); if (worst === "ok") worst = "warn";
    }
  }
  show(worst, rows.join("<br>"));
}

let imageCheckSeq = 0;
let imageCheckTimer = null;

async function updateImageStatus() {
  const box = $("#image-status");
  const f = recipeForm.elements;
  const image = f.image.value.trim();
  const hostId = Number(f.host_id.value) || state.hosts.find((h) => h.is_local)?.id;
  const seq = ++imageCheckSeq;
  if (f.runtime.value !== "docker" || !image || !hostId) {
    box.textContent = "";
    box.className = "port-hint";
    return;
  }
  const host = esc(maskAddr(hostName(hostId)));
  box.textContent = `Checking ${host}…`;
  box.className = "port-hint";
  try {
    const c = await api(`/api/images/check?host_id=${hostId}&image=${encodeURIComponent(image)}`);
    if (seq !== imageCheckSeq) return;
    if (c.state === "present") {
      const meta = c.local?.created ? ` · ${imageAge(c.local.created, true)}` : c.local?.size ? ` · ${c.local.size}` : "";
      box.innerHTML = `✓ on ${host}${esc(meta)}`;
      box.className = "port-hint ok";
    } else if (c.state === "missing") {
      const others = (c.other_tags || []).map((t) => t.tag);
      const more = others.length ? ` (local: ${esc(others.slice(0, 4).join(", "))}${others.length > 4 ? ", …" : ""})` : "";
      box.innerHTML = `✗ not on ${host} – Docker pulls it on first start${more}`;
      box.className = "port-hint warn";
    } else {
      box.innerHTML = `? ${host} could not check${c.error ? ` (${esc(blurHostText(c.error, hostById(hostId)?.url))})` : ""}`;
      box.className = "port-hint warn";
    }
  } catch (e) {
    if (seq !== imageCheckSeq) return;
    box.textContent = `? ${e.message}`;
    box.className = "port-hint warn";
  }
}

function scheduleImageStatus() {
  clearTimeout(imageCheckTimer);
  imageCheckTimer = setTimeout(updateImageStatus, 350);
}

$("#sel-weights").addEventListener("change", () => {
  applyWeightsSelection();
  syncHostNetworkPorts();
  updateWeightsStatus();
  updatePreview();
});
$("#weights-status").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-edit-weight]");
  if (b) openWeightEditor(state.weights.find((w) => w.id === Number(b.dataset.editWeight)), Number(b.dataset.host));
});

/* Weights tab: the registry, one column per host. Opening the tab also looks for new model folders. */

let weightsData = null;
let discoverData = null;
let modelsData = null;  // what recipes use: offers folders recipes mount directly under "Found on your hosts"

async function loadWeights() {
  const tbody = $("#weights");
  if (!weightsData) tbody.innerHTML = `<tr><td class="empty">Asking the hosts…</td></tr>`;
  // The folder search is a bonus: when it fails the registry still shows.
  api("/api/weights/discover").then((d) => { discoverData = d; renderDiscover(); }).catch(() => {});
  api("/api/models").then((d) => { modelsData = d; renderDiscover(); }).catch(() => {});
  try {
    weightsData = await api("/api/weights");
  } catch (e) {
    tbody.innerHTML = `<tr><td class="empty">${esc(e.message)}</td></tr>`;
    return;
  }
  renderWeights();
}

function weightCellHtml(w, c) {
  const host = hostById(c.host_id);
  const title = c.state === "unknown" ? blurHostText(c.error || "not reachable", host?.url)
    : c.state === "missing" ? `Not found at ${c.location || c.path}` : c.state === "present" ? c.location || c.path : "";
  const icon = { present: `<span class="ok">✓</span>`, missing: `<span class="bad">✗</span>`, unknown: `<span class="muted">?</span>` }[c.state];
  const size = c.state === "present" && c.size_gb != null ? `<span class="muted" title="Size on this host">${c.size_gb} GB</span>` : "";
  const body = c.path ? `${icon} <code>${esc(c.path)}</code> ${size}` : `<span class="muted">+ set path</span>`;
  return `<button type="button" class="weight-cell ${c.state}" data-weight="${w.id}" data-host="${c.host_id}" title="${esc(title)}">${body}</button>`;
}

// One button that puts the weights on the hosts that lack them: copy when a host has them, else download.
function weightActionHtml(w) {
  if (!w.hosts.some((c) => c.state !== "present")) return "";
  if (w.hosts.some((c) => c.state === "present")) {
    return state.hosts.length > 1 ? `<button class="btn small ghost" data-get-weight="${w.id}" title="Copy from the hosts that have it to the others, over your network">⇉ Copy to other hosts…</button>` : "";
  }
  return `<button class="btn small ghost" data-get-weight="${w.id}" title="Download from Hugging Face on the hosts that don't have it">⬇ Download…</button>`;
}

function renderWeights() {
  if (!weightsData) return;
  const hosts = state.hosts;
  $("#weights-head").innerHTML = `<tr><th>Model</th>${hosts.map((h) => `<th>${esc(maskAddr(h.name))}</th>`).join("")}</tr>`;
  const list = weightsData.weights;
  if (!list.length) {
    $("#weights").innerHTML = `<tr><td colspan="${1 + hosts.length}" class="empty">No models yet. “+ Add” one, download one from Hugging Face, or add a folder found on your hosts (shown above when there is one).</td></tr>`;
    return;
  }
  $("#weights").innerHTML = list.map((w) => `<tr>
      <td><button type="button" class="link weight-name" data-weight="${w.id}" title="Rename, change paths or delete">${esc(w.name)}</button>
        ${w.source ? `<div class="muted mono weight-source">${esc(w.source)}</div>` : ""}
        <span class="weight-actions">${weightActionHtml(w)}</span></td>
      ${hosts.map((h) => `<td>${weightCellHtml(w, w.hosts.find((c) => c.host_id === h.id) || { host_id: h.id, state: "unset" })}</td>`).join("")}
    </tr>`).join("");
}

$("#weights").addEventListener("click", (ev) => {
  const get = ev.target.closest("[data-get-weight]");
  if (get) {
    const w = weightsData.weights.find((x) => x.id === Number(get.dataset.getWeight));
    const have = w.hosts.filter((c) => c.state === "present").map((c) => c.host_id);
    const lacking = w.hosts.filter((c) => c.state !== "present").map((c) => c.host_id);
    if (have.length) {
      openTransfer({ kind: "copy", weight_id: w.id, label: w.name, sources: have }, lacking);
    } else {
      const path = w.hosts.map((c) => c.path).find(Boolean) || "";
      const folder = path.replace(/\/+$/, "").split("/").pop() || (/^[\w.-]+$/.test(w.name) ? w.name : "");
      openTransfer({ kind: "download", repo: w.source, name: folder, weight_id: w.id }, lacking);
    }
    return;
  }
  const b = ev.target.closest("[data-weight]");
  if (b) openWeightEditor(state.weights.find((w) => w.id === Number(b.dataset.weight)), Number(b.dataset.host) || null);
});
$("#btn-new-weight").addEventListener("click", () => openWeightEditor(null));
$("#btn-refresh-models").addEventListener("click", loadWeights);

const normName = (n) => n.toLowerCase().replace(/[^a-z0-9]/g, "");

// Unregistered folders with the same name on several hosts are most likely the same model: one row each.
function unregisteredGroups() {
  const groups = new Map();
  for (const f of discoverData?.unregistered || []) {
    const k = normName(f.name.replace(/\.gguf$/i, ""));
    (groups.get(k) ?? groups.set(k, []).get(k)).push(f);
  }
  return [...groups.values()];
}

// "Found on your hosts": everything that can be added with one click. Hidden when there is nothing.
function renderDiscover() {
  const box = $("#weights-discover");
  const sugg = discoverData?.suggestions || [];
  const unreg = unregisteredGroups();
  const adopt = (modelsData?.models || []).filter((m) => m.adoptable);
  if (!sugg.length && !unreg.length && !adopt.length) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  const host = (id) => esc(maskAddr(hostName(id)));
  const size = (f) => f.size_gb ? ` <span class="muted">${f.size_gb} GB</span>` : "";
  const n = sugg.length + unreg.length + adopt.length;
  box.classList.remove("hidden");
  box.innerHTML = `<h4>Found on your hosts <span class="muted">${n}</span>
      ${n > 1 && sugg.length === n ? `<button class="btn small primary" data-use-all>Use all</button>` : ""}</h4>
    ${sugg.map((s, i) => `<div class="discover-row"><b>${esc(s.name)}</b> is also on ${host(s.host_id)}: <code>${esc(s.path)}</code>${size(s)}
      <button class="btn small primary" data-use="${i}">Use</button></div>`).join("")}
    ${unreg.map((g, i) => `<div class="discover-row">${g[0].kind === "file" ? "📄" : "📁"} <b>${esc(g[0].name)}</b>
      on ${g.map((f) => host(f.host_id)).join(", ")}${g.length === 1 ? `: <code>${esc(g[0].path)}</code>` : ""}${size(g[0])}
      <button class="btn small" data-register="${i}">Add…</button></div>`).join("")}
    ${adopt.map((m, i) => `<div class="discover-row">🧩 <code>${esc(m.model)}</code> is mounted directly by
      ${m.recipes.map((r) => `<b>${esc(r.name)}</b>`).join(", ")}
      <button class="btn small" data-adopt="${i}" title="Add it here and let ${m.recipes.length === 1 ? "this recipe" : "these recipes"} use it on every host">Add…</button></div>`).join("")}`;
}

$("#weights-discover").addEventListener("click", async (ev) => {
  const use = ev.target.closest("[data-use]");
  const all = ev.target.closest("[data-use-all]");
  if (use || all) {
    const list = all ? discoverData.suggestions : [discoverData.suggestions[Number(use.dataset.use)]];
    try {
      for (const s of list) await api(`/api/weights/${s.weight_id}/hosts/${s.host_id}`, { method: "PUT", body: { path: s.path } });
      toast(`${list.length} path${list.length === 1 ? "" : "s"} set`, "ok");
      await afterWeightsChange();
    } catch (e) { toast(e.message, "bad"); }
    return;
  }
  const reg = ev.target.closest("[data-register]");
  if (reg) {
    const g = unregisteredGroups()[Number(reg.dataset.register)];
    const locations = {};
    for (const f of g) if (!(f.host_id in locations)) locations[f.host_id] = f.path;
    openWeightEditor(null, null, { name: g[0].name.replace(/\.gguf$/i, ""), locations });
    return;
  }
  const ad = ev.target.closest("[data-adopt]");
  if (ad) {
    const m = modelsData.models.filter((x) => x.adoptable)[Number(ad.dataset.adopt)];
    const name = prompt(`Add “${m.model}” as a model named:`, m.model.replace(/\/+$/, "").split("/").pop());
    if (name === null) return;
    try {
      const w = await api("/api/weights/adopt", { method: "POST", body: { recipe_ids: m.recipes.map((r) => r.id), name } });
      toast(`Added “${w.name}” – ${m.recipes.length} recipe${m.recipes.length === 1 ? "" : "s"} now use${m.recipes.length === 1 ? "s" : ""} it`, "ok");
      await loadRecipes();
      await afterWeightsChange();
    } catch (e) { toast(e.message, "bad"); }
  }
});

let editingWeight = null;

function openWeightEditor(w, focusHostId = null, prefill = null) {
  editingWeight = w || null;
  const form = $("#form-weight");
  form.reset();
  $("#weight-error").textContent = "";
  $("#weight-title").textContent = w ? w.name : "Add a model";
  form.elements.name.value = w?.name ?? prefill?.name ?? "";
  form.elements.source.value = w?.source ?? "";
  $("#weight-paths").innerHTML = state.hosts.map((h) => `<label class="weight-path">
      <span>${esc(maskAddr(h.name))}${h.is_local ? " <small>this machine</small>" : ""}</span>
      <input class="mono" data-host="${h.id}" value="${esc(w?.locations[h.id] ?? prefill?.locations?.[h.id] ?? "")}" placeholder="~/models/…"></label>`).join("");
  $("#btn-weight-delete").classList.toggle("hidden", !w);
  $("#dlg-weight").showModal();
  const focus = focusHostId && $(`#weight-paths input[data-host="${focusHostId}"]`);
  (focus || form.elements.name).focus();
}

async function afterWeightsChange() {
  await loadWeightsList();
  if (state.tab === "models") loadWeights();  // also refreshes "Found on your hosts"
  if ($("#dlg-recipe").open) updateWeightsStatus();
  renderRecipes();
}

oneSubmit($("#form-weight"), async (ev) => {
  ev.preventDefault();
  const form = ev.target;
  const locations = Object.fromEntries($$("#weight-paths input").map((i) => [i.dataset.host, i.value.trim()]).filter(([, v]) => v));
  const body = { name: form.elements.name.value, source: form.elements.source.value, locations };
  try {
    const saved = editingWeight
      ? await api(`/api/weights/${editingWeight.id}`, { method: "PUT", body })
      : await api("/api/weights", { method: "POST", body });
    $("#dlg-weight").close();
    toast("Saved", "ok");
    await afterWeightsChange();
    // Registered from the recipe editor: pick the new entry there right away.
    if (!editingWeight && $("#dlg-recipe").open && !selectedWeightIds().length) {
      setSelectedWeightIds([saved.id]);
      $("#sel-weights").dispatchEvent(new Event("change"));
    }
  } catch (e) {
    $("#weight-error").textContent = e.message;
  }
});

$("#btn-weight-delete").addEventListener("click", async () => {
  if (!editingWeight || !confirm(`Remove “${editingWeight.name}” from this list? The files stay where they are.`)) return;
  try {
    await api(`/api/weights/${editingWeight.id}`, { method: "DELETE" });
    $("#dlg-weight").close();
    toast("Removed", "ok");
    await afterWeightsChange();
  } catch (e) {
    $("#weight-error").textContent = e.message;
  }
});

/* ---------------- import ---------------- */

function showRecipeNote(lines) {
  const note = $("#recipe-note");
  note.textContent = lines.join("\n");
  note.classList.toggle("hidden", !lines.length);
}

function resetImportReport() {
  $("#import-report").classList.add("hidden");
  $("#import-trust-row").classList.add("hidden");
  $("#import-trust").checked = false;
  $("#import-error").textContent = "";
}

function importBlockingRisks(check) {
  return (check.findings || []).filter((f) => !f.skipped);
}

function renderImportReport(check) {
  const box = $("#import-report");
  const blocking = importBlockingRisks(check);
  const skipped = (check.findings || []).length - blocking.length;
  const head = blocking.length
    ? `${blocking.length} risk${blocking.length === 1 ? "" : "s"} found`
    : skipped
      ? `${skipped} call${skipped === 1 ? "" : "s"} will be skipped during import`
      : "No risky calls found.";
  box.classList.remove("hidden");
  box.innerHTML = `<div class="report-head ${blocking.length ? "bad" : "ok"}">${head}</div>` +
    check.findings.map((f) => `<div class="finding">
        <span class="ln">line ${f.line}</span>
        <span class="msg">${esc(f.message)}</span>
        <code>${esc(f.code)}</code>
      </div>`).join("");
  // Calls the restricted import merely records and skips need no confirmation.
  $("#import-trust-row").classList.toggle("hidden", !blocking.length);
}

async function runImportCheck() {
  const check = await api("/api/recipes/import/check", { method: "POST", body: { text: $("#import-text").value } });
  renderImportReport(check);
  return check;
}

function openImport() {
  resetImportReport();
  $("#import-examples").classList.toggle("hidden", !!editingRecipe);
  $("#dlg-import").showModal();
  $("#import-text").focus();
}
$("#btn-import").addEventListener("click", openImport);
// Closed without importing (Cancel, ×, Esc) while adding: nothing to edit, so the empty editor goes too.
$("#dlg-import").addEventListener("close", () => {
  if (importForNew && !editingRecipe && $("#dlg-recipe").open) $("#dlg-recipe").close();
  importForNew = false;
});

const IMPORT_EXAMPLES = {
  yaml: `# Only settings that differ from the framework preset are needed.
name: qwen3-8b
description: Qwen3 8B served by vLLM
framework: vllm
image: vllm/vllm-openai:latest
model: Qwen/Qwen3-8B        # a Hugging Face id, or: weights: <name in Weights>
port: 8101                  # host port
container_port: 8000        # the server's port inside the container
args: |
  --served-model-name qwen3-8b
  --max-model-len 32768
  --gpu-memory-utilization 0.6
env: |-
  HF_TOKEN
volumes: |-
  ~/.cache/huggingface:/root/.cache/huggingface
health_path: /health
`,
  shell: `#!/usr/bin/env bash
docker run --gpus all -p 8101:8000 \\
  -v ~/.cache/huggingface:/root/.cache/huggingface \\
  vllm/vllm-openai:latest \\
  --model Qwen/Qwen3-8B --max-model-len 32768
`,
};
$("#import-examples").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-example]");
  if (!b) return;
  const t = $("#import-text");
  if (t.value.trim() && !confirm("Replace the text in the box with the example?")) return;
  t.value = IMPORT_EXAMPLES[b.dataset.example];
  resetImportReport();
  t.focus();
});

$("#import-text").addEventListener("input", resetImportReport);

$("#btn-import-check").addEventListener("click", async () => {
  try { await runImportCheck(); } catch (e) { $("#import-error").textContent = e.message; }
});

$("#form-import").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = $("#btn-import-go");
  btn.disabled = true;
  btn.textContent = "Checking…";
  try {
    const check = await runImportCheck();
    const trust = $("#import-trust").checked;
    if (importBlockingRisks(check).length && !trust) {
      $("#import-error").textContent = "Review the risks above and tick the box to import anyway.";
      return;
    }
    btn.textContent = "Importing…";
    const res = await api("/api/recipes/import", { method: "POST", body: { text: $("#import-text").value, trust } });
    const r = res.recipe;
    if (editingRecipe) {
      // Re-importing into an existing recipe keeps its identity.
      r.name = editingRecipe.name;
      r.container_name = editingRecipe.container_name;
      r.description = r.description || editingRecipe.description;
      r.est_memory_gb = editingRecipe.est_memory_gb;
      r.color = editingRecipe.color;
    }
    // Scripts carry no tags; keep whatever the form already has.
    if (!r.tags?.length) r.tags = recipeFromForm().tags;
    // From the wizard's "Paste YAML / script instead": no editor is open yet — open one.
    if (!editingRecipe && !$("#dlg-recipe").open) {
      openRecipeEditor(null, r.kind || "model", r.host_id ?? "");
      importForNew = true;  // cancelling the import now closes the empty editor again
    }
    fillRecipeForm(r);
    const adopted = useRegisteredWeights();
    syncHostNetworkPorts();
    updateWeightsStatus();
    scheduleImageStatus();
    const skipped = res.skipped_calls || [];
    const blockingRisks = importBlockingRisks(res.check || {});
    showRecipeNote([
      "Imported – review the fields and the command preview, then save.",
      ...(adopted ? [`• The model folder is the registered weights “${adopted}”: the volume now uses {weights}.`] : []),
      ...res.warnings.map((w) => `• ${w}`),
      ...(blockingRisks.length ? [`• Script check: ${blockingRisks.length} risk${blockingRisks.length === 1 ? "" : "s"} (confirmed)`] : []),
      ...(skipped.length ? [`• Not executed during import (${skipped.length}):`,
        ...skipped.slice(0, 12).map((s) => `    ${s}`), ...(skipped.length > 12 ? [`    … ${skipped.length - 12} more`] : [])] : []),
    ]);
    importForNew = false;  // keep the editor open with the imported recipe
    $("#dlg-import").close();
    updatePreview();
  } catch (e) {
    $("#import-error").textContent = e.message;
  } finally {
    btn.disabled = false;
    btn.textContent = "Import";
  }
});

/* ---------------- copies on other hosts ---------------- */

async function syncCopies(id) {
  try {
    const res = await api(`/api/recipes/${id}/sync`, { method: "POST" });
    toast(`${res.updated.length} cop${res.updated.length === 1 ? "y" : "ies"} updated`, "ok");
    await loadRecipes();
    const running = res.running.map((rid) => state.recipes.find((x) => x.id === rid)).filter(Boolean);
    if (running.length && confirm(`Running with the old settings: ${running.map((x) => `“${x.name}”`).join(", ")}.\n\nRestart ${running.length === 1 ? "it" : "them"} now?`)) {
      await startRestartJob(running.map((x) => x.id), "Restarting copies");
    }
  } catch (e) { toast(e.message, "bad"); }
}

/* Background jobs: they run on the hub (closing the browser does not stop them); this only shows them. */

const jobs = new Map();
const closedJobs = new Set();  // finished jobs already shown here: resumeJobs does not bring them back
let jobTimer = null;
const JOB_ICON = { waiting: `<span class="muted" title="Waiting for this host">⏸</span>`, running: "⏳",
  ok: `<span class="ok">✓</span>`, failed: `<span class="bad">✗</span>` };
const JOB_DONE = { restart: "started", pull: "pulled", download: "done", copy: "copied", pull_start: "started" };

// Images the hub pulls before a start / switch run as server jobs. Their cards show it from the job list,
// so the state survives a reload, a phone going to sleep or a dropped connection.
const jobBusy = new Set();
function syncJobBusy() {
  const before = [...jobBusy].map((id) => `${id}:${state.busy.get(id)}`).join();
  for (const id of jobBusy) state.busy.delete(id);
  jobBusy.clear();
  for (const j of jobs.values()) {
    if (j.kind !== "pull_start" || j.done || j.spec?.cancelled) continue;
    for (const i of j.items) {
      if (i.state === "ok" || i.state === "failed") continue;
      const m = (i.progress || "").match(/^(\d+)\/(\d+) layers/);
      const pct = m && Number(m[2]) ? ` ${Math.round((100 * Number(m[1])) / Number(m[2]))}%` : "";
      state.busy.set(i.recipe_id, i.pulled ? "Starting…" : `Pulling image…${pct}`);
      jobBusy.add(i.recipe_id);
    }
  }
  const after = [...jobBusy].map((id) => `${id}:${state.busy.get(id)}`).join();
  if (before !== after) renderRecipes();
}

function jobItemState(j, i) {
  if (i.state === "failed") return "failed";
  if (i.state === "waiting") return "waiting";
  if (i.state === "running") return j.kind === "restart" ? "restarting…" : esc(blurHostText(i.progress || "running…").slice(0, 60));
  if (i.message === "already there") return "already there";
  if (i.cancelled) return "pulled, not started";
  const size = (i.progress || "").match(/([\d.]+) GB(?!.*GB)/)?.[1];
  return `${JOB_DONE[j.kind] ?? "done"}${(j.kind === "download" || j.kind === "copy") && size ? ` · ${size} GB` : ""}`;
}

// A job that changes what hosts have: refresh what the open tab shows once it is done.
function afterJob(j) {
  loadRecipes();
  if (j.kind === "download" || j.kind === "copy") afterWeightsChange();
  if (j.kind === "pull" && state.tab === "images") loadImages();
}

function showJob(job) {
  jobs.set(job.id, job);
  renderJobs();
  pollJobs();
}

async function startRestartJob(ids, title) {
  try {
    showJob(await api("/api/jobs/restart", { method: "POST", body: { recipe_ids: ids, title } }));
  } catch (e) { toast(e.message, "bad"); }
}

/* Pull an image / download weights on several hosts: each host does it itself, the panel shows progress. */

let transferSpec = null;

// spec: { kind: "pull", image } or { kind: "download", repo, name, weight_id }; `missing` = host ids to tick.
function openTransfer(spec, missing = []) {
  transferSpec = spec;
  const form = $("#form-transfer");
  form.reset();
  $("#transfer-error").textContent = "";
  const pull = spec.kind === "pull", copy = spec.kind === "copy";
  $("#transfer-title").textContent = pull ? "Pull on hosts" : copy ? `Copy “${spec.label}” to hosts` : "Download from Hugging Face";
  $("#transfer-hint").innerHTML = pull
    ? `Each host runs <code>docker pull ${esc(spec.image)}</code> itself (private registries: <code>docker login</code> there once).`
    : copy ? `Copied host to host over your network – the hub only arranges it. Every host that has the weights serves
        one copy at a time and each finished host joins in, so many hosts are done in a few rounds. Each file is checked
        with SHA-256; files a host already has are skipped, and an interrupted copy continues where it stopped.`
    : `Downloads from Hugging Face (needs <code>hf</code> on the host: <code>pip install -U huggingface_hub</code>; gated
        models: <code>HF_TOKEN</code> in its <code>.env</code>). The model is then added to the Weights tab.`;
  $$(".hf-only", form).forEach((el) => el.classList.toggle("hidden", pull || copy));
  form.elements.once.checked = true;
  form.elements.repo.value = spec.repo ?? "";
  form.elements.name.value = spec.name ?? "";
  $("#transfer-hosts").innerHTML = state.hosts.map((h) => `<label class="copy-host">
      <input type="checkbox" value="${h.id}" ${missing.includes(h.id) ? "checked" : ""} ${h.online ? "" : "disabled"}>
      <span class="copy-host-name">${esc(maskAddr(h.name))}</span>
      <span class="copy-host-check muted">${!h.online ? "offline" : missing.includes(h.id) ? "missing here" : copy ? "has it" : "has it already / not checked"}
        ${transportBadge(h)}</span></label>`).join("");
  updateTransferWarning();
  $("#dlg-transfer").showModal();
}

// Copies (and "download once") send weights between machines: warn when that is not encrypted.
function updateTransferWarning() {
  const box = $("#transfer-warning");
  const spec = transferSpec;
  const ticked = $$("#transfer-hosts input:checked").map((i) => Number(i.value));
  const once = spec.kind === "download" && $("#form-transfer").elements.once.checked && ticked.length > 1;
  const involved = spec.kind === "copy" ? [...ticked, ...(spec.sources || [])] : once ? ticked : [];
  const plain = plainHosts(involved);
  box.classList.toggle("hidden", !plain.length);
  box.innerHTML = plain.length ? `⚠ Not encrypted: ${plain.map((h) => `<b>${esc(maskAddr(h.name))}</b>`).join(", ")}
    ${plain.length === 1 ? "is" : "are"} reached over plain HTTP, so the weights travel readable on the network (the
    SHA-256 check still catches damaged or swapped files). Use Tailscale names (or HTTPS) as host addresses to encrypt it.` : "";
  $("#transfer-once-row").classList.toggle("hidden", spec.kind !== "download");
}
$("#transfer-hosts").addEventListener("change", updateTransferWarning);
$("#form-transfer").elements.once.addEventListener("change", updateTransferWarning);

oneSubmit($("#form-transfer"), async (ev) => {
  ev.preventDefault();
  const f = ev.target.elements;
  const host_ids = $$("#transfer-hosts input:checked").map((i) => Number(i.value));
  if (!host_ids.length) { $("#transfer-error").textContent = "Pick at least one host."; return; }
  try {
    const job = transferSpec.kind === "pull"
      ? await api("/api/jobs/pull", { method: "POST", body: { image: transferSpec.image, host_ids } })
      : transferSpec.kind === "copy"
      ? await api("/api/jobs/copy", { method: "POST", body: { weight_id: transferSpec.weight_id, host_ids } })
      : await api("/api/jobs/download", { method: "POST", body: { repo: f.repo.value.trim(), name: f.name.value.trim(),
        host_ids, weight_id: transferSpec.weight_id ?? null, once: f.once.checked } });
    $("#dlg-transfer").close();
    showJob(job);
  } catch (e) {
    $("#transfer-error").textContent = e.message;
  }
});

$("#btn-download-weights").addEventListener("click", () =>
  openTransfer({ kind: "download" }, state.hosts.filter((h) => h.online).map((h) => h.id)));

function renderJobs() {
  syncJobBusy();
  $("#jobs").innerHTML = [...jobs.values()].map((j) => {
    const done = j.items.filter((i) => i.state === "ok" || i.state === "failed").length;
    return `<div class="job" data-job="${esc(j.id)}">
      <div class="job-head">${j.done ? (j.items.some((i) => i.state === "failed") ? `<span class="bad">✗</span>` : `<span class="ok">✓</span>`) : "⏳"}
        ${esc(j.title)} <span class="muted">${done} / ${j.items.length}</span>
        ${j.done ? `<button type="button" class="x" data-close-job="${esc(j.id)}" title="Close">&times;</button>` : ""}</div>
      ${j.items.map((i) => `<div class="job-item">${JOB_ICON[i.state] ?? ""}
        <span>${i.name ? `${esc(recipeTitle({ ...i, copy_of: 1 }))}${multiHost() ? ` <span class="muted">⌂ ${esc(maskAddr(hostName(i.host_id)))}</span>` : ""}`
          : `⌂ ${esc(maskAddr(hostName(i.host_id)))}`}</span>
        <span class="muted">${jobItemState(j, i)}</span>
        ${i.state === "failed" ? `<span class="job-msg bad">${esc(blurHostText(i.message))}</span>` : ""}</div>`).join("")}
    </div>`;
  }).join("");
}

let jobsPolling = false;
async function pollJobs() {
  clearTimeout(jobTimer);
  if (jobsPolling) return;  // one loop at a time: showJob/resumeJobs must not stack a second one
  const open = [...jobs.values()].filter((j) => !j.done);
  if (!open.length) return;
  jobsPolling = true;
  try {
    for (const j of open) {
      try {
        const fresh = await api(`/api/jobs/${j.id}`);
        jobs.set(j.id, fresh);
        if (fresh.done) {
          const failed = fresh.items.filter((i) => i.state === "failed").length;
          toast(`${fresh.title}: ${failed ? `${failed} failed` : `all ${JOB_DONE[fresh.kind] ?? "done"}`}`, failed ? "bad" : "ok");
          afterJob(fresh);
          closedJobs.add(fresh.id);
          if (closedJobs.size > 20) closedJobs.delete(closedJobs.values().next().value);  // bounded
          // Successful jobs close themselves; failed ones stay until closed, so the reason can be read.
          if (!failed) setTimeout(() => { jobs.delete(fresh.id); renderJobs(); }, 30000);
        }
      } catch (e) {
        // 404: the manager restarted and the job is gone. Anything else (network down while the computer
        // slept, hub busy) is temporary: keep the job and ask again.
        if (e.status === 404) jobs.delete(j.id);
      }
    }
    renderJobs();
  } finally { jobsPolling = false; }
  if (!document.hidden) jobTimer = setTimeout(pollJobs, 1500);  // hidden tab: resume via visibilitychange
}

$("#jobs").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-close-job]");
  if (b) { jobs.delete(b.dataset.closeJob); closedJobs.add(b.dataset.closeJob); renderJobs(); }
});

const RECENT_JOB_MS = 60 * 60 * 1000;

// Show jobs the hub runs that this page does not know yet: after a reload or a sleeping computer, and jobs
// started elsewhere (another browser, the phone). Also jobs that finished in the last hour while nobody
// looked, so a failed copy still shows its reason; each finished job is shown once.
async function resumeJobs() {
  let list;
  try { list = await api("/api/jobs"); } catch { return; }
  let added = false;
  for (const j of list) {
    if (jobs.has(j.id) || closedJobs.has(j.id)) continue;
    if (j.done && !(j.finished && Date.now() - Date.parse(j.finished) < RECENT_JOB_MS)) continue;
    jobs.set(j.id, j);
    added = true;
    if (j.done) {
      closedJobs.add(j.id);
      if (!j.items.some((i) => i.state === "failed")) setTimeout(() => { jobs.delete(j.id); renderJobs(); }, 30000);
    }
  }
  if (!added) return;
  renderJobs();
  pollJobs();
}

let copyFrom = null;

async function openCopyTo(r) {
  copyFrom = r.copy_of ? state.recipes.find((x) => x.id === r.copy_of) || r : r;
  $("#copy-title").textContent = `Copy “${recipeTitle(copyFrom)}” to other hosts`;
  $("#copy-error").textContent = "";
  const hosts = state.hosts.filter((h) => h.id !== copyFrom.host_id);
  const box = $("#copy-hosts");
  box.innerHTML = hosts.map((h) => `<label class="copy-host"><input type="checkbox" value="${h.id}">
      <span class="copy-host-name">${esc(maskAddr(h.name))}${h.online ? "" : " <small>(offline)</small>"}</span>
      <span class="copy-host-check muted" data-check="${h.id}">checking…</span></label>`).join("")
    || `<div class="muted">No other hosts: add them in the Hosts tab.</div>`;
  $("#dlg-copy").showModal();
  if (!hosts.length) return;
  try {
    const res = await api(`/api/recipes/${copyFrom.id}/copies/check`, { method: "POST", body: { host_ids: hosts.map((h) => h.id) } });
    for (const c of res.hosts) {
      const bits = [];
      if (c.existing_copy) bits.push(`<span class="ok">has a copy – will be updated</span>`);
      const wlist = c.weights_all || (c.weights ? [c.weights] : []);
      for (const w of wlist) {
        const nm = wlist.length > 1 && w.name ? ` ${esc(w.name)}` : "";
        bits.push(w.state === "present" ? `<span class="ok">✓ weights${nm}</span>`
          : w.state === "unset" ? `<span class="bad">✗ weights${nm}: no path – set it in the Weights tab</span>`
          : w.state === "missing" ? `<span class="bad">✗ weights${nm} not at ${esc(w.location || w.path)}</span>` : `<span class="muted">? weights${nm}</span>`);
      }
      if (c.image) bits.push(c.image === "present" ? `<span class="ok">✓ image</span>`
        : c.image === "missing" ? `<span class="warn">image not there yet – pulled on first start</span>` : `<span class="muted">? image</span>`);
      if (c.port_users.length) bits.push(`<span class="warn">port ${copyFrom.host_port} also used by ${esc(c.port_users.join(", "))}</span>`);
      if (c.error) bits.push(`<span class="muted">${esc(blurHostText(c.error, hostById(c.host_id)?.url))}</span>`);
      const cell = box.querySelector(`[data-check="${c.host_id}"]`);
      if (cell) cell.innerHTML = bits.join(" · ") || `<span class="ok">✓ ready</span>`;
      if (cell && c.existing_copy) cell.closest("label").querySelector("input").checked = true;
    }
  } catch (e) {
    $("#copy-error").textContent = e.message;
  }
}

oneSubmit($("#form-copy"), async (ev) => {
  ev.preventDefault();
  const ids = $$("#copy-hosts input:checked").map((i) => Number(i.value));
  if (!ids.length) { $("#copy-error").textContent = "Pick at least one host."; return; }
  try {
    const res = await api(`/api/recipes/${copyFrom.id}/copies`, { method: "POST", body: { host_ids: ids } });
    $("#dlg-copy").close();
    const made = [...res.created, ...res.updated];
    const where = made.map((r) => maskAddr(hostName(r.host_id))).join(", ");
    toast(`${res.created.length} cop${res.created.length === 1 ? "y" : "ies"} created${res.updated.length ? `, ${res.updated.length} updated` : ""}${where ? ` on ${where}` : ""}`, "ok");
    await loadRecipes();
    // A host filter, search or collapsed group can hide the new copy: clear what would hide it.
    revealRecipes(made.map((r) => r.id));
  } catch (e) {
    $("#copy-error").textContent = e.message;
  }
});

function revealRecipes(ids) {
  const wanted = state.recipes.filter((r) => ids.includes(r.id));
  if (!wanted.length) return;
  const visible = new Set(visibleRecipes().map((r) => r.id));
  if (wanted.some((r) => !visible.has(r.id))) {
    view.host = "";
    view.engine = "";
    view.kind = "";
    view.search = "";
    view.tags = [];
    view.collapsed = {};
    $("#recipe-search").value = "";
    saveView();
    renderRecipes();
  }
  requestAnimationFrame(() => {
    const card = wanted.map((r) => $(`.card[data-id="${r.id}"]`, $("#recipes"))).find(Boolean);
    if (card) card.scrollIntoView({ block: "center", behavior: "smooth" });
  });
}

/* ---------------- logs ---------------- */

let logSource = null;
let logLines = [];
const MAX_LOG_LINES = 20000;

function logClass(line) {
  if (/\b(ERROR|CRITICAL|Traceback|Exception)\b/.test(line)) return "err";
  if (/\bWARN(ING)?\b/.test(line)) return "warn";
  return "";
}

function renderLogs() {
  const filter = $("#logs-filter").value.toLowerCase();
  const lines = filter ? logLines.filter((l) => l.toLowerCase().includes(filter)) : logLines;
  $("#logs").innerHTML = lines.map((l) => {
    const c = logClass(l);
    const text = esc(blurHostText(l));  // engine logs carry host names and IPs too
    return c ? `<span class="${c}">${text}</span>` : text;
  }).join("\n");
  if ($("#logs-follow").checked) $("#logs").scrollTop = $("#logs").scrollHeight;
}

let renderPending = false;
function scheduleLogRender() {
  if (renderPending) return;
  renderPending = true;
  requestAnimationFrame(() => { renderPending = false; renderLogs(); });
}

let logRetries = 0, logRetryTimer = null, logRecipeId = null;
function openLogs(r) {
  closeLogStream();
  logLines = [];
  $("#logs-title").textContent = `Logs – ${recipeTitle(r)}`;
  $("#logs").textContent = "";
  $("#logs-state").textContent = "connecting";
  $("#logs-state").className = "pill loading";
  $("#dlg-logs").showModal();
  $("#dlg-logs").dataset.name = r.container_name;
  $("#dlg-logs").dataset.runtime = r.runtime || "docker";
  logRetries = 0;
  connectLogStream(r.id);
}

function connectLogStream(id) {
  logRecipeId = id;
  logSource = new EventSource(`/api/recipes/${id}/logs/stream?tail=1000`);
  logSource.onopen = () => {
    logRetries = 0;
    $("#logs-state").textContent = "live"; $("#logs-state").className = "pill ready";
  };
  logSource.onmessage = (e) => {
    logLines.push(e.data);
    if (logLines.length > MAX_LOG_LINES) logLines.splice(0, logLines.length - MAX_LOG_LINES);
    scheduleLogRender();
  };
  logSource.addEventListener("end", () => {
    $("#logs-state").textContent = $("#dlg-logs").dataset.runtime === "process" ? "process stopped" : "container stopped";
    $("#logs-state").className = "pill";
    closeLogStream();
  });
  logSource.onerror = () => {
    if (!logSource) return;
    logSource.close(); logSource = null;
    // A network blip should not end the live logs: retry a few times with backoff (the stream
    // re-sends its tail, so start the buffer fresh). After that, say so instead of failing silently.
    if (logRetries < 3) {
      logRetries++;
      $("#logs-state").textContent = `reconnecting… (${logRetries}/3)`;
      $("#logs-state").className = "pill loading";
      logRetryTimer = setTimeout(() => {
        if (!$("#dlg-logs").open) return;
        logLines = [];
        connectLogStream(logRecipeId);
      }, 1000 * logRetries);
    } else {
      $("#logs-state").textContent = "disconnected";
      $("#logs-state").className = "pill failed";
      $("#logs-state").title = "Connection lost — check the hub and your login, then reopen the logs.";
    }
  };
}

function closeLogStream() {
  clearTimeout(logRetryTimer);
  if (logSource) { logSource.close(); logSource = null; }
}

$("#dlg-logs").addEventListener("close", closeLogStream);
$("#logs-filter").addEventListener("input", renderLogs);
$("#logs-clear").addEventListener("click", () => { logLines = []; renderLogs(); });
$("#logs-download").addEventListener("click", () => {
  const blob = new Blob([logLines.join("\n")], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${$("#dlg-logs").dataset.name || "model"}.log`;
  a.click();
  URL.revokeObjectURL(a.href);
});

/* ---------------- schedules ---------------- */

const scheduleForm = $("#form-schedule");
let editingSchedule = null;

$("#days").innerHTML = DAYS.map((d, i) => `<label><input type="checkbox" value="${i}" checked> ${d}</label>`).join("");

function describeCron(cron) {
  const m = /^(\d{1,2}) (\d{1,2}) \* \* ([\d,*-]+)$/.exec(cron || "");
  if (!m) return null;
  const time = `${m[2].padStart(2, "0")}:${m[1].padStart(2, "0")}`;
  let days;
  if (m[3] === "*") days = [0, 1, 2, 3, 4, 5, 6];
  else {
    days = [];
    for (const part of m[3].split(",")) {
      const [a, b] = part.split("-").map(Number);
      if (b === undefined) days.push(a % 7);
      else for (let i = a; i <= b; i++) days.push(i % 7);
    }
  }
  return { time, days: [...new Set(days)].sort() };
}

function cronLabel(cron) {
  const d = describeCron(cron);
  if (!d) return `cron ${cron}`;
  const days = d.days.length === 7 ? "every day" : d.days.join() === "1,2,3,4,5" ? "weekdays" : d.days.map((i) => DAYS[i]).join(", ");
  return `${days} at ${d.time}`;
}

function actionLabel(s) {
  const a = state.meta.actions[s.action]?.label ?? s.action;
  if (!s.recipe_id) return multiHost() ? `${a} – ${s.host_id ? maskAddr(hostName(s.host_id)) : "all hosts"}` : a;
  const r = state.recipes.find((x) => x.id === s.recipe_id);
  const where = multiHost() && r ? ` (${maskAddr(hostName(r.host_id))})` : "";
  return `${a.split(" (")[0]}: ${r ? r.name : `#${s.recipe_id}`}${where}`;
}

async function loadSchedules() {
  try {
    state.schedules = await api("/api/schedules");
  } catch (e) { toast(e.message, "bad"); return; }
  try { state.schedPaused = (await api("/api/settings")).schedules_paused; } catch { /* keep last */ }
  renderSchedPause();
  loadTimeline();
  const tbody = $("#schedules");
  if (!state.schedules.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty">No schedules yet.</td></tr>`;
    return;
  }
  tbody.innerHTML = state.schedules.map((s) => `
    <tr data-id="${s.id}">
      <td><input type="checkbox" data-act="toggle" ${s.enabled ? "checked" : ""}></td>
      <td>${esc(s.name)}</td>
      <td>${esc(actionLabel(s))}</td>
      <td>${esc(s.cron ? cronLabel(s.cron) : `once ${fmtTime(s.run_at)}`)}</td>
      <td>${s.enabled ? esc(fmtTime(s.next_run)) : "–"}</td>
      <td class="msg">${s.last_run ? `<span class="${s.last_ok ? "ok" : "bad"}">${s.last_ok ? "✓" : "✗"}</span> ${esc(fmtTime(s.last_run))}<br><small>${esc(s.last_message || "")}</small>` : "–"}</td>
      <td style="white-space:nowrap">
        <button class="btn small ghost" data-act="run">Run now</button>
        <button class="btn small ghost" data-act="duplicate">Duplicate</button>
        <button class="btn small ghost" data-act="edit">Edit</button>
        <button class="btn small ghost danger" data-act="delete">Delete</button>
      </td>
    </tr>`).join("");
}

function scheduleBody(s, overrides = {}) {
  return { name: s.name, action: s.action, recipe_id: s.recipe_id, cron: s.cron, run_at: s.run_at, enabled: !!s.enabled,
           host_id: s.host_id, ...overrides };
}

$("#schedules").addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-act]");
  if (!el) return;
  const id = Number(el.closest("tr").dataset.id);
  const s = state.schedules.find((x) => x.id === id);
  try {
    if (el.dataset.act === "toggle") {
      await api(`/api/schedules/${id}`, { method: "PUT", body: scheduleBody(s, { enabled: el.checked }) });
    } else if (el.dataset.act === "run") {
      if (!confirm(`Run “${s.name}” now?`)) return;
      el.disabled = true;
      const res = await api(`/api/schedules/${id}/run`, { method: "POST" });
      toast(res.message, "ok");
      loadRecipes();
    } else if (el.dataset.act === "duplicate") {
      let i = 1;
      const names = new Set(state.schedules.map((x) => x.name));
      while (names.has(`${s.name} (copy ${i})`)) i += 1;
      await api("/api/schedules", { method: "POST", body: scheduleBody(s, { name: `${s.name} (copy ${i})` }) });
      toast("Schedule duplicated — adjust and save, or just use it as is", "ok");
    } else if (el.dataset.act === "edit") {
      openScheduleEditor(s);
      return;
    } else if (el.dataset.act === "delete") {
      if (!confirm(`Delete schedule “${s.name}”?`)) return;
      await api(`/api/schedules/${id}`, { method: "DELETE" });
    }
  } catch (e) {
    toast(e.message, "bad");
  }
  loadSchedules();
});

/* Master pause for all schedules. */
function renderSchedPause() {
  const b = $("#btn-sched-pause");
  b.textContent = state.schedPaused ? "▶ Resume all" : "⏸ Pause all";
  b.classList.toggle("paused-on", !!state.schedPaused);
  b.title = state.schedPaused ? "Schedules are paused – click to let them fire again" : "Stop all schedules from firing (manual actions keep working)";
  $("#sched-paused-hint").classList.toggle("hidden", !state.schedPaused);
}
$("#btn-sched-pause").addEventListener("click", async () => {
  try {
    const res = await api("/api/settings", { method: "PUT", body: { schedules_paused: !state.schedPaused } });
    state.schedPaused = res.schedules_paused;
    toast(state.schedPaused ? "All schedules paused" : "All schedules resumed", "ok");
    renderSchedPause();
    loadSchedules();
  } catch (e) { toast(e.message, "bad"); }
});

function syncScheduleForm() {
  const needs = state.meta.actions[$("#sel-action").value]?.needs_recipe;
  $("#lbl-recipe").classList.toggle("hidden", !needs);
  $("#lbl-host").classList.toggle("hidden", needs || !multiHost());
  const when = $("#sel-when").value;
  $$(".when", scheduleForm).forEach((el) => el.classList.toggle("hidden", el.dataset.when !== when));
}

/* One-shot schedule times are the hub's wall clock (scheduler.parse_time reads naive times in the
 * hub's zone). The editor therefore renders and sends them in that zone, not the browser's: the
 * offset comes from meta.timezone, e.g. "CET (UTC+01:00)". Without a parseable offset it falls back
 * to the browser's local time, as before. Roundtrip is guarded by tests/test_ui.py. */
function hubOffsetMinutes() {
  const m = /UTC([+-]\d{2}):(\d{2})/.exec(state.meta?.timezone || "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
function toLocalInput(iso) {
  const pad = (n) => String(n).padStart(2, "0");
  const off = hubOffsetMinutes();
  // A stored naive time already is hub wall time; only aware instants need shifting.
  const naive = iso && !/(?:[+-]\d{2}:?\d{2}|Z)$/.test(iso);
  const d = iso ? new Date(iso) : new Date(Date.now() + 3600e3);
  if (off == null || naive) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  const w = new Date(d.getTime() + off * 60000);  // hub wall clock = instant + offset, read as UTC
  return `${w.getUTCFullYear()}-${pad(w.getUTCMonth() + 1)}-${pad(w.getUTCDate())}T${pad(w.getUTCHours())}:${pad(w.getUTCMinutes())}`;
}
// Send the picked wall time with the hub's offset, so the hub keeps the intended instant even when
// the browser is in another zone; a value that already carries an offset (or no known hub offset)
// goes through unchanged.
function runAtFromInput(value) {
  const off = hubOffsetMinutes();
  if (off == null || !value || /(?:[+-]\d{2}:?\d{2}|Z)$/.test(value)) return value;
  const abs = Math.abs(off);
  return `${value}${off < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

function openScheduleEditor(s) {
  editingSchedule = s;
  scheduleForm.reset();
  $("#schedule-error").textContent = "";
  $("#schedule-title").textContent = s ? "Edit schedule" : "New schedule";
  $("#sel-recipe").innerHTML = state.recipes.map((r) =>
    `<option value="${r.id}">${kindOf(r) === "agent" ? "🤖 " : ""}${esc(r.name)}${multiHost() ? ` – ${esc(maskAddr(hostName(r.host_id)))}` : ""}</option>`).join("");
  $("#sel-sched-host").innerHTML = `<option value="">All hosts</option>` +
    state.hosts.map((h) => `<option value="${h.id}">${esc(maskAddr(h.name))}</option>`).join("");
  $("#sel-sched-host").value = s?.host_id ?? "";
  $("#in-once").value = toLocalInput(s?.run_at);
  $$("#days input").forEach((c) => { c.checked = true; });
  $("#in-time").value = "22:00";
  $("#in-cron").value = "";
  if (s) {
    scheduleForm.elements.name.value = s.name;
    scheduleForm.elements.action.value = s.action;
    if (s.recipe_id) scheduleForm.elements.recipe_id.value = s.recipe_id;
    scheduleForm.elements.enabled.checked = !!s.enabled;
    if (s.cron) {
      const d = describeCron(s.cron);
      $("#in-cron").value = s.cron;
      if (d) {
        $("#sel-when").value = "weekly";
        $("#in-time").value = d.time;
        $$("#days input").forEach((c) => { c.checked = d.days.includes(Number(c.value)); });
      } else {
        $("#sel-when").value = "cron";
      }
    } else {
      $("#sel-when").value = "once";
    }
  } else {
    $("#sel-when").value = "weekly";
  }
  syncScheduleForm();
  $("#dlg-schedule").showModal();
}

$("#btn-new-schedule").addEventListener("click", () => {
  if (!state.recipes.length) toast("Create a recipe first for start/stop/switch schedules");
  openScheduleEditor(null);
});
$("#sel-action").addEventListener("change", syncScheduleForm);
$("#sel-when").addEventListener("change", syncScheduleForm);

oneSubmit(scheduleForm, async (ev) => {
  ev.preventDefault();
  const f = scheduleForm.elements;
  const body = {
    name: f.name.value,
    action: f.action.value,
    recipe_id: state.meta.actions[f.action.value].needs_recipe ? Number(f.recipe_id.value) : null,
    host_id: !state.meta.actions[f.action.value].needs_recipe && f.host_id.value ? Number(f.host_id.value) : null,
    enabled: f.enabled.checked,
    cron: null,
    run_at: null,
  };
  const when = $("#sel-when").value;
  if (when === "weekly") {
    const [h, m] = $("#in-time").value.split(":").map(Number);
    const days = $$("#days input").filter((c) => c.checked).map((c) => c.value);
    if (!days.length) { $("#schedule-error").textContent = "Pick at least one day"; return; }
    body.cron = `${m} ${h} * * ${days.length === 7 ? "*" : days.join(",")}`;
  } else if (when === "cron") {
    body.cron = $("#in-cron").value;
  } else {
    body.run_at = runAtFromInput($("#in-once").value);
  }
  try {
    if (editingSchedule) await api(`/api/schedules/${editingSchedule.id}`, { method: "PUT", body });
    else await api("/api/schedules", { method: "POST", body });
    $("#dlg-schedule").close();
    toast("Schedule saved", "ok");
    loadSchedules();
  } catch (e) {
    $("#schedule-error").textContent = e.message;
  }
});


/* ---------------- schedule timeline ---------------- */

const TL_KEY = "dgxm.timelineHours";
let tlHours = 24;
try { tlHours = Number(localStorage.getItem(TL_KEY)) || 24; } catch { /* storage unavailable */ }
let tlData = null;

const CARD_HEX = {
  "": "var(--accent)", green: "#22c58b", teal: "#2cc4c9", blue: "#4f8cff", purple: "#a77bf3", pink: "#ec6fb4",
  orange: "#f2884b", yellow: "#f0c93a", red: "#ef5b5b", black: "#000000",
};
const ACTION_SHORT = { start: "start", stop: "stop", restart: "restart", switch: "switch to", stop_all: "stop all", free_memory: "free memory" };
const HOUR = 3600e3;

async function loadTimeline() {
  $$("#tl-range button").forEach((b) => b.classList.toggle("on", Number(b.dataset.h) === tlHours));
  try {
    tlData = await api(`/api/schedules/timeline?hours=${tlHours}`);
    renderTimeline();
  } catch (e) {
    $("#timeline").innerHTML = `<div class="empty">Could not load timeline: ${esc(e.message)}</div>`;
  }
}

$("#tl-range").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-h]");
  if (!b) return;
  tlHours = Number(b.dataset.h);
  try { localStorage.setItem(TL_KEY, String(tlHours)); } catch { /* ignore */ }
  loadTimeline();
});

function fmtClock(d) { return fmtHub(d, { hour: "2-digit", minute: "2-digit", hour12: false }); }
function fmtDayClock(d) { return fmtHub(d, { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }); }

function renderTimeline() {
  const el = $("#timeline");
  const tl = tlData;
  if (!tl) return;
  if (!tl.lanes.length) {
    el.innerHTML = `<div class="empty">Nothing planned – no model is running and no enabled schedule targets a model in this period.</div>`;
    return;
  }
  const t0 = new Date(tl.start).getTime();
  const t1 = new Date(tl.end).getTime();
  const width = Math.max(el.clientWidth, 280);
  const labelW = Math.min(200, Math.max(90, Math.round(width * 0.22)));
  const maxChars = Math.max(6, Math.floor((labelW - 14) / 7));
  const padR = 12, axisH = 34, laneH = 34, top = axisH + 4;
  const plotW = width - labelW - padR;
  const height = top + tl.lanes.length * laneH + 6;
  const x = (t) => labelW + ((t - t0) / (t1 - t0)) * plotW;

  // Ticks: smallest step leaving >= 64px between labels. Aligned to the hub's wall clock, so the
  // axis matches the schedule times (which are hub time too).
  const step = [1, 2, 3, 6, 12, 24].find((h) => (h * HOUR / (t1 - t0)) * plotW >= 64) ?? 24;
  const off = hubOffsetMinutes();
  const hubHour = (t) => off == null ? new Date(t).getHours() : new Date(t + off * 60000).getUTCHours();
  const first = new Date(t0);
  if (off == null) first.setMinutes(0, 0, 0);
  else { const w = new Date(t0 + off * 60000); w.setUTCMinutes(0, 0, 0); first.setTime(w.getTime() - off * 60000); }
  const ticks = [];
  for (let t = first.getTime(); t <= t1; t += HOUR) {
    if (t >= t0 && hubHour(t) % step === 0) ticks.push(new Date(t));
  }

  const parts = [];
  // lane backgrounds + labels
  tl.lanes.forEach((lane, i) => {
    const y = top + i * laneH;
    if (i % 2 === 0) parts.push(`<rect class="tl-lane" x="${labelW}" y="${y}" width="${plotW}" height="${laneH}"/>`);
    const full = multiHost() ? `${maskAddr(lane.host)} · ${lane.name}` : lane.name;
    const name = full.length > maxChars ? full.slice(0, maxChars - 1) + "…" : full;
    parts.push(`<text class="tl-label" x="${labelW - 10}" y="${y + laneH / 2}" text-anchor="end" dominant-baseline="central"><title>${esc(full)}</title>${esc(name)}</text>`);
  });
  // grid + axis labels
  for (const d of ticks) {
    const tx = x(d.getTime());
    const midnight = hubHour(d.getTime()) === 0;
    parts.push(`<line class="tl-grid ${midnight ? "day" : ""}" x1="${tx}" x2="${tx}" y1="${axisH - 6}" y2="${height - 6}"/>`);
    const label = midnight || step >= 24 ? fmtHub(d, { weekday: "short", day: "numeric", month: "numeric" }) : fmtClock(d);
    if (tx + label.length * 6.5 < width) parts.push(`<text class="tl-axis ${midnight ? "day" : ""}" x="${tx + 4}" y="${axisH - 12}">${esc(label)}</text>`);
  }
  // global events (stop all / free memory)
  for (const e of tl.events.filter((ev) => !ev.recipe_id)) {
    const tx = x(new Date(e.time).getTime());
    const where = multiHost() ? ` (${e.host_id ? maskAddr(hostName(e.host_id)) : "all hosts"})` : "";
    const tip = `${fmtDayClock(new Date(e.time))} · ${e.schedule}: ${ACTION_SHORT[e.action]}${where}`;
    // A host-scoped stop-all only crosses that host's rows.
    tl.lanes.forEach((lane, i) => {
      if (e.host_id && lane.host_id !== e.host_id) return;
      const y = top + i * laneH;
      parts.push(`<g class="tl-hit" data-sid="${e.schedule_id}" data-tip="${esc(tip)}">
        <line class="tl-global" x1="${tx}" x2="${tx}" y1="${y}" y2="${y + laneH}"/>
        <rect x="${tx - 5}" y="${y}" width="10" height="${laneH}" fill="transparent"/></g>`);
    });
  }
  // blocks
  tl.lanes.forEach((lane, i) => {
    const y = top + i * laneH + 6;
    const h = laneH - 12;
    const color = CARD_HEX[lane.color] ?? CARD_HEX[""];
    for (const b of lane.blocks) {
      const s = new Date(b.start), en = new Date(b.end);
      const bx = x(s.getTime()), bw = Math.max(2, x(en.getTime()) - bx - 2);
      const from = b.running_at_start ? "running now" : `${fmtDayClock(s)} (${b.started_by})`;
      const to = b.open_end ? "beyond this view" : `${fmtDayClock(en)} (${b.stopped_by})`;
      const hours = (en - s) / HOUR;
      const tip = `${lane.name}\n${from} → ${to}\n${hours >= 1 ? hours.toFixed(hours < 10 ? 1 : 0) + " h" : Math.round(hours * 60) + " min"}`;
      const text = bw > 96 ? `${b.running_at_start ? "now" : fmtClock(s)} – ${b.open_end ? "…" : fmtClock(en)}` : "";
      const sid = b.started_by_id ?? b.stopped_by_id ?? "";
      parts.push(`<g class="tl-hit" data-sid="${sid}" data-tip="${esc(tip)}">
        <rect class="tl-block ${lane.color === "black" ? "black" : ""}" x="${bx}" y="${y}" width="${bw}" height="${h}" rx="4" fill="${color}"/>
        ${text ? `<text class="tl-block-text" x="${bx + 8}" y="${y + h / 2}" dominant-baseline="central">${esc(text)}</text>` : ""}
        ${b.open_end ? `<path class="tl-open" d="M${bx + bw - 7} ${y + 4} l5 ${h / 2 - 4} l-5 ${h / 2 - 4}"/>` : ""}
      </g>`);
    }
  });
  // per-model event markers
  for (const e of tl.events.filter((ev) => ev.recipe_id)) {
    const i = tl.lanes.findIndex((l) => l.recipe_id === e.recipe_id);
    if (i < 0) continue;
    const tx = x(new Date(e.time).getTime());
    const y = top + i * laneH + 1;
    const tip = `${fmtDayClock(new Date(e.time))} · ${e.schedule}: ${ACTION_SHORT[e.action]} ${tl.lanes[i].name}`;
    parts.push(`<g class="tl-hit" data-sid="${e.schedule_id}" data-tip="${esc(tip)}">
      <path class="tl-mark" d="M${tx - 5} ${y} h10 l-5 6 z"/><rect x="${tx - 7}" y="${y - 2}" width="14" height="12" fill="transparent"/></g>`);
  }
  // now
  parts.push(`<text class="tl-now" x="${labelW + 2}" y="${height - 1}">now</text>`);

  el.innerHTML = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img"
    aria-label="Planned model runs over the next ${tlHours} hours, in the hub's time zone">${parts.join("")}</svg>
    <div class="hint tl-tz">Axis in hub time${state.meta.timezone ? `: ${esc(state.meta.timezone)}` : ""}</div>`;
}

const tip = $("#tl-tip");
$("#timeline").addEventListener("mousemove", (ev) => {
  const g = ev.target.closest("[data-tip]");
  if (!g) { tip.classList.add("hidden"); return; }
  tip.textContent = g.dataset.tip;
  tip.classList.remove("hidden");
  const pad = 14;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  let left = ev.clientX + pad, topPos = ev.clientY + pad;
  if (left + w > window.innerWidth - 8) left = ev.clientX - w - pad;
  if (topPos + h > window.innerHeight - 8) topPos = ev.clientY - h - pad;
  tip.style.left = `${left}px`;
  tip.style.top = `${topPos}px`;
});
$("#timeline").addEventListener("mouseleave", () => tip.classList.add("hidden"));
$("#timeline").addEventListener("click", (ev) => {
  const g = ev.target.closest("[data-sid]");
  const s = g && state.schedules.find((x) => x.id === Number(g.dataset.sid));
  if (s) { tip.classList.add("hidden"); openScheduleEditor(s); }
});
let tlResize = null;
window.addEventListener("resize", () => { clearTimeout(tlResize); tlResize = setTimeout(renderTimeline, 150); });

/* ---------------- activity ---------------- */

try {
  const saved = localStorage.getItem("llm.eventsLimit");
  if (["10", "50", "100", "300"].includes(saved)) $("#events-limit").value = saved;
} catch { /* storage unavailable */ }

async function loadEvents() {
  const limit = Number($("#events-limit").value) || 100;
  try { localStorage.setItem("llm.eventsLimit", String(limit)); } catch { /* storage unavailable */ }
  try {
    // Server-side source filter when the hub knows it (older hubs ignore the param); the client
    // filter stays as a fallback, so "Health" never shows an empty page on a mixed-version fleet.
    const src = state.eventsFilter === "health" ? "&source=health" : "";
    const all = await api(`/api/events?limit=${limit}${src}`);
    const events = all.filter((e) => !state.eventsFilter || (state.eventsFilter === "health") === (e.source === "health"));
    const mark = (e) => e.source !== "health" ? `<span class="${e.ok ? "ok" : "bad"}">${e.ok ? "✓" : "✗"}</span>`
      : e.action === "resolved" ? `<span class="hf ok">✓</span>` : `<span class="hf ${esc(e.action)}">${SEV_ICON[e.action] ?? "⚠"}</span>`;
    $("#events").innerHTML = events.length ? events.map((e) => `
      <tr>
        <td style="white-space:nowrap">${esc(fmtTime(e.ts))}</td>
        <td>${esc(e.source)}</td>
        <td>${esc(e.action)}</td>
        <td>${esc(blurHostText(e.target || ""))}</td>
        <td class="msg">${mark(e)} ${esc(blurHostText(e.message))}</td>
      </tr>`).join("") : `<tr><td colspan="5" class="empty">Nothing yet.</td></tr>`;
  } catch (e) { toast(e.message, "bad"); }
}
$("#btn-refresh-events").addEventListener("click", loadEvents);

$("#events-filter").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-filter]");
  if (!b) return;
  state.eventsFilter = b.dataset.filter;
  $$("#events-filter .chip").forEach((c) => c.classList.toggle("on", c === b));
  loadEvents();
});
$("#events-limit").addEventListener("change", loadEvents);
$("#btn-clear-events").addEventListener("click", async () => {
  if (!confirm("Delete every entry in the activity log? This cannot be undone.")) return;
  try {
    await api("/api/events", { method: "DELETE" });
    await loadEvents();
    toast("Activity log cleared");
  } catch (e) { toast(e.message, "bad"); }
});

/* ---------------- images tab ---------------- */

let imagesData = null;
const imagesView = { search: "", host: "", onlyNewer: false, onlyMissing: false, open: new Set() };

function imageAge(iso, short = false) {
  const d = new Date(iso);
  if (isNaN(d)) return short ? "?" : "age unknown";
  const days = Math.floor((Date.now() - d) / 86400e3);
  if (short) return days < 1 ? "today" : `${days}d`;
  return days < 1 ? "built today" : days === 1 ? "1 day old" : `${days} days old`;
}

async function loadImages() {
  const tbody = $("#images");
  if (!imagesData) tbody.innerHTML = `<tr><td colspan="3" class="empty">Asking the hosts…</td></tr>`;
  try {
    imagesData = await api("/api/images");
  } catch (e) {
    tbody.innerHTML = `<tr><td colspan="3" class="empty">${esc(e.message)}</td></tr>`;
    return;
  }
  renderImages();
}

const imgKey = (img) => `${img.repository}:${img.tag}`;
const imgHasNewer = (img) => img.hosts.some((h) => h.other_tags.some((t) => t.newer));
const imgHasMissing = (img) => img.hosts.some((h) => h.state === "missing");

// Hosts that run at least one Docker recipe, in host order: the matrix columns.
function imageHosts() {
  const used = new Set(imagesData.images.flatMap((img) => img.hosts.map((h) => h.host_id)));
  return state.hosts.filter((h) => used.has(h.id));
}

function imageCellHtml(img, h) {
  if (!h) return `<span class="muted" title="No recipe on this host uses this image">–</span>`;
  if (h.state === "unknown") {
    return `<span class="muted" title="${esc(blurHostText(h.error || "not reachable", hostById(h.host_id)?.url))}">? unknown</span>`;
  }
  const others = h.other_tags.map((t) => `${t.tag} (${imageAge(t.created)}, ${t.size})`).join("\n");
  const base = h.state === "present"
    ? `<span class="ok" title="${esc(`${imageAge(h.local.created)} · ${h.local.size} · ${h.local.id}${others ? `\nOther tags here:\n${others}` : ""}`)}">✓ ${esc(imageAge(h.local.created, true))}</span>`
    : `<span class="bad" title="Not on this host yet – pulled on the first start${others ? `\nOther tags here:\n${esc(others)}` : ""}">✗ missing</span>`;
  const newer = h.other_tags.map((t, i) => [t, i]).filter(([t]) => t.newer);
  const chip = newer.length
    ? ` <button class="chip small newer-chip" data-img="${esc(imgKey(img))}" data-host="${h.host_id}" data-tag="${newer[0][1]}"
          title="${esc(`${newer[0][0].repository}:${newer[0][0].tag} · ${newer[0][0].size} · created ${fmtTime(newer[0][0].created)}`)} – click to switch this host's recipes to it">⬆ ${esc(newer[0][0].tag)} · ${esc(imageAge(newer[0][0].created, true))}</button>${newer.length > 1 ? ` <span class="muted" title="${esc(newer.slice(1).map(([t]) => t.tag).join(", "))}">+${newer.length - 1}</span>` : ""}`
    : "";
  return base + chip;
}

function renderImages() {
  if (!imagesData) return;
  const n = imagesData.native_recipes;
  $("#images-native").textContent = n ? `${n} native-process recipe${n === 1 ? "" : "s"} run without an image and ${n === 1 ? "is" : "are"} not listed.` : "";
  // Host chips with the number of images each host's recipes use, like the recipe filters.
  const hosts = imageHosts();
  if (!hosts.some((h) => String(h.id) === imagesView.host)) imagesView.host = "";
  const used = (id) => imagesData.images.filter((img) => img.hosts.some((x) => x.host_id === id)).length;
  const hostChip = (id, label, n) => `<button type="button" class="chip${imagesView.host === id ? " on" : ""}" data-host-filter="${id}">${esc(label)} <span>${n}</span></button>`;
  $("#images-host").innerHTML = hosts.length < 2 ? ""
    : hostChip("", "All hosts", imagesData.images.length) + hosts.map((h) => hostChip(String(h.id), maskAddr(h.name), used(h.id))).join("");

  const all = imagesData.images;
  const nNewer = all.filter(imgHasNewer).length, nMissing = all.filter(imgHasMissing).length;
  $("#images-only-newer").textContent = `⬆ Newer available (${nNewer})`;
  $("#images-only-missing").textContent = `✗ Missing on a host (${nMissing})`;
  $("#images-only-newer").classList.toggle("on", imagesView.onlyNewer);
  $("#images-only-missing").classList.toggle("on", imagesView.onlyMissing);
  const nRecipes = new Set(all.flatMap((img) => img.recipes.map((r) => r.id))).size;
  const nRepos = new Set(all.map((img) => img.repository)).size;
  $("#images-summary").textContent = `${all.length} image${all.length === 1 ? "" : "s"} (${nRepos} name${nRepos === 1 ? "" : "s"}) · ${nRecipes} recipe${nRecipes === 1 ? "" : "s"}`;

  const cols = imagesView.host ? hosts.filter((h) => String(h.id) === imagesView.host) : hosts;
  const q = imagesView.search.trim().toLowerCase();
  const shown = all.filter((img) => {
    const hs = imagesView.host ? img.hosts.filter((h) => String(h.host_id) === imagesView.host) : img.hosts;
    if (imagesView.host && !hs.length) return false;
    if (imagesView.onlyNewer && !hs.some((h) => h.other_tags.some((t) => t.newer))) return false;
    if (imagesView.onlyMissing && !hs.some((h) => h.state === "missing")) return false;
    return !q || imgKey(img).toLowerCase().includes(q) || img.recipes.some((r) => r.name.toLowerCase().includes(q));
  });

  $("#images-head").innerHTML = `<tr><th>Image</th><th>Recipes</th>${cols.map((h) => `<th>${esc(maskAddr(h.name))}</th>`).join("")}</tr>`;
  const span = 2 + cols.length;
  const tbody = $("#images");
  if (!all.length) { tbody.innerHTML = `<tr><td colspan="${span}" class="empty">No Docker recipes yet.</td></tr>`; return; }
  if (!shown.length) { tbody.innerHTML = `<tr><td colspan="${span}" class="empty">No image matches the filters.</td></tr>`; return; }

  // Group the tags of one image name (e.g. three vLLM versions in use) under a header row.
  const byRepo = new Map();
  for (const img of shown) (byRepo.get(img.repository) ?? byRepo.set(img.repository, []).get(img.repository)).push(img);
  const rows = [];
  for (const [repo, imgs] of byRepo) {
    const tagsInUse = all.filter((i) => i.repository === repo).length;
    if (tagsInUse > 1) rows.push(`<tr class="img-repo"><td colspan="${span}"><span class="mono">${esc(repo)}</span> <span class="muted">· ${tagsInUse} tags in use</span></td></tr>`);
    for (const img of imgs) {
      const key = imgKey(img);
      const open = imagesView.open.has(key);
      const recipes = imagesView.host ? img.recipes.filter((r) => String(r.host_id) === imagesView.host) : img.recipes;
      rows.push(`<tr>
        <td class="mono img-ref">${tagsInUse > 1 ? "" : `${esc(repo)}<br>`}<b>:${esc(img.tag)}</b>
          <button class="btn small ghost img-pull" data-pull="${esc(key)}" title="docker pull this image on several hosts at once">⤓ Pull…</button></td>
        <td><button class="chip small" data-toggle="${esc(key)}" aria-expanded="${open}">${recipes.length} recipe${recipes.length === 1 ? "" : "s"} ${open ? "▾" : "▸"}</button></td>
        ${cols.map((h) => `<td class="img-cell">${imageCellHtml(img, img.hosts.find((x) => x.host_id === h.id))}</td>`).join("")}
      </tr>`);
      if (open) {
        const groups = new Map();
        for (const r of recipes) (groups.get(r.host_id) ?? groups.set(r.host_id, []).get(r.host_id)).push(r);
        const order = (hid) => state.hosts.findIndex((h) => h.id === hid);
        rows.push(`<tr class="img-recipes"><td></td><td colspan="${span - 1}">${[...groups].sort((a, b) => order(a[0]) - order(b[0])).map(([hid, rs]) =>
          `<div>${multiHost() ? `<b>${esc(maskAddr(hostName(hid)))}</b> ` : ""}${rs.map((r) => `<button class="chip small" data-recipe="${r.id}" title="Edit this recipe">${esc(r.name)}</button>`).join(" ")}</div>`).join("")}</td></tr>`);
      }
    }
  }
  tbody.innerHTML = rows.join("");
}

$("#btn-refresh-images").addEventListener("click", loadImages);
$("#images-search").addEventListener("input", (e) => { imagesView.search = e.target.value; renderImages(); });
$("#images-host").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-host-filter]");
  if (!b) return;
  imagesView.host = b.dataset.hostFilter;
  renderImages();
});
$("#images-only-newer").addEventListener("click", () => { imagesView.onlyNewer = !imagesView.onlyNewer; renderImages(); });
$("#images-only-missing").addEventListener("click", () => { imagesView.onlyMissing = !imagesView.onlyMissing; renderImages(); });

$("#images").addEventListener("click", async (ev) => {
  const pull = ev.target.closest("[data-pull]");
  if (pull) {
    const img = imagesData.images.find((i) => imgKey(i) === pull.dataset.pull);
    if (img) openTransfer({ kind: "pull", image: img.image }, img.hosts.filter((h) => h.state !== "present").map((h) => h.host_id));
    return;
  }
  const toggle = ev.target.closest("[data-toggle]");
  if (toggle) {
    const k = toggle.dataset.toggle;
    imagesView.open.has(k) ? imagesView.open.delete(k) : imagesView.open.add(k);
    renderImages();
    return;
  }
  const recipeBtn = ev.target.closest("[data-recipe]");
  if (recipeBtn) {
    const r = state.recipes.find((x) => x.id === Number(recipeBtn.dataset.recipe));
    if (r) openRecipeEditor(r);
    return;
  }
  const tagBtn = ev.target.closest(".newer-chip");
  if (!tagBtn) return;
  const img = imagesData.images.find((i) => imgKey(i) === tagBtn.dataset.img);
  const hostId = Number(tagBtn.dataset.host);
  const tag = img?.hosts.find((h) => h.host_id === hostId)?.other_tags[Number(tagBtn.dataset.tag)];
  if (!img || !tag) return;
  const newRef = `${tag.repository}:${tag.tag}`;
  const targets = state.recipes.filter((r) => r.host_id === hostId && img.recipes.some((x) => x.id === r.id));
  if (!targets.length) return;
  const names = targets.length > 8 ? `${targets.slice(0, 8).map((r) => `"${r.name}"`).join(", ")} and ${targets.length - 8} more` : targets.map((r) => `"${r.name}"`).join(", ");
  if (!confirm(`Switch ${targets.length} recipe${targets.length === 1 ? "" : "s"} on ${maskAddr(hostName(hostId))} (${names}) to\n${newRef}?\n\nA running model keeps the old image until you restart it.`)) return;
  try {
    for (const r of targets) await api(`/api/recipes/${r.id}`, { method: "PUT", body: recipeBodyFrom(r, { image: newRef }) });
    toast(targets.length === 1 ? `"${recipeTitle(targets[0])}" now uses ${newRef}` : `${targets.length} recipes now use ${newRef}`, "ok");
  } catch (e) {
    toast(e.message, "bad");
  }
  await loadRecipes();
  loadImages();
});

/* ---------------- keyboard shortcuts ---------------- */

const TAB_KEYS = { "1": "recipes", "2": "live", "3": "schedules", "4": "activity", "5": "hosts", "6": "images", "7": "models", "8": "users" };
const CARD_KEYS = { s: "start", x: "stop", r: "restart", l: "logs", e: "edit" };

document.addEventListener("keydown", (ev) => {
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
  const t = ev.target;
  if (t instanceof HTMLElement && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName))) return;
  if (document.querySelector("dialog[open]")) return;
  const k = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
  const card = document.activeElement instanceof Element ? document.activeElement.closest(".card") : null;
  if (card && k.startsWith("Arrow")) {  // move focus between cards
    const cards = $$("#pinned-list .card, #recipes .card");
    const i = cards.indexOf(card);
    const next = (k === "ArrowRight" || k === "ArrowDown") ? cards[i + 1] : cards[i - 1];
    if (next) { next.focus(); ev.preventDefault(); }
    return;
  }
  if (card && CARD_KEYS[k]) {
    const btn = card.querySelector(`button[data-act="${CARD_KEYS[k]}"]:not([disabled])`);
    if (btn) { btn.click(); ev.preventDefault(); }
    return;
  }
  if (card && (ev.key === "Enter" || ev.key === " ")) { openDrawer(Number(card.dataset.id)); ev.preventDefault(); return; }
  if (TAB_KEYS[k] === "users" && state.me?.role !== "admin") return;
  if (TAB_KEYS[k]) { $(`.tab[data-tab="${TAB_KEYS[k]}"]`).click(); ev.preventDefault(); return; }
  if (k === "/") { $('.tab[data-tab="recipes"]').click(); $("#recipe-search").focus(); ev.preventDefault(); return; }
  if (k === "i" && state.tab === "recipes") { if (state.me?.role !== "admin") return; $("#btn-add-recipe").click(); ev.preventDefault(); return; }
  if (k === "t") { $("#btn-theme").click(); return; }
  if (k === "b") { $("#btn-blur").click(); return; }
  if (k === "?") { toast("Shortcuts: 1–8 tabs · / search · i add a recipe · arrows move between cards · Enter details · s start, x stop, r restart, l logs, e edit on the focused card · t theme · b blur"); return; }
});
// Esc peels the top layer: overflow menu, drawer, filter popover (dialogs handle their own Esc).
document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape" || document.querySelector("dialog[open]")) return;
  closeOverflowMenu();
  if (drawerId != null) closeDrawer();
  $("#filter-pop").classList.add("hidden");
  $("#btn-filters").setAttribute("aria-expanded", "false");
});

/* ---------------- account and users ---------------- */

// Who is logged in (GET /api/auth/me). Members get body.role-member, which hides admin-only buttons;
// the hub refuses those actions for members either way.
async function loadMe() {
  state.me = await api("/api/auth/me");
  if (state.me.must_change_password) { location.replace("/login"); throw new Error("Choose your own password first"); }
  document.body.classList.toggle("role-member", state.me.role !== "admin");
  $("#btn-account").classList.toggle("hidden", !state.me.login_required);
  $("#account-name").textContent = state.me.username ?? "";
}

$("#btn-account").addEventListener("click", () => {
  const form = $("#form-account");
  form.reset();
  $("#account-error").textContent = "";
  $("#account-user").textContent = state.me.username;
  $("#account-role").textContent = state.me.role;
  $("#account-role").className = `role-badge ${state.me.role}`;
  $("#dlg-account").showModal();
});

$("#btn-logout").addEventListener("click", async () => {
  const btn = $("#btn-logout");
  btn.disabled = true;
  try {
    await api("/api/auth/logout", { method: "POST" });
    location.replace("/login");
  } catch (e) {
    // Not logged out (network down, hub away): say so and keep the button, the session is still valid.
    if (e.status !== 401) $("#account-error").textContent = `Not logged out: ${e.message}. Try again.`;
  } finally { btn.disabled = false; }
});

oneSubmit($("#form-account"), async () => {
  const f = $("#form-account").elements;
  if (f.new_password.value !== f.repeat.value) { $("#account-error").textContent = "The new passwords differ"; return; }
  try {
    await api("/api/auth/password", { method: "PUT",
      body: { current_password: f.current_password.value, new_password: f.new_password.value } });
    $("#dlg-account").close();
    toast("Password changed. Your other devices are logged out.", "ok");
  } catch (e) { $("#account-error").textContent = e.message; }
});

async function loadUsers() {
  const open = !state.me?.login_required;
  $("#users-open-hint").classList.toggle("hidden", !open);
  let users = [];
  try { users = await api("/api/users"); } catch (e) { toast(e.message, "bad"); return; }
  state.users = users;
  $("#users-table").innerHTML = `<thead><tr><th>User</th><th>Role</th><th>Last login</th><th>Added</th><th></th></tr></thead>
    <tbody>${users.map((u) => `<tr>
      <td><b>${esc(u.username)}</b>${u.username === state.me?.username ? ' <span class="muted">(you)</span>' : ""}</td>
      <td><span class="role-badge ${esc(u.role)}">${esc(u.role)}</span>${u.must_change_password
        ? ' <span class="muted" title="Logs in with a password someone else set and has to choose their own then">· must set own password</span>' : ""}</td>
      <td>${u.last_login ? fmtTime(u.last_login) : '<span class="muted">never</span>'}</td>
      <td>${fmtTime(u.created_at)}</td>
      <td class="actions"><button class="btn small" data-user="${u.id}">Edit</button></td>
    </tr>`).join("") || '<tr><td colspan="5" class="muted">No users yet.</td></tr>'}</tbody>`;
}

function openUser(user) {
  const form = $("#form-user");
  form.reset();
  delete form.dataset.dirty;
  form.dataset.id = user?.id ?? "";
  $("#user-error").textContent = "";
  $("#user-title").textContent = user ? `Edit ${user.username}` : "Add user";
  form.elements.username.value = user?.username ?? "";
  form.elements.username.readOnly = !!user;
  // The first user must be an admin: adding it turns on the login.
  form.elements.role.value = user?.role ?? (state.users?.length ? "member" : "admin");
  form.elements.password.required = !user;
  $("#user-pw-label").textContent = user ? "New password (leave empty to keep)" : "Password";
  $("#user-pw-hint").textContent = user ? "At least 12 characters. A new password logs this user out everywhere; they choose their own at the next login."
                                        : "At least 12 characters. Give it to the user: it works for the first login only, then they choose their own.";
  $("#btn-user-delete").classList.toggle("hidden", !user || user.username === state.me?.username);
  $("#dlg-user").showModal();
}

$("#btn-new-user").addEventListener("click", () => openUser(null));
$("#users-table").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-user]");
  if (b) openUser(state.users.find((u) => u.id === Number(b.dataset.user)));
});

oneSubmit($("#form-user"), async () => {
  const form = $("#form-user");
  const f = form.elements;
  const id = form.dataset.id;
  const firstUser = !id && !state.me?.login_required;
  try {
    if (id) {
      await api(`/api/users/${id}`, { method: "PUT", body: { role: f.role.value, password: f.password.value || null } });
    } else {
      await api("/api/users", { method: "POST", body: { username: f.username.value, password: f.password.value, role: f.role.value } });
    }
    $("#dlg-user").close();
    if (firstUser) { location.replace("/login"); return; }  // the login is on from now on
    await loadMe();  // your own role may have changed
    if (state.me.role !== "admin") { $('.tab[data-tab="recipes"]').click(); return; }
    loadUsers();
  } catch (e) { $("#user-error").textContent = e.message; }
});

$("#btn-user-delete").addEventListener("click", async () => {
  const id = $("#form-user").dataset.id;
  const user = state.users.find((u) => u.id === Number(id));
  if (!user || !confirm(`Delete ${user.username}? They are logged out at once.`)) return;
  try {
    await api(`/api/users/${id}`, { method: "DELETE" });
    $("#dlg-user").close();
    loadUsers();
  } catch (e) { $("#user-error").textContent = e.message; }
});

/* ---------------- boot ---------------- */

async function boot() {
  await loadMe();
  state.meta = await api("/api/meta");
  $("#hub-version").textContent = state.meta.version ? `v${state.meta.version}` : "";
  $("#hub-tz").textContent = state.meta.timezone ? `: ${state.meta.timezone}` : "";
  $("#sel-runtime").innerHTML = Object.entries(state.meta.runtimes)
    .map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join("");
  renderFrameworkOptions("docker");
  $("#sel-action").innerHTML = Object.entries(state.meta.actions)
    .map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join("");
  $("#swatches").innerHTML = state.meta.colors.map((c) =>
    `<button type="button" class="swatch" data-color="${c}" title="${c || "default"}" aria-label="${c || "default"} colour"></button>`).join("");
  await loadHosts();
  await loadWeightsList();
  await loadStartTimes();
  try { state.schedules = await api("/api/schedules"); } catch { /* the strip then shows no next run */ }
  await loadRecipes();
  loadDashActivity();
  resumeJobs();
  setInterval(() => { if (!document.hidden) { loadRecipes(); loadHosts(); resumeJobs(); if (state.tab === "activity") loadEvents(); if (state.tab === "recipes") { loadDashActivity(); api("/api/schedules").then((s) => { state.schedules = s; }).catch(() => { /* keep last */ }); } } }, 5000);
  // Back from sleep or another tab: catch up at once (also restarts the job poll after network errors).
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { resumeJobs(); pollJobs(); } });
  window.addEventListener("online", () => { resumeJobs(); pollJobs(); });
  // Keep the ⏳ elapsed counter ticking between the 5 s polls — targeted, so card focus and hover
  // survive (a full re-render every second dropped them).
  setInterval(() => { if (!document.hidden && startWatch.size) tickStartElapsed(); }, 1000);
  setInterval(() => { if (!document.hidden && state.tab === "schedules") loadSchedules(); }, 15000);
}

boot().catch((e) => toast(`Failed to start: ${e.message}`, "bad"));
