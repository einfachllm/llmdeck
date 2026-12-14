"use strict";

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
  if (j.kind === "download" || j.kind === "copy") startWaitingFor(j);
  if (j.kind === "download" || j.kind === "copy") { afterWeightsChange(); loadWeightStates(); }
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

