"use strict";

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

