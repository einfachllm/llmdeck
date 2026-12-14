"use strict";
/* Benchmarks tab: run a saved benchmark, compare two runs, and browse / restore recipe versions.
   Loaded after app.js and uses its helpers ($, api, esc, toast, fmtTime, state, kindOf, recipeTitle). */

const bench = { runs: [], selected: [], running: false, versions: [], loadSeq: 0 };

const benchNum = (v, d = 1) => (v == null ? "–" : Number(v).toFixed(d));

function benchModels() {
  return state.recipes.filter((r) => kindOf(r) === "model" && r.status === "ready");
}

function renderBenchForm() {
  const sel = $("#bench-model");
  const cur = sel.value;
  const models = benchModels();
  sel.innerHTML = models.length
    ? models.map((r) => `<option value="${r.id}">${esc(recipeTitle(r))}</option>`).join("")
    : `<option value="">No running model — start one on the Recipes tab</option>`;
  if (cur && models.some((r) => String(r.id) === cur)) sel.value = cur;
  const ok = models.length > 0 && !bench.running;
  for (const id of ["bench-prompt", "bench-agents", "bench-maxtokens", "bench-api", "bench-reasoning", "bench-note"]) {
    if ($(`#${id}`)) $(`#${id}`).disabled = !models.length;
  }
  $("#btn-bench-run").disabled = !ok;
}

function renderBenchFilters() {
  const keep = $("#bench-filter").value;
  const recipes = state.recipes.filter((r) => kindOf(r) === "model");
  $("#bench-filter").innerHTML = `<option value="">All recipes</option>` +
    recipes.map((r) => `<option value="${r.id}">${esc(recipeTitle(r))}</option>`).join("");
  $("#bench-filter").value = keep;
  const keepH = $("#hist-recipe").value;
  $("#hist-recipe").innerHTML = `<option value="">Choose a recipe…</option>` +
    recipes.map((r) => `<option value="${r.id}">${esc(recipeTitle(r))}</option>`).join("");
  $("#hist-recipe").value = keepH;
}

function renderBenchTable() {
  const filter = $("#bench-filter").value;
  const runs = bench.runs.filter((b) => !filter || String(b.recipe_id) === filter);
  $("#bench-empty").classList.toggle("hidden", runs.length > 0);
  $("#bench-table").classList.toggle("hidden", runs.length === 0);
  $("#bench-rows").innerHTML = runs.map((b) => {
    const s = b.summary || {};
    const picked = bench.selected.includes(b.id);
    const order = picked ? (bench.selected.indexOf(b.id) === 0 ? "A" : "B") : "";
    return `<tr data-id="${b.id}">
      <td><input type="checkbox" data-pick="${b.id}" ${picked ? "checked" : ""} aria-label="Select run ${b.id} to compare"> <b class="bench-ab">${order}</b></td>
      <td title="${esc(fmtTime(b.created_at))}">${esc(fmtTime(b.created_at))}</td>
      <td>${esc(b.recipe_name)} <span class="bench-ver mono">${b.version ? `v${b.version}` : ""}</span></td>
      <td>${esc(b.host_name)}</td>
      <td class="mono num">${benchNum(s.throughput_tps)}</td>
      <td class="mono num">${benchNum(s.avg_tps)}</td>
      <td class="mono num">${benchNum(s.ttft_p95, 2)}</td>
      <td class="mono num">${s.agents ?? "–"}${s.errors ? ` <span class="bench-bad">(${s.errors} failed)</span>` : ""}</td>
      <td class="bench-note"><button class="btn small ghost" data-note="${b.id}" title="Edit note">${b.note ? esc(b.note) : "＋ note"}</button></td>
      <td><button class="btn small ghost" data-reuse="${b.id}" title="${esc(b.params?.prompt || "Reuse prompt")}">Use</button> <button class="btn small ghost danger admin-only" data-del="${b.id}" title="Delete this result">✕</button></td>
    </tr>`;
  }).join("");
  $("#btn-bench-compare").disabled = bench.selected.length !== 2;
  $("#bench-pick-hint").textContent = bench.selected.length === 2 ? "A is the baseline, B is the change."
    : "Tick two runs to compare them (the first you tick is A, the baseline).";
}

async function loadBenchmarks() {
  renderBenchForm();
  renderBenchFilters();
  const filter = $("#bench-filter").value;
  const seq = ++bench.loadSeq;
  const url = filter ? `/api/benchmarks?limit=300&recipe_id=${encodeURIComponent(filter)}` : "/api/benchmarks?limit=300";
  let runs;
  try {
    runs = await api(url);
  } catch (e) { toast(e.message, "bad"); return; }
  if (seq !== bench.loadSeq) return;
  bench.runs = runs;
  bench.selected = bench.selected.filter((id) => bench.runs.some((b) => b.id === id));
  renderBenchTable();
  if ($("#hist-recipe").value) loadHistory();
}

