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
      ${e.requires?.length ? `<ul class="catalog-req">${e.requires.map((req) => `<li>${esc(req)}</li>`).join("")}</ul>` : ""}
      <div class="mg-actions admin-only"><button class="btn small go" data-cat="${esc(e.file)}" data-cat-start="1">▶ Start</button><button class="btn small ghost" data-cat="${esc(e.file)}">＋ Add</button></div>
    </article>`;
}

// A model family's name from its weights: "Qwen3.8-27B-NVFP4" -> "Qwen3.8 27B".
const QUANT_WORDS = /^(nvfp4|fp4|fp8|int4|int8|bf16|fp16|awq|gptq|gguf|mlx|local|q\d.*)$/i;
function familyName(ids, fallback) {
  const w = ids.map((id) => state.weights.find((x) => x.id === id)).find(Boolean);
  if (!w) return fallback;
  const parts = w.name.split(/[-_ ]+/);
  while (parts.length > 1 && QUANT_WORDS.test(parts[parts.length - 1])) parts.pop();
  return parts.join(" ");
}

// Recipes that load the same weights are one model, whatever engine or drafter they use.
// The weights a recipe serves: the entry its model path names, else its primary (first) entry. Some
// recipes list a drafter first, so the order alone is not enough.
function servedWeight(r) {
  const ids = magWeightIds(r);
  const model = r.model || "";
  const named = ids.map((id) => state.weights.find((x) => x.id === id)).filter((w) => w && model.includes(w.name))
    .sort((x, y) => y.name.length - x.name.length)[0];
  return named ? named.id : ids[0] ?? null;
}

// Recipes that serve the same weights are one model, whatever engine or drafter they use. A shared
// drafter alone does not join two models.
function modelFamilies(models) {
  const groups = new Map();
  for (const r of models) {
    const k = servedWeight(r) ?? `recipe-${r.id}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const size = (r) => estFootprint(r) ?? 1e9;
  return [...groups.values()].map((g) => g.sort((a, b) => size(a) - size(b)));
}

function magazineHtml(list) {
  const models = list.filter((r) => kindOf(r) === "model");
  const have = new Set(state.recipes.map((r) => r.name.toLowerCase()));
  const examples = (typeof catalogEntries !== "undefined" ? catalogEntries : [])
    .filter((e) => e.kind === "model" && !have.has(e.name.toLowerCase()));

  // Cover: what runs, else the smallest model that fits now, else the smallest one.
  const bySize = [...models].sort((a, b) => (estFootprint(a) ?? 1e9) - (estFootprint(b) ?? 1e9));
  const cover = models.find((r) => r.status === "ready") || models.find((r) => RUNNING.includes(r.status))
    || bySize.find((r) => fitInfo(r).cls === "ok" && !needsWeights(r)) || bySize[0];

  // One section per model (smallest setup first); models with a single recipe share "Other models".
  const fams = modelFamilies(models);
  const smallest = (g) => estFootprint(g[0]) ?? 1e9;
  const multi = fams.filter((g) => g.length > 1).sort((a, b) => smallest(a) - smallest(b));
  const singles = fams.filter((g) => g.length === 1).map((g) => g[0])
    .sort((a, b) => (estFootprint(a) ?? 1e9) - (estFootprint(b) ?? 1e9));

  const sections = [];
  for (const fam of multi) {
    const name = familyName([servedWeight(fam[0])], servedName(fam[0]));
    const ports = new Set(fam.map((r) => `${r.host_id}:${r.host_port}`));
    sections.push({ title: esc(name), count: fam.length,
      head: `${esc(name)}<span class="mg-sub">${fam.length} setups${ports.size === 1 ? " · one port" : ""}</span>`,
      body: `<div class="mg-row">${fam.map(magCard).join("")}</div>` });
  }
  if (singles.length) sections.push({ title: multi.length ? "Other models" : "Your models", head: multi.length ? "Other models" : "Your models",
    count: singles.length, body: `<div class="mg-row">${singles.map(magCard).join("")}</div>` });
  if (examples.length) sections.push({ title: "Examples", head: "Examples", count: examples.length,
    body: `<div class="mg-row">${examples.map(magExampleCard).join("")}</div>` });

  const engines = new Set(models.map(engineOf)).size;
  const fitsNow = models.filter((r) => !RUNNING.includes(r.status) && fitInfo(r).cls === "ok").length;
  const runningNames = models.filter((r) => RUNNING.includes(r.status)).map(recipeTitle);
  const num = (i) => String(i + 2).padStart(2, "0");
  return `<div class="mag">
    <header class="mg-mast"><h1>The <em>Recipes</em></h1>
      <div class="mg-issue">${models.length} model${models.length === 1 ? "" : "s"} · ${engines} engine${engines === 1 ? "" : "s"}</div></header>
    <div class="mg-strip"><span>Fits now: <b>${fitsNow}</b></span><span>Running: <b>${runningNames.length ? esc(runningNames.join(", ")) : "nothing"}</b></span>
      <span class="mg-hint">Missing weights? <b>Start</b> fetches them.</span></div>
    ${cover ? `<section class="mg-coverrow">${magCover(cover)}
      <nav class="mg-toc" aria-label="Sections"><h3>Sections</h3><ol>
        <li data-mg-go="cover"><span class="n">01</span><b>${cover.status === "ready" ? "Now running" : "Start here"}: ${esc(recipeTitle(cover))}</b><span class="pg">${esc(ENGINE_LABEL[engineOf(cover)] ?? "")}</span></li>
        ${sections.map((s, i) => `<li data-mg-go="${i}"><span class="n">${num(i)}</span><b>${s.title}</b><span class="pg">${s.count} recipe${s.count === 1 ? "" : "s"}</span></li>`).join("")}
      </ol></nav></section>` : ""}
    ${sections.map((s, i) => `<section class="mg-sec" id="mg-sec-${i}"><div class="mg-num">${num(i)}</div>
      <h2>${s.head}</h2>${s.body}</section>`).join("")}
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
  Object.assign(view, { search: "", status: "", host: "", engine: "", tags: [], group: "", kind: "" });
  $("#recipe-search").value = "";
  saveView();
  renderRecipes();
});
