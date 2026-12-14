"use strict";

/* ---------------- Recipes as a magazine ----------------
 * The default Recipes view: a cover (what runs, or the model to start with), a short table of contents,
 * then sections the library sorts itself into: one model on several engines, everything else, the big
 * ones, examples not in the library yet, and agents. Search, filters, grouping and the list view fall
 * back to the plain card grid. */

const weightStates = new Map();  // "weightId:hostId" -> present | missing | unset | unknown

async function loadWeightStates() {
  try {
    const data = await api("/api/weights");
    weightStates.clear();
    for (const w of data.weights) for (const c of w.hosts) weightStates.set(`${w.id}:${c.host_id}`, c.state);
    if (state.tab === "recipes") renderRecipes();
  } catch { /* the cards then show no weights state */ }
}

const magWeightIds = (r) => (r.weights_ids?.length ? r.weights_ids : r.weights_id ? [r.weights_id] : []);
// Which of a recipe's weights are known to be missing on its host ([] = all there or not checked).
function magMissing(r) {
  return magWeightIds(r).filter((id) => ["missing", "unset"].includes(weightStates.get(`${id}:${r.host_id}`)));
}

function magContext(r) {
  const m = (r.args || "").match(/(?:--max-model-len|--context-length|--ctx-size|--max-context)[=\s]+(\d+)/);
  if (!m) return "";
  const n = Number(m[1]);
  return n >= 1000 ? `${Math.round(n / 1000)}k ctx` : `${n} ctx`;
}

function magMemBar(r) {
  const est = estFootprint(r);
  const total = hostById(r.host_id)?.system?.memory?.total_gb;
  if (est == null || !total) return "";
  const cells = 17, on = Math.min(cells, Math.max(1, Math.round((est / total) * cells)));
  const over = est > total;
  return `<div class="mg-mem${over ? " over" : ""}" title="~${est} GB of ${total.toFixed(1)} GB">${Array.from({ length: cells }, (_, i) => `<i class="${i < on ? "on" : ""}"></i>`).join("")}</div>`;
}

// One short status word, and the main button, for a model.
function magStatus(r) {
  const busy = state.busy.has(r.id);
  if (busy) return { tag: `<span class="mg-tag busy">${esc(state.busy.get(r.id))}</span>`, primary: `<button class="btn small" disabled>${esc(state.busy.get(r.id))}</button>` };
  if (r.status === "ready") return { tag: `<span class="mg-tag run">● Running</span>`, primary: `<button class="btn small stop" data-act="stop">■ Stop</button>` };
  if (RUNNING.includes(r.status)) return { tag: `<span class="mg-tag busy">${esc(STATUS_LABEL[r.status] ?? r.status)}…</span>`, primary: `<button class="btn small stop" data-act="stop">■ Stop</button>` };
  if (needsWeights(r)) return { tag: `<span class="mg-tag get">Pick weights</span>`, primary: `<button class="btn small" data-act="edit">⛁ Pick weights</button>` };
  const fit = fitInfo(r);
  const missing = magMissing(r);
  const ids = magWeightIds(r);
  const tag = r.status === "failed" ? `<span class="mg-tag bad">Failed</span>`
    : missing.length ? `<span class="mg-tag get" title="Start offers to download or copy them">⬇ ${missing.length < ids.length ? "Needs drafter" : "Needs weights"}</span>`
    : fit.cls === "warn" ? `<span class="mg-tag dim" title="${esc(fit.text)}">Too big</span>`
    : fit.cls === "swap" ? `<span class="mg-tag dim" title="${esc(fit.text)}">Fits after a switch</span>`
    : `<span class="mg-tag ok">✓ Ready</span>`;
  const primary = fit.primary === "switch"
    ? `<button class="btn small primary" data-act="switch" title="${esc(fit.text)}">⇄ Switch to</button>`
    : `<button class="btn small go" data-act="start">▶ Start</button>`;
  return { tag, primary };
}