async function runBenchmark() {
  const recipeId = $("#bench-model").value;
  const prompt = $("#bench-prompt").value.trim();
  if (!recipeId) return;
  if (!prompt) { toast("Type the prompt every agent should run", "bad"); return; }
  bench.running = true;
  renderBenchForm();
  $("#bench-status").textContent = "Measuring… a short warm-up request, then all agents at once. This can take a minute.";
  try {
    const body = {
      prompt,
      agents: Number($("#bench-agents").value) || 8,
      max_tokens: Number($("#bench-maxtokens").value) || 256,
      api: $("#bench-api")?.value || "auto",
      note: $("#bench-note").value.trim(),
    };
    const reasoning = ($("#bench-reasoning")?.value || "").trim();
    if (reasoning) body.reasoning_effort = reasoning;
    const saved = await api(`/api/recipes/${recipeId}/benchmarks`, { method: "POST", body });
    toast(`Saved: ${benchNum(saved.summary.throughput_tps)} tok/s for ${saved.recipe_name} v${saved.version}`);
    $("#bench-note").value = "";
    await loadBenchmarks();
  } catch (e) { toast(e.message, "bad"); }
  finally {
    bench.running = false;
    $("#bench-status").textContent = "";
    renderBenchForm();
  }
}

/* ---- compare ---- */

function diffLines(lines) {
  return `<pre class="bench-diff">${(lines || []).map((ln) => {
    const cls = ln.startsWith("+") ? "add" : ln.startsWith("-") ? "del" : ln.startsWith("@@") ? "hunk" : "";
    return `<span class="${cls}">${esc(ln)}</span>`;
  }).join("\n")}</pre>`;
}

function changeList(changes) {
  return changes.map((c) => `<div class="bench-change"><b class="mono">${esc(c.field)}</b>${c.lines
    ? diffLines(c.lines)
    : `<span class="mono"><span class="bench-del">${esc(c.from ?? "–")}</span> → <span class="bench-add">${esc(c.to ?? "–")}</span></span>`}</div>`).join("");
}

async function compareSelected() {
  const [a, b] = bench.selected;
  let out;
  try { out = await api(`/api/benchmarks/compare?a=${a}&b=${b}`); } catch (e) { toast(e.message, "bad"); return; }
  const name = (x) => `${esc(x.recipe_name)} ${x.version ? `v${x.version}` : ""} <span class="muted">(#${x.id}${x.note ? `, ${esc(x.note)}` : ""})</span>`;
  const rows = out.metrics.map((m) => {
    const cls = m.better === "a" ? "bench-bad" : m.better === "b" ? "bench-good" : "muted";
    const pct = m.percent == null ? "" : `${m.percent > 0 ? "+" : ""}${m.percent}%`;
    const verdict = m.better === "same" ? "no real change" : m.better === "b" ? "B better" : m.better === "a" ? "A better" : "";
    return `<tr><td>${esc(m.label)}</td><td class="mono num">${benchNum(m.a, m.key === "errors" ? 0 : 2)}</td><td class="mono num">${benchNum(m.b, m.key === "errors" ? 0 : 2)}</td>
      <td class="mono num ${cls}">${pct}</td><td class="${cls}">${verdict}</td><td class="muted">${esc(m.unit)}${m.direction === "lower" ? " · lower is better" : ""}</td></tr>`;
  }).join("");
  $("#bench-compare").innerHTML = `
    <h3>Compare</h3>
    <p><b>A</b> ${name(out.a)}<br><b>B</b> ${name(out.b)}</p>
    ${out.warnings.length ? `<p class="bench-warn">⚠ Not a like-for-like comparison: ${out.warnings.map(esc).join("; ")}.</p>` : ""}
    <div class="table-wrap"><table class="table"><thead><tr><th>Metric</th><th>A</th><th>B</th><th>Change</th><th></th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
    <h4>What changed in the recipe</h4>
    ${out.config_changes == null ? `<p class="muted">The recipe versions are not known for one of the runs.</p>`
      : out.config_changes.length ? changeList(out.config_changes) : `<p class="muted">Same settings in both runs${out.a.version === out.b.version ? " (same version)" : ""}: the difference is noise or the machine.</p>`}`;
  $("#bench-compare").classList.remove("hidden");
  $("#bench-compare").scrollIntoView({ block: "nearest", behavior: "smooth" });
}

