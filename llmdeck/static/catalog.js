"use strict";

/* ---------------- catalog: ready-made recipes, and Start that fetches missing weights ---------------- */

let catalogEntries = [];

async function loadCatalog() {
  try {
    catalogEntries = await api("/api/catalog");
  } catch { catalogEntries = []; }
  renderRecipes();
}

// Examples not in the library (by name): shown under it, one click to add (and start).
function catalogHtml() {
  const have = new Set(state.recipes.map((r) => r.name.toLowerCase()));
  const rest = catalogEntries.filter((e) => !have.has(e.name.toLowerCase()) && (!view.kind || e.kind === view.kind));
  if (!rest.length) return "";
  return `<div class="dash-sec-head catalog-head"><h2>Catalog</h2><span class="cnt">${rest.length} ready-made recipe${rest.length === 1 ? "" : "s"} not in your library</span></div>
    <div class="grid catalog-grid">${rest.map((e) => `
      <article class="card lib-card catalog-card" data-engine="${engineOf(e)}">
        <div class="card-head"><div class="card-title">${esc(e.name)}</div>
          ${e.kind === "agent" ? `<span class="badge agent">Agent</span>` : engineBadge({ framework: e.framework, runtime: e.framework.startsWith("process") ? "process" : "docker" })}</div>
        <div class="card-desc" title="${esc(e.description)}">${esc(e.description || e.weights.join(", "))}</div>
        <div class="card-facts">${e.weights.length ? `<span title="Weights it uses">⛁ ${esc(e.weights[0])}${e.weights.length > 1 ? ` +${e.weights.length - 1}` : ""}</span>` : ""}
          ${e.host_port ? `<span title="Port">:<b>${esc(String(e.host_port))}</b></span>` : ""}</div>
        <div class="card-actions admin-only">${e.kind === "model" ? `<button class="btn small go" data-cat="${esc(e.file)}" data-cat-start="1">▶ Add &amp; start</button>` : ""}
          <button class="btn small${e.kind === "model" ? " ghost" : ""}" data-cat="${esc(e.file)}">＋ Add</button></div>
      </article>`).join("")}</div>`;
}

$("#recipes").addEventListener("click", async (ev) => {
  const btn = ev.target.closest("[data-cat]");
  if (!btn) return;
  ev.stopPropagation();
  btn.disabled = true;
  try {
    const r = await api(`/api/catalog/${encodeURIComponent(btn.dataset.cat)}`, { method: "POST" });
    toast(`Added “${recipeTitle(r)}” to your library`, "ok");
    await loadRecipes();
    const fresh = state.recipes.find((x) => x.id === r.id);
    if (btn.dataset.catStart && fresh) await startRecipe(fresh);
  } catch (e) {
    toast(e.message, "bad");
    btn.disabled = false;
  }
});

/* Start: when the weights are not on the machine yet, offer to get them instead of failing; once they
 * are there, the model starts by itself. */

const pendingStarts = new Map();  // weight id -> recipe id waiting for it

async function startRecipe(r) {
  const ids = r.weights_ids?.length ? r.weights_ids : r.weights_id ? [r.weights_id] : [];
  if (ids.length) {
    let check = [];
    try { check = await api(`/api/recipes/${r.id}/weights`); } catch { /* the start reports it */ }
    const missing = check.filter((w) => w.state === "missing" || w.state === "unset");
    if (missing.length) { openGetWeights(r, missing); return; }
  }
  const res = await runAction(r.id, `/api/recipes/${r.id}/start`, null, await startBusyLabel(r));
  if (res instanceof Error && /memory/i.test(res.message) && confirm(`${blurHostText(res.message)}\n\nStart anyway?`)) {
    await runAction(r.id, `/api/recipes/${r.id}/start?force=true`, null, "Starting…");
  }
}

let getWeightsFor = null;

function openGetWeights(r, missing) {
  getWeightsFor = { recipe: r, missing };
  const host = maskAddr(hostName(r.host_id));
  $("#getw-title").textContent = `Get the weights for “${recipeTitle(r)}”`;
  $("#getw-hint").innerHTML = `${missing.length === 1 ? "This model's files are" : "These model files are"} not on <b>${esc(host)}</b> yet.
    Get them here; with the box below ticked, the model starts by itself as soon as they are there.`;
  $("#getw-list").innerHTML = missing.map((w, i) => `<div class="getw-row">
      <div><b class="mono">${esc(w.name)}</b>
        <div class="muted">${w.state === "unset" ? `No folder set for ${esc(host)}` : `Not found at <code>${esc(w.location || w.path || "")}</code>`}</div></div>
      <div class="getw-actions">
        ${w.present_on.length ? `<button type="button" class="btn small primary" data-getw="copy" data-i="${i}" title="Copy over your network from ${esc(w.present_on.map((id) => maskAddr(hostName(id))).join(", "))}">⇄ Copy from ${esc(maskAddr(hostName(w.present_on[0])))}</button>` : ""}
        <button type="button" class="btn small${w.present_on.length ? "" : " primary"}" data-getw="download" data-i="${i}">⬇ Download from Hugging Face</button>
        <button type="button" class="btn small ghost" data-getw="path" data-i="${i}" title="The files are there under another folder: set it in the Weights tab">Set folder…</button>
      </div></div>`).join("");
  $("#getw-autostart").checked = true;
  $("#dlg-getweights").showModal();
}

$("#getw-list").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-getw]");
  if (!b || !getWeightsFor) return;
  const { recipe: r, missing } = getWeightsFor;
  const w = missing[Number(b.dataset.i)];
  if ($("#getw-autostart").checked) pendingStarts.set(w.weight_id, r.id);
  $("#dlg-getweights").close();
  if (b.dataset.getw === "copy") {
    openTransfer({ kind: "copy", label: w.name, weight_id: w.weight_id, sources: w.present_on }, [r.host_id]);
  } else if (b.dataset.getw === "download") {
    openTransfer({ kind: "download", repo: w.source || "", name: w.name, weight_id: w.weight_id }, [r.host_id]);
    $("#form-transfer").elements.repo.focus();
  } else {
    pendingStarts.delete(w.weight_id);
    $('.tab[data-tab="models"]').click();
  }
});

// A download or copy finished: start the models that were waiting for those weights.
function startWaitingFor(job) {
  const wid = job.spec?.weight_id;
  const rid = pendingStarts.get(wid);
  if (rid == null) return;
  pendingStarts.delete(wid);
  if (job.items.some((i) => i.state === "failed")) return;
  const r = state.recipes.find((x) => x.id === rid);
  if (r && !RUNNING.includes(r.status)) startRecipe(r);
}