function magKicker(r) {
  const e = engineOf(r);
  const spec = /speculative|--draft|dflash/i.test(`${r.args} ${r.name}`) ? (/mtp/i.test(`${r.args} ${r.name}`) ? " · MTP" : /dflash/i.test(`${r.args} ${r.name}`) ? " · DFlash" : " · drafts") : "";
  return `<div class="mg-kick" style="color:var(--eng-${e})">${esc(ENGINE_LABEL[e] ?? e)}${spec}</div>`;
}

function magCard(r) {
  const est = estFootprint(r);
  const total = hostById(r.host_id)?.system?.memory?.total_gb;
  const s = magStatus(r);
  const ready = r.status === "ready";
  return `<article class="card mg-card is-${r.status}" data-id="${r.id}" data-engine="${engineOf(r)}" tabindex="0">
      <div class="mg-bar" style="background:var(--eng-${engineOf(r)})"></div>
      ${magKicker(r)}
      <h4 class="mg-name">${esc(recipeTitle(r))}</h4>
      ${magMemBar(r)}
      <div class="mg-facts mono"><span>${est != null ? `<b>~${est} GB</b>${total ? ` of ${total.toFixed(1)}` : ""}` : ""}</span><span>${ready && r.metrics?.gen_tps != null ? `<b>${fmtTps(r.metrics.gen_tps)}</b> tok/s` : esc(magContext(r))}</span></div>
      ${multiHost() ? `<div class="mg-host">⌂ ${esc(maskAddr(hostName(r.host_id)))}</div>` : ""}
      ${s.tag}
      <div class="mg-actions">${s.primary}${ready ? `<button class="btn small ghost" data-act="copy" title="Copy the endpoint">Copy URL</button>` : ""}<button class="btn small ghost" data-act="more" aria-label="More actions" title="More actions">⋯</button></div>
    </article>`;
}

function magCover(r) {
  const running = r.status === "ready";
  const est = estFootprint(r);
  const m = r.metrics || {};
  const s = magStatus(r);
  const specs = [
    ["Engine", ENGINE_LABEL[engineOf(r)] ?? engineOf(r)],
    est != null ? ["Memory", `~${est} GB`] : null,
    magContext(r) ? ["Context", magContext(r).replace(" ctx", "")] : null,
    running && m.running != null ? ["Requests", `${m.running}${m.waiting ? ` +${m.waiting}` : ""}`] : null,
    running && m.kv_cache != null ? ["KV cache", `${m.kv_cache}%`] : null,
  ].filter(Boolean);
  const big = running ? (m.gen_tps != null ? `${fmtTps(m.gen_tps)}<small>tok/s</small>` : `<small>idle</small>`) : est != null ? `${est}<small>GB</small>` : "";
  return `<div class="mg-cover card" data-id="${r.id}" tabindex="0">
      <div class="mg-kick light">${running ? "Now running" : "Start here"}${multiHost() ? ` · ${esc(maskAddr(hostName(r.host_id)))}` : ""}</div>
      <h2>${esc(recipeTitle(r))}</h2>
      ${r.description ? `<p>${esc(r.description)}</p>` : ""}
      <div class="mg-specs">${specs.map(([k, v]) => `<div><span>${esc(k)}</span>${esc(String(v))}</div>`).join("")}</div>
      ${running ? `<div class="mg-endpoint mono">${esc(maskEndpoint(endpointUrl(r)))}<button class="copy-mini" data-act="copy">copy</button></div>` : ""}
      <div class="mg-ctas">${s.primary.replace("btn small", "btn")}${running ? `<button class="btn line" data-act="restart">↺ Restart</button><button class="btn line" data-act="logs">Logs</button>` : ""}<button class="btn line" data-act="more" aria-label="More actions">⋯</button></div>
      <div class="mg-big">${big}</div>
    </div>`;
}

