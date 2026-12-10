"use strict";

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

