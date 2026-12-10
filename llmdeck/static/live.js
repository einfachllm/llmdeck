"use strict";

/* ---------------- live playground ---------------- */

const LIVE_EXAMPLES = [
  "Explain quantum entanglement in one paragraph.",
  "Write a haiku about a GPU.",
  "What is the capital of France?",
  "List three uses of a local LLM, briefly.",
];
const live = { rows: [], running: false, controller: null, history: [], selected: "", showThinking: true, api: "auto", chainTurns: false, responseIds: [] };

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
  if ($("#live-api")) $("#live-api").disabled = !chosen;
  if ($("#live-reasoning")) $("#live-reasoning").disabled = !chosen;
  $("#btn-live-run").disabled = !chosen || live.running;
}

function updateLiveChainUi() {
  const b = $("#btn-live-chain");
  const r = $("#btn-live-reset");
  const active = live.responseIds.filter(Boolean).length;
  if (b) {
    b.textContent = live.chainTurns
      ? (active ? `🔗 Chain turns: on (${active})` : "🔗 Chain turns: on")
      : "🔗 Chain turns: off";
    b.setAttribute("aria-pressed", String(live.chainTurns));
  }
  if (r) r.classList.toggle("hidden", !active);
}

function liveRow(row) {
  const n = row.index + 1;
  const tps = row.tps != null ? Number(row.tps).toFixed(1) : (row.finished ? "–" : "…");
  const state = row.error ? "error" : row.finished ? "done" : "live";
  const ttft = row.ttft != null ? `${Number(row.ttft).toFixed(2)}s` : "…";
  const ptok = row.prompt_tokens != null ? `${row.prompt_estimated ? "~" : ""}${row.prompt_tokens}` : "…";
  const cached = row.cached_tokens ? `<span>cached ${row.cached_tokens}</span>` : "";
  const rid = row.response_id ? `<span title="response_id: ${esc(row.response_id)}">${esc(row.response_id.slice(0, 14))}</span>` : "";
  const thinking = live.showThinking && row.reasoning
    ? `<span class="live-thinking" title="The model's reasoning tokens">${esc(row.reasoning)}</span>${row.output ? "\n\n" : ""}`
    : "";
  const answer = row.output ? esc(row.output) : (!thinking && !row.error ? "…" : "");
  const err = row.error ? `${thinking || answer ? "\n" : ""}<span class="live-error">${esc(row.error)}</span>` : "";
  return `<article class="live-card ${state}" data-live-row="${row.index}">
    <div class="live-card-head"><span class="live-card-num mono">AGENT ${String(n).padStart(3, "0")}</span>
      <span class="live-card-speed mono">${tps}<small> tok/s</small></span></div>
    <div class="live-prompt" title="${esc(row.prompt)}">${esc(row.prompt)}</div>
    <pre class="live-output">${thinking}${answer}${err}</pre>
    <div class="live-card-foot mono"><span>${row.tokens || 0} tok</span><span>TTFT ${ttft}</span><span>prefill ${ptok} tok</span>${cached}${rid}<span>${row.elapsed || 0}s</span></div>
  </article>`;
}

function renderLiveCards() {
  $("#live-empty").classList.toggle("hidden", live.rows.length > 0);
  $("#live-cards").innerHTML = live.rows.map(liveRow).join("");
  if (live.running) {
    for (const el of $$("#live-cards .live-output")) {
      el.scrollTop = el.scrollHeight;
    }
  }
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
  const apiMode = ($("#live-api")?.value || live.api || "auto");
  const reasoningEffort = ($("#live-reasoning")?.value || "").trim();
  const reqBody = {
    recipe_id: chosen.id,
    model: servedName(chosen) || chosen.model || chosen.name,
    prompts,
    max_tokens: maxTokens,
    api: live.chainTurns ? "responses" : apiMode,
  };
  if (reasoningEffort) reqBody.reasoning_effort = reasoningEffort;
  if (live.chainTurns && live.responseIds.some(Boolean)) {
    reqBody.previous_response_ids = Array.from({ length: agents }, (_, i) => live.responseIds[i] || null);
  }
  try {
    const res = await fetch("/api/live/run", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reqBody),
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
          for (const r of live.rows) {
            if (r.response_id) live.responseIds[r.index] = r.response_id;
          }
          updateLiveChainUi();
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

$("#live-model").addEventListener("change", (ev) => { live.selected = ev.target.value; live.responseIds = []; updateLiveChainUi(); renderLiveModels(); });
$("#live-api")?.addEventListener("change", (ev) => { live.api = ev.target.value; });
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
$("#btn-live-chain")?.addEventListener("click", () => {
  live.chainTurns = !live.chainTurns;
  if (live.chainTurns && $("#live-api")) {
    live.api = "responses";
    $("#live-api").value = "responses";
  }
  updateLiveChainUi();
});
$("#btn-live-reset")?.addEventListener("click", () => {
  live.responseIds = [];
  updateLiveChainUi();
  toast("Cleared previous_response_id session", "ok");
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