$("#bench-rows").addEventListener("click", async (ev) => {
  const pick = ev.target.closest("[data-pick]");
  if (pick) {
    const id = Number(pick.dataset.pick);
    bench.selected = pick.checked ? [...bench.selected, id].slice(-2) : bench.selected.filter((x) => x !== id);
    renderBenchTable();
    return;
  }
  const note = ev.target.closest("[data-note]");
  if (note) {
    const id = Number(note.dataset.note);
    const cur = bench.runs.find((b) => b.id === id)?.note || "";
    const text = window.prompt("Note for this result (what you changed):", cur);
    if (text === null) return;
    try { await api(`/api/benchmarks/${id}`, { method: "PUT", body: { note: text } }); await loadBenchmarks(); } catch (e) { toast(e.message, "bad"); }
    return;
  }
  const reuse = ev.target.closest("[data-reuse]");
  if (reuse) {
    const run = bench.runs.find((b) => b.id === Number(reuse.dataset.reuse));
    if (run && run.params) {
      $("#bench-prompt").value = run.params.prompt || "";
      if (run.params.agents) $("#bench-agents").value = run.params.agents;
      if (run.params.max_tokens) $("#bench-maxtokens").value = run.params.max_tokens;
      if ($("#bench-api")) $("#bench-api").value = run.params.api || "auto";
      if ($("#bench-reasoning")) $("#bench-reasoning").value = run.params.reasoning_effort || "";
      $("#bench-prompt").focus();
      toast(`Loaded prompt from run #${run.id}`);
    }
    return;
  }
  const del = ev.target.closest("[data-del]");
  if (del && window.confirm("Delete this benchmark result?")) {
    try { await api(`/api/benchmarks/${del.dataset.del}`, { method: "DELETE" }); await loadBenchmarks(); } catch (e) { toast(e.message, "bad"); }
  }
});

/* ---- recipe history ---- */

async function loadHistory() {
  const id = $("#hist-recipe").value;
  const box = $("#hist-list");
  if (!id) { delete box.dataset.recipe; box.innerHTML = `<p class="muted">Pick a recipe to see every version of its settings.</p>`; return; }
  let versions;
  try { versions = await api(`/api/recipes/${id}/versions`); } catch (e) { toast(e.message, "bad"); return; }
  if ($("#hist-recipe").value !== id) return; // a newer selection owns the list
  bench.versions = versions;
  box.dataset.recipe = id;
  const recipe = state.recipes.find((r) => String(r.id) === id);
  const running = recipe && ["ready", "loading", "starting"].includes(recipe.status);
  box.innerHTML = bench.versions.map((v, i) => `<div class="bench-version" data-v="${v.version}">
    <div class="bench-version-head">
      <b class="mono">v${v.version}</b>${i === 0 ? ` <span class="bench-tag">current</span>` : ""}
      <span class="muted">${esc(fmtTime(v.created_at))}${v.created_by ? ` · ${esc(v.created_by)}` : ""}</span>
      ${v.benchmarks ? `<span class="bench-tag" title="Saved benchmarks measured with this version">${v.benchmarks} benchmark${v.benchmarks > 1 ? "s" : ""}</span>` : ""}
      <button class="btn small ghost" data-vnote="${v.version}">${v.note ? esc(v.note) : "＋ note"}</button>
      <span class="spacer"></span>
      ${v.changed.length ? `<button class="btn small ghost" data-vdiff="${v.version}">Changes: ${v.changed.map(esc).join(", ")}</button>` : ""}
      ${i > 0 ? `<button class="btn small admin-only" data-vrestore="${v.version}" ${running ? 'disabled title="Stop the model first"' : ""}>Restore</button>` : ""}
    </div><div class="bench-version-diff hidden"></div></div>`).join("");
}

$("#hist-list").addEventListener("click", async (ev) => {
  const id = ev.currentTarget.dataset.recipe;
  if (!id) return;
  const row = ev.target.closest("[data-v]");
  if (!row) return;
  const v = Number(row.dataset.v);
  if (ev.target.closest("[data-vdiff]")) {
    const box = row.querySelector(".bench-version-diff");
    if (!box.classList.contains("hidden")) { box.classList.add("hidden"); return; }
    try {
      const d = await api(`/api/recipes/${id}/versions/${v - 1}/diff/${v}`);
      box.innerHTML = changeList(d.changes);
      box.classList.remove("hidden");
    } catch (e) { toast(e.message, "bad"); }
  } else if (ev.target.closest("[data-vnote]")) {
    const text = window.prompt("Note for this version:", bench.versions.find((x) => x.version === v)?.note || "");
    if (text === null) return;
    try { await api(`/api/recipes/${id}/versions/${v}`, { method: "PUT", body: { note: text } }); loadHistory(); } catch (e) { toast(e.message, "bad"); }
  } else if (ev.target.closest("[data-vrestore]")) {
    if (!window.confirm(`Put the settings of v${v} back? This saves them as a new version; nothing is lost.`)) return;
    try {
      await api(`/api/recipes/${id}/versions/${v}/restore`, { method: "POST" });
      toast(`Restored v${v} as the newest version`);
      await loadHistory();
    } catch (e) { toast(e.message, "bad"); }
  }
});

$("#btn-bench-run").addEventListener("click", runBenchmark);
$("#btn-bench-compare").addEventListener("click", compareSelected);
$("#bench-filter").addEventListener("change", loadBenchmarks);
$("#hist-recipe").addEventListener("change", loadHistory);