function magExampleCard(e) {
  return `<article class="mg-card mg-example" data-engine="${engineOf(e)}">
      <div class="mg-bar" style="background:var(--eng-${engineOf(e)})"></div>
      <div class="mg-kick" style="color:var(--eng-${engineOf(e)})">Example · ${esc(ENGINE_LABEL[engineOf(e)] ?? e.framework)}</div>
      <h4 class="mg-name">${esc(e.name)}</h4>
      <div class="mg-facts mono"><span>${e.weights.length ? esc(e.weights[0]) : ""}</span><span>${e.host_port ? `:${esc(String(e.host_port))}` : ""}</span></div>
      <div class="mg-actions admin-only"><button class="btn small go" data-cat="${esc(e.file)}" data-cat-start="1">▶ Start</button><button class="btn small ghost" data-cat="${esc(e.file)}">＋ Add</button></div>
    </article>`;
}

function magAgent(r) {
  const running = RUNNING.includes(r.status);
  const busy = state.busy.has(r.id);
  return `<div class="mg-agent card" data-id="${r.id}" tabindex="0">
      <span class="mg-tag ${running ? "run" : "dim"}">${running ? "● Running" : "Agent"}</span>
      <h4 class="mg-name">${esc(recipeTitle(r))}</h4>
      <div class="mg-actions">${busy ? `<button class="btn small" disabled>${esc(state.busy.get(r.id))}</button>`
        : running ? `<button class="btn small stop" data-act="stop">■ Stop</button>` : `<button class="btn small go" data-act="start">▶ Start</button>`}
        <button class="btn small ghost" data-act="logs" ${r.container ? "" : "disabled"}>Logs</button><button class="btn small ghost" data-act="edit">Edit</button></div>
    </div>`;
}

function magazineHtml(list) {
  const models = list.filter((r) => kindOf(r) === "model");
  const agents = list.filter((r) => kindOf(r) === "agent");
  const have = new Set(state.recipes.map((r) => r.name.toLowerCase()));
  const examples = (typeof catalogEntries !== "undefined" ? catalogEntries : []).filter((e) => !have.has(e.name.toLowerCase()));
  const examplesModels = examples.filter((e) => e.kind === "model");
  const exampleAgents = examples.filter((e) => e.kind !== "model");

  // Cover: what runs, else the smallest model that fits now, else the smallest one.
  const bySize = [...models].sort((a, b) => (estFootprint(a) ?? 1e9) - (estFootprint(b) ?? 1e9));
  const cover = models.find((r) => r.status === "ready") || models.find((r) => RUNNING.includes(r.status))
    || bySize.find((r) => fitInfo(r).cls === "ok" && !needsWeights(r)) || bySize[0];

  // One served model on several engines (same host): a section each.
  const used = new Set();
  const families = [];
  for (const r of models) {
    if (used.has(r.id)) continue;
    const vars = variantsOf(r).filter((v) => models.includes(v));
    if (!vars.length) continue;
    const fam = [r, ...vars];
    fam.forEach((x) => used.add(x.id));
    families.push(fam);
  }
  const rest = models.filter((r) => !used.has(r.id));
  const isBig = (r) => { const est = estFootprint(r); const total = hostById(r.host_id)?.system?.memory?.total_gb; return est != null && (fitInfo(r).cls === "warn" || (total && est > total * 0.6)); };
  const big = rest.filter((r) => isBig(r) && !RUNNING.includes(r.status)).sort((a, b) => estFootprint(b) - estFootprint(a));
  const others = rest.filter((r) => !big.includes(r));

  const sections = [];
  for (const fam of families) {
    const ports = new Set(fam.map((r) => r.host_port));
    const engines = new Set(fam.map(engineOf)).size;
    sections.push({ title: `${servedName(fam[0])} on ${fam.length} ${engines === fam.length ? "engines" : "setups"}`,
      head: `Same model.<br>${fam.length} ${engines === fam.length ? "engines" : "setups"}.${ports.size === 1 ? "<br>One port." : ""}`,
      count: fam.length, body: `<div class="mg-row">${fam.map(magCard).join("")}</div>` });
  }
  if (others.length) sections.push({ title: families.length ? "More models" : "Your models", head: families.length ? "More models" : "Your models", count: others.length, small: true,
    body: `<div class="mg-row">${others.map(magCard).join("")}</div>` });
  if (big.length) sections.push({ title: "The big ones", head: "The big ones", count: big.length, small: true,
    body: `<div class="mg-bigs">${big.map((r) => { const s = magStatus(r); return `<article class="card mg-bigone" data-id="${r.id}" tabindex="0">
        <div class="mg-gb">${estFootprint(r)}<small>GB</small></div><h4 class="mg-name">${esc(recipeTitle(r))}</h4>
        <div class="mg-bigmeta">${engineBadge(r)}${s.tag}</div>
        <div class="mg-actions">${s.primary}<button class="btn small ghost" data-act="more" aria-label="More actions">⋯</button></div></article>`; }).join("")}</div>` });
  if (examplesModels.length) sections.push({ title: "Examples", head: "Examples", count: examplesModels.length, small: true,
    body: `<div class="mg-row">${examplesModels.map(magExampleCard).join("")}</div>` });
  if (agents.length || exampleAgents.length) sections.push({ title: "Agents", head: "Agents", count: agents.length + exampleAgents.length, small: true,
    body: `<div class="mg-agents">${agents.map(magAgent).join("")}${exampleAgents.map((e) => `<div class="mg-agent mg-example"><span class="mg-tag dim">Example · agent</span>
      <h4 class="mg-name">${esc(e.name)}</h4><div class="mg-actions admin-only"><button class="btn small go" data-cat="${esc(e.file)}">＋ Add</button></div></div>`).join("")}</div>` });

  const engines = new Set(models.map(engineOf)).size;
  const fitsNow = models.filter((r) => !RUNNING.includes(r.status) && fitInfo(r).cls === "ok").length;
  const runningNames = models.filter((r) => RUNNING.includes(r.status)).map(recipeTitle);
  const num = (i) => String(i + 2).padStart(2, "0");
  return `<div class="mag">
    <header class="mg-mast"><h1>The <em>Recipes</em></h1>
      <div class="mg-issue">${list.length} recipe${list.length === 1 ? "" : "s"} · ${engines} engine${engines === 1 ? "" : "s"}</div></header>
    <div class="mg-strip"><span>Fits now: <b>${fitsNow}</b></span><span>Running: <b>${runningNames.length ? esc(runningNames.join(", ")) : "nothing"}</b></span>
      <span class="mg-hint">Missing weights? <b>Start</b> fetches them.</span></div>
    ${cover ? `<section class="mg-coverrow">${magCover(cover)}
      <nav class="mg-toc" aria-label="Sections"><h3>Sections</h3><ol>
        <li data-mg-go="cover"><span class="n">01</span><b>${cover.status === "ready" ? "Now running" : "Start here"}: ${esc(recipeTitle(cover))}</b><span class="pg">${esc(ENGINE_LABEL[engineOf(cover)] ?? "")}</span></li>
        ${sections.map((s, i) => `<li data-mg-go="${i}"><span class="n">${num(i)}</span><b>${s.title}</b><span class="pg">${s.count} recipe${s.count === 1 ? "" : "s"}</span></li>`).join("")}
      </ol></nav></section>` : ""}
    ${sections.map((s, i) => `<section class="mg-sec" id="mg-sec-${i}"><div class="mg-num">${num(i)}</div>
      <h2 class="${s.small ? "small" : ""}">${s.head}</h2>${s.body}</section>`).join("")}
  </div>`;
}

$("#recipes").addEventListener("click", (ev) => {
  const go = ev.target.closest("[data-mg-go]");
  if (!go) return;
  const target = go.dataset.mgGo === "cover" ? $(".mg-cover") : $(`#mg-sec-${go.dataset.mgGo}`);
  target?.scrollIntoView({ behavior: "smooth", block: "start" });
});

// "Clear filters, show the magazine" on the filtered card grid.
$("#recipes").addEventListener("click", (ev) => {
  if (!ev.target.closest("[data-mag-reset]")) return;
  Object.assign(view, { search: "", status: "", host: "", engine: "", tags: [], group: "" });
  $("#recipe-search").value = "";
  saveView();
  renderRecipes();
});
