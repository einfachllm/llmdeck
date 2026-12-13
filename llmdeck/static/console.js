"use strict";

/* Console tab: one big live number, the memory map, the latest gateway requests and today's totals.
 * Usage tab: what went through the /v1 gateway over 24 h / 7 d / 30 d, by model and by client.
 * Live rates come from the recipes' metrics (the 5 s status poll); requests from /api/usage/*. */

const cx = { hist: [], peak: { gen: 0, prompt: 0 }, live: null, host: null, usage: null, range: "7d", usageSeq: 0 };
const CX_HIST = 60;  // samples at the 5 s poll: the last 5 minutes
try { cx.range = localStorage.getItem("llm.usageRange") || "7d"; } catch { /* storage unavailable */ }

/* ---------- small helpers ---------- */

function fmtCount(n) {
  if (n == null) return "–";
  const a = Math.abs(n);
  if (a >= 1e9) return `${+(n / 1e9).toFixed(2)} B`;
  if (a >= 1e6) return `${+(n / 1e6).toFixed(a >= 1e8 ? 0 : 1)} M`;
  if (a >= 1e4) return `${+(n / 1e3).toFixed(a >= 1e5 ? 0 : 1)} k`;
  return Math.round(n).toLocaleString();
}
const fmtMs = (ms) => ms == null ? "–" : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
const fmtUsd = (v) => v == null ? "–" : `$ ${v >= 100 ? Math.round(v).toLocaleString() : v.toFixed(2)}`;
function niceMax(v) {
  if (!(v > 0)) return 10;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map((m) => m * p).find((m) => m >= v);
}
const SERIES_VARS = ["var(--s1)", "var(--s2)", "var(--s3)", "var(--s4)"];
const seriesColor = (name, i) => name === "other" ? "var(--s-other)" : SERIES_VARS[i % SERIES_VARS.length];
const clockOf = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : fmtHub(d, { hour: "2-digit", minute: "2-digit", second: "2-digit" }); };

/* ---------- live aggregate from the status poll ---------- */

function cxAgg(recipes) {
  const models = recipes.filter((r) => kindOf(r) === "model" && RUNNING.includes(r.status));
  const withM = models.filter((r) => r.metrics && Object.keys(r.metrics).length);
  const sum = (k) => withM.reduce((a, r) => a + (r.metrics[k] || 0), 0);
  const avg = (k) => { const v = withM.map((r) => r.metrics[k]).filter((x) => typeof x === "number"); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  return { models, withM, gen: sum("gen_tps"), prompt: sum("prompt_tps"), running: sum("running"), waiting: sum("waiting"),
           kv: avg("kv_cache"), hit: avg("prefix_hit") };
}

function recordConsole(recipes) {
  const a = cxAgg(recipes);
  if (!a.models.length && !cx.hist.length) return;
  cx.hist.push({ t: Date.now(), gen: a.gen, prompt: a.prompt });
  if (cx.hist.length > CX_HIST) cx.hist.shift();
  cx.peak.gen = Math.max(cx.peak.gen, a.gen);
  cx.peak.prompt = Math.max(cx.peak.prompt, a.prompt);
}

/* Generation speed of one request. Over the time after the first token when that is long enough to
 * measure; else (an answer that came in one piece) over the whole request, which includes the prompt. */
const MIN_DECODE_MS = 100;
function reqTps(r) {
  const out = r.output_tokens, total = r.total_ms;
  if (!out || !total) return "–";
  const decode = r.ttft_ms != null ? total - r.ttft_ms : 0;
  if (out > 1 && decode >= MIN_DECODE_MS) return fmtTps((out - 1) / (decode / 1000));
  return `<span title="Answer arrived in one piece: tokens over the whole request">≥${fmtTps(out / (total / 1000))}</span>`;
}

/* An area (or line) chart of the sampled history, with a hover title per sample. */
function cxHistoryChart(key, { w = 400, h = 130, area = true, label = "" } = {}) {
  const pts = cx.hist;
  if (pts.length < 2) return `<div class="cx-chart-empty">Collecting… the chart fills in over the next minutes.</div>`;
  const max = niceMax(Math.max(...pts.map((p) => p[key]), 1));
  const x = (i) => (i / (CX_HIST - 1)) * w;
  const off = CX_HIST - pts.length;
  const y = (v) => h - 12 - (v / max) * (h - 26);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${x(i + off).toFixed(1)} ${y(p[key]).toFixed(1)}`).join(" ");
  const step = w / (CX_HIST - 1);
  const hits = pts.map((p, i) => `<rect x="${(x(i + off) - step / 2).toFixed(1)}" y="0" width="${step.toFixed(1)}" height="${h}" class="cx-hit"><title>${esc(clockOf(new Date(p.t).toISOString()))} · ${fmtTps(p[key])} tok/s</title></rect>`).join("");
  const last = pts[pts.length - 1];
  return `<div class="cx-plot"><span class="cx-tick-h" style="right:0;top:${((y(max) - 14) / h * 100).toFixed(1)}%">${fmtCount(max)}</span><svg class="cx-chart" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="${esc(label)}: last ${fmtTps(last[key])} tok/s, peak ${fmtTps(Math.max(...pts.map((p) => p[key])))} over the last ${Math.round((last.t - pts[0].t) / 60000) || 1} min">
    <line class="cx-grid" x1="0" x2="${w}" y1="${y(max)}" y2="${y(max)}"/><line class="cx-grid" x1="0" x2="${w}" y1="${y(max / 2)}" y2="${y(max / 2)}"/><line class="cx-axis" x1="0" x2="${w}" y1="${h - 12}" y2="${h - 12}"/>
    ${area ? `<path class="cx-area" d="${line} L${x(CX_HIST - 1)} ${h - 12} L${x(off)} ${h - 12} Z"/>` : ""}
    <path class="cx-line${area ? "" : " plain"}" d="${line}"/>
    <circle class="cx-dot" cx="${x(CX_HIST - 1)}" cy="${y(last[key]).toFixed(1)}" r="4"/>
    ${hits}
  </svg><div class="cx-xaxis"><span>−5 min</span><span>now</span></div></div>`;
}

/* ---------- memory map: one cell per GB (or more on big machines) ---------- */

function cxMemoryMap(h) {
  const m = h?.system?.memory;
  if (!h || !h.online || !m?.total_gb) return `<div class="cx-chart-empty">No memory reading from this host.</div>`;
  const total = m.total_gb, used = m.used_gb ?? (total - (m.available_gb ?? 0));
  const per = total <= 160 ? 1 : Math.ceil(total / 128);
  const n = Math.max(1, Math.round(total / per));
  const running = runningModelsOn(h.id);
  const cells = [];
  let usedByModels = 0;
  const legend = [];
  for (const r of running) {
    const gb = estFootprint(r) ?? used / running.length;
    const k = Math.max(1, Math.round(gb / per));
    usedByModels += gb;
    const hot = (r.metrics?.gen_tps || 0) > 0 || (r.metrics?.prompt_tps || 0) > 0;
    for (let i = 0; i < k && cells.length < n; i++) cells.push({ cls: `m${hot ? " hot" : ""}`, color: segColor(r), title: `${recipeTitle(r)} · ~${Math.round(gb)} GB` });
    legend.push(`<span><i style="background:${segColor(r)}"></i>${esc(recipeTitle(r))} <b>~${Math.round(gb)} GB</b>${hot ? ` <em class="cx-busy">busy</em>` : ""}</span>`);
  }
  const other = Math.max(0, Math.round((used - usedByModels) / per));
  for (let i = 0; i < other && cells.length < n; i++) cells.push({ cls: "used", title: "In use by other programs" });
  while (cells.length < n) cells.push({ cls: "free", title: "Free" });
  legend.push(`<span><i class="used"></i>Other use</span><span><i class="free"></i>Free <b>${(m.available_gb ?? 0).toFixed(1)} GB</b></span>`);
  return `<div class="cx-map" role="img" aria-label="Memory of ${esc(maskAddr(h.name))}: ${used.toFixed(1)} of ${total} GB in use, ${running.length} model(s) loaded">
      ${cells.map((c) => `<span class="cx-cell ${c.cls}"${c.color ? ` style="background:${c.color}"` : ""} title="${esc(c.title)}"></span>`).join("")}
    </div>
    <div class="cx-legend">${legend.join("")}</div>
    <div class="cx-note mono">1 cell = ${per} GB · bright = generating now</div>`;
}

/* ---------- Console ---------- */

async function loadConsole() {
  try { cx.live = await api("/api/usage/live?limit=12"); } catch { /* keep last; the live numbers still render */ }
  renderConsole();
}

function renderConsole() {
  const root = $("#console-root");
  if (!root || state.tab !== "console") return;
  const a = cxAgg(state.recipes);
  const live = cx.live;
  const recent = live?.recent || [];
  const okTtft = recent.filter((r) => r.status < 400 && r.ttft_ms != null).map((r) => r.ttft_ms).sort((x, y) => x - y);
  const ttft50 = okTtft.length ? okTtft[Math.floor((okTtft.length - 1) / 2)] : null;
  const online = state.hosts.filter((h) => h.online);
  if (!online.some((h) => h.id === cx.host)) cx.host = (online.find((h) => h.is_local) || online[0])?.id ?? null;
  const host = state.hosts.find((h) => h.id === cx.host);
  const m = host?.system?.memory;
  const multi = state.hosts.length > 1;
  const serving = a.models.length;

  const hero = `
    <div class="cx-cellbox">
      <div class="cx-lbl">Decode · all models</div>
      <div class="cx-big-row"><span class="cx-big">${serving ? fmtTps(a.gen) : "–"}</span><span class="cx-unit">tok/s</span></div>
      <div class="cx-sub mono">${serving ? `${serving} model${serving === 1 ? "" : "s"} serving · ${a.running} request${a.running === 1 ? "" : "s"} running · ${a.waiting} waiting`
        : `Nothing is serving. Start a model on <button type="button" class="linkish" data-cx="recipes">Recipes</button>.`}</div>
      ${cxHistoryChart("gen", { label: "Decode tokens per second" })}
    </div>
    <div class="cx-cellbox">
      <div class="cx-lbl">Prefill · prompt reading</div>
      <div class="cx-big-row"><span class="cx-mid">${serving ? fmtTps(a.prompt) : "–"}</span><span class="cx-unit">tok/s</span></div>
      <div class="cx-sub mono">Peak this session: ${fmtTps(cx.peak.prompt)} tok/s prefill · ${fmtTps(cx.peak.gen)} tok/s decode</div>
      <div class="cx-tiles">
        <div class="cx-tile"><div class="cx-lbl">TTFT p50</div><div class="cx-tile-v">${fmtMs(ttft50)}</div><div class="cx-tile-k">last ${okTtft.length || 0} requests</div></div>
        <div class="cx-tile"><div class="cx-lbl">KV cache</div><div class="cx-tile-v">${a.kv == null ? "–" : `${Math.round(a.kv)} %`}</div><div class="cx-tile-k">in use</div></div>
        <div class="cx-tile"><div class="cx-lbl">Cache hit</div><div class="cx-tile-v">${a.hit == null ? "–" : `${Math.round(a.hit)} %`}</div><div class="cx-tile-k">prefix cache</div></div>
      </div>
      ${cxHistoryChart("prompt", { h: 70, area: false, label: "Prefill tokens per second" })}
    </div>
    <div class="cx-cellbox">
      <div class="cx-map-head">
        <div class="cx-lbl">Memory · ${esc(maskAddr(host?.name || "–"))}</div>
        <span class="mono cx-sub">${m ? `${(m.used_gb ?? 0).toFixed(1)} / ${m.total_gb} GB` : ""}</span>
      </div>
      ${multi ? `<div class="seg cx-hosts" role="group" aria-label="Host">${state.hosts.map((h) => `<button type="button" data-cx-host="${h.id}" class="${h.id === cx.host ? "active" : ""}" ${h.online ? "" : "disabled"}>${esc(maskAddr(h.name))}</button>`).join("")}</div>` : ""}
      ${cxMemoryMap(host)}
    </div>`;

  const rows = recent.map((r) => {
    const bad = r.status >= 400;
    return `<tr>
      <td class="mono muted">${esc(clockOf(r.ts))}</td>
      <td>${esc(r.client)}</td>
      <td class="mono cx-model" title="${esc(r.model || "")}">${esc(r.model || "–")}</td>
      <td class="mono num">${fmtCount(r.prompt_tokens)}</td>
      <td class="mono num">${r.output_tokens == null ? "–" : `${r.estimated ? "~" : ""}${fmtCount(r.output_tokens)}`}</td>
      <td class="mono num${bad ? " bad" : ""}">${bad ? `HTTP ${r.status}` : fmtMs(r.ttft_ms)}${r.waited_load ? ` <span class="cx-pill" title="Waited for the model to load">load</span>` : ""}</td>
      <td class="mono num">${bad ? "–" : reqTps(r)}</td>
    </tr>`;
  }).join("");
  const table = recent.length ? `<div class="table-wrap"><table class="cx-table">
      <thead><tr><th scope="col" style="width:12%">Time</th><th scope="col" style="width:18%">Client</th><th scope="col" style="width:22%">Model</th>
        <th scope="col" class="num" style="width:11%">In</th><th scope="col" class="num" style="width:11%">Out</th><th scope="col" class="num" style="width:14%">TTFT</th><th scope="col" class="num" style="width:12%">tok/s</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`
    : `<div class="cx-chart-empty">No requests through the gateway yet. Point an OpenAI-compatible app at <code>${esc(location.origin)}/v1</code>.</div>`;

  const bars = recent.slice().reverse();
  const bmax = niceMax(Math.max(1, ...bars.map((r) => Math.max(r.prompt_tokens || 0, r.output_tokens || 0))));
  const bw = 280, bh = 150, slot = bars.length ? bw / bars.length : bw;
  const barSvg = bars.length ? `<svg class="cx-bars" viewBox="0 0 ${bw} ${bh + 14}" role="img" aria-label="Prompt and generated tokens of the last ${bars.length} requests">
      <line class="cx-axis" x1="0" x2="${bw}" y1="${bh}" y2="${bh}"/>
      ${bars.map((r, i) => {
        const ph = Math.max(r.prompt_tokens ? 2 : 0, ((r.prompt_tokens || 0) / bmax) * (bh - 8));
        const oh = Math.max(r.output_tokens ? 2 : 0, ((r.output_tokens || 0) / bmax) * (bh - 8));
        const x0 = i * slot + slot * 0.12, bwid = Math.max(2, slot * 0.36);
        return `<g><title>${esc(clockOf(r.ts))} · ${esc(r.client)}\nprompt ${fmtCount(r.prompt_tokens)} · generated ${fmtCount(r.output_tokens)}</title>
          <rect class="cx-bar-p" x="${x0.toFixed(1)}" y="${(bh - ph).toFixed(1)}" width="${bwid.toFixed(1)}" height="${ph.toFixed(1)}" rx="2"/>
          <rect class="cx-bar-o" x="${(x0 + bwid + 1).toFixed(1)}" y="${(bh - oh).toFixed(1)}" width="${bwid.toFixed(1)}" height="${oh.toFixed(1)}" rx="2"/>
          <rect class="cx-hit" x="${(i * slot).toFixed(1)}" y="0" width="${slot.toFixed(1)}" height="${bh}"/></g>`;
      }).join("")}
      <text class="cx-tick" x="0" y="${bh + 12}">oldest</text><text class="cx-tick" x="${bw}" y="${bh + 12}" text-anchor="end">latest · max ${fmtCount(bmax)}</text>
    </svg>` : `<div class="cx-chart-empty">–</div>`;

  const t = live?.today;
  const totals = `
    <div class="cx-kv"><div class="cx-lbl">Today · gateway</div>
      <dl class="mono">
        <dt>Requests</dt><dd>${fmtCount(t?.requests)}${t?.errors ? ` <span class="bad">(${t.errors} failed)</span>` : ""}</dd>
        <dt>Prompt tokens</dt><dd>${fmtCount(t?.prompt_tokens)}</dd>
        <dt>Reused from cache</dt><dd>${fmtCount(t?.cached_tokens)}</dd>
        <dt>Generated</dt><dd>${fmtCount(t?.output_tokens)}</dd>
        <dt>Same on a paid API</dt><dd>${t?.prices_set ? `<span class="good">≈ ${fmtUsd(t.cost)}</span>` : `<button type="button" class="linkish" data-cx="prices">set prices</button>`}</dd>
      </dl></div>`;

  root.innerHTML = `
    <section class="cx-hero">${hero}</section>
    <section class="cx-body">
      <div class="cx-cellbox cx-wide"><div class="cx-lbl">Latest requests through /v1</div>${table}</div>
      <div class="cx-cellbox"><div class="cx-lbl">Tokens per request</div>
        <div class="cx-legend"><span><i class="bar-p"></i>Prompt read</span><span><i class="bar-o"></i>Generated</span></div>${barSvg}</div>
      <div class="cx-cellbox">${totals}</div>
    </section>`;
}

$("#console-root").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-cx], [data-cx-host]");
  if (!b) return;
  if (b.dataset.cxHost) { cx.host = Number(b.dataset.cxHost); renderConsole(); return; }
  if (b.dataset.cx === "recipes") $('.tab[data-tab="recipes"]').click();
  if (b.dataset.cx === "prices") { $('.tab[data-tab="usage"]').click(); togglePrices(true); }
});

/* ---------- Usage ---------- */

async function loadUsage() {
  const seq = ++cx.usageSeq;
  $$("#usage-range button").forEach((b) => b.classList.toggle("active", b.dataset.range === cx.range));
  try {
    const data = await api(`/api/usage?range=${encodeURIComponent(cx.range)}`);
    if (seq !== cx.usageSeq) return;
    cx.usage = data;
    renderUsage();
  } catch (e) {
    if (seq === cx.usageSeq) $("#usage-root").innerHTML = `<div class="empty">Could not load usage: ${esc(e.message)}</div>`;
  }
}

function deltaHtml(now, prev, { lowerIsBetter = false, unit = "%" } = {}) {
  if (now == null || prev == null || !prev) return `<span class="muted">no earlier data</span>`;
  const pct = ((now - prev) / prev) * 100;
  if (Math.abs(pct) < 0.5) return `<span class="muted">same as before</span>`;
  const better = lowerIsBetter ? pct < 0 : pct > 0;
  // Past +200 %, a factor reads better ("×181" rather than "18067 %").
  const amount = pct > 200 ? `×${now / prev < 10 ? +(now / prev).toFixed(1) : fmtCount(now / prev)}` : `${Math.abs(Math.round(pct))} ${unit}`;
  return `<span class="${better ? "good" : "warn"}">${pct > 0 ? "▲" : "▼"} ${amount}</span> <span class="muted">vs previous period</span>`;
}

function stackedChart(u) {
  const w = 700, h = 220, base = h - 2;
  const n = u.requests_series.length;
  if (!u.series.length) return `<div class="cx-chart-empty">No generated tokens in this period.</div>`;
  const totals = Array.from({ length: n }, (_, i) => u.series.reduce((a, s) => a + s.values[i], 0));
  const max = niceMax(Math.max(...totals, 1));
  const x = (i) => (n === 1 ? w / 2 : (i / (n - 1)) * w);
  const y = (v) => base - (v / max) * (base - 14);
  let lower = new Array(n).fill(0);
  const layers = u.series.map((s, k) => {
    const upper = lower.map((v, i) => v + s.values[i]);
    const top = upper.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(" ");
    const bottom = lower.map((v, i) => ({ i, v })).reverse().map(({ i, v }) => `L${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(" ");
    lower = upper;
    return `<path class="ux-layer" d="${top} ${bottom} Z" style="fill:${seriesColor(s.model, k)}"/>`;
  }).reverse().join("");
  const start = new Date(u.start);
  const stepMs = u.step === "hour" ? 3600e3 : 86400e3;
  const at = (i) => new Date(start.getTime() + (i + 0.5) * stepMs);
  const every = u.range === "24h" ? 6 : u.range === "7d" ? 24 : 5;
  const ticks = [];
  for (let i = 0; i < n; i += every) {
    const d = at(i);
    const label = u.range === "24h" ? fmtHub(d, { hour: "2-digit", minute: "2-digit" }) : u.range === "7d" ? fmtHub(d, { weekday: "short" }) : fmtHub(d, { month: "short", day: "numeric" });
    ticks.push(`<span style="left:${(x(i) / w * 100).toFixed(2)}%">${esc(label)}</span>`);
  }
  const slot = w / n;
  const hits = totals.map((tot, i) => {
    const when = fmtHub(at(i), u.step === "hour" ? { weekday: "short", hour: "2-digit", minute: "2-digit" } : { month: "short", day: "numeric" });
    const parts = u.series.map((s) => `${s.model} · ${fmtCount(s.values[i])}`).join("\n");
    return `<rect class="cx-hit" x="${(i * slot - (n > 1 ? slot / 2 : 0)).toFixed(1)}" y="0" width="${slot.toFixed(1)}" height="${base}"><title>${esc(when)}\n${esc(parts)}\n${u.requests_series[i]} requests</title></rect>`;
  }).join("");
  return `<div class="cx-plot"><span class="cx-tick-h" style="left:2px;top:${((y(max) - 16) / h * 100).toFixed(1)}%">${fmtCount(max)}/${u.step === "hour" ? "h" : "day"}</span><svg class="ux-stack" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Generated tokens per ${u.step}, stacked by model">
      <line class="cx-grid" x1="0" x2="${w}" y1="${y(max)}" y2="${y(max)}"/><line class="cx-grid" x1="0" x2="${w}" y1="${y(max / 2)}" y2="${y(max / 2)}"/>
      ${layers}
      <line class="cx-axis" x1="0" x2="${w}" y1="${base}" y2="${base}"/>
      ${hits}
    </svg><div class="cx-xaxis abs">${ticks.join("")}</div></div>`;
}

function heatmapHtml(u) {
  const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const max = Math.max(1, ...u.heat.flat());
  let busiest = null;
  u.heat.forEach((row, d) => row.forEach((v, hr) => { if (v && (!busiest || v > busiest.v)) busiest = { d, hr, v }; }));
  const cells = u.heat.map((row, d) => `<span class="ux-hday mono">${days[d]}</span>` + row.map((v, hr) => {
    const lvl = v ? Math.min(4, 1 + Math.floor((v / max) * 3.999)) : 0;
    return `<span class="ux-hcell" style="background:var(--heat-${lvl})" title="${days[d]} ${String(hr).padStart(2, "0")}:00 · ${v} request${v === 1 ? "" : "s"}"></span>`;
  }).join("")).join("");
  return `<div class="ux-big-line">${busiest ? `Busiest: ${days[busiest.d]} ${String(busiest.hr).padStart(2, "0")}:00` : "No requests yet"}</div>
    <div class="ux-heat" role="img" aria-label="Requests by weekday and hour">${cells}</div>
    <div class="ux-heat-axis mono"><span>00</span><span>06</span><span>12</span><span>18</span><span>23</span></div>
    <div class="cx-legend mono">fewer <span class="ux-ramp">${[0, 1, 2, 3, 4].map((l) => `<i style="background:var(--heat-${l})"></i>`).join("")}</span> more requests</div>`;
}

function histHtml(u) {
  const { edges_ms: edges, counts } = u.ttft_hist;
  const total = counts.reduce((a, b) => a + b, 0);
  if (!total) return `<div class="cx-chart-empty">No answered requests yet.</div>`;
  const w = 320, h = 130, base = h - 16, max = Math.max(...counts);
  const bw = w / counts.length;
  const p90 = u.kpis.ttft_p90;
  const p90i = p90 == null ? null : Math.min(counts.length - 1, Math.floor(p90 / 100));
  const bars = counts.map((c, i) => {
    const bh = c ? Math.max(2, (c / max) * (base - 14)) : 0;
    const label = i < edges.length ? `${i ? edges[i - 1] : 0}–${edges[i]} ms` : `over ${edges[edges.length - 1] / 1000} s`;
    return `<rect class="${p90i != null && i <= p90i ? "ux-hbar-in" : "ux-hbar-out"}" x="${(i * bw + 1).toFixed(1)}" y="${(base - bh).toFixed(1)}" width="${(bw - 2).toFixed(1)}" height="${bh.toFixed(1)}" rx="2"><title>${label}: ${c} request${c === 1 ? "" : "s"}</title></rect>`;
  }).join("");
  const px = p90 == null ? null : Math.min(w, (p90 / (edges[edges.length - 1] + 100)) * w);
  return `<div class="ux-big-line">${p90 == null ? "" : `90 % answered within ${fmtMs(p90)}`}</div>
    <svg class="ux-hist" viewBox="0 0 ${w} ${h}" role="img" aria-label="Time to first token, histogram">
      ${bars}<line class="cx-axis" x1="0" x2="${w}" y1="${base}" y2="${base}"/>
      ${px == null ? "" : `<line class="ux-p90" x1="${px}" x2="${px}" y1="6" y2="${base}"/><text class="cx-tick" x="${px + 4}" y="14">p90</text>`}
      <text class="cx-tick" x="0" y="${h - 2}">0</text><text class="cx-tick" x="${w / 2}" y="${h - 2}" text-anchor="middle">1 s</text><text class="cx-tick" x="${w}" y="${h - 2}" text-anchor="end">2 s+</text>
    </svg>`;
}

function renderUsage() {
  const u = cx.usage;
  const root = $("#usage-root");
  if (!u || !root) return;
  const k = u.kpis, prev = u.previous;
  if (!k.requests) {
    root.innerHTML = `<div class="empty">No requests through the gateway in this period. Point an OpenAI-compatible app at
      <code>${esc(location.origin)}/v1</code> and they show up here. Tip: send an <code>X-Client: my-app</code> header so each app gets its own row.</div>`;
    return;
  }
  const tile = (label, value, unit, delta) => `<div class="ux-kpi"><div class="cx-lbl">${label}</div>
    <div class="cx-big-row"><span class="ux-kpi-v">${value}</span>${unit ? `<span class="cx-unit">${unit}</span>` : ""}</div><div class="ux-delta mono">${delta}</div></div>`;
  const legend = u.series.map((s, i) => `<span><i style="background:${seriesColor(s.model, i)}"></i>${esc(s.model)}</span>`).join("");
  const clientRows = u.clients.map((c) => `<tr>
      <th scope="row"><div class="ux-client">${esc(c.client)}</div><div class="mono muted ux-client-sub">${esc(c.top_model || "–")} · last ${esc(fmtTime(c.last))}</div></th>
      <td class="mono num">${fmtCount(c.requests)}</td>
      <td><div class="ux-share"><span class="ux-share-bar"><i style="width:${Math.min(100, c.share)}%"></i></span><span class="mono">${Math.round(c.share)} %</span></div></td>
      <td class="mono num">${fmtMs(c.ttft_p50)}</td>
      <td class="mono num">${fmtMs(c.total_p95)}</td>
      <td class="mono num${c.error_rate >= 2 ? " warn" : ""}">${c.error_rate >= 2 ? "▲ " : ""}${c.error_rate} %</td>
      <td class="mono num">${u.prices_set ? fmtUsd(c.cost) : "–"}</td>
    </tr>`).join("");
  root.innerHTML = `
    <div class="ux-kpis">
      ${tile("Requests", fmtCount(k.requests), "", deltaHtml(k.requests, prev?.requests))}
      ${tile("Tokens out", fmtCount(k.output_tokens), "", deltaHtml(k.output_tokens, prev?.output_tokens))}
      ${tile("TTFT p50", k.ttft_p50 == null ? "–" : fmtMs(k.ttft_p50), "", deltaHtml(k.ttft_p50, prev?.ttft_p50, { lowerIsBetter: true }))}
      ${tile("Success", k.success == null ? "–" : k.success, "%", k.errors ? `<span class="warn">${k.errors} failed</span>` : `<span class="good">no failures</span>`)}
      ${tile("Same on a paid API", u.prices_set ? fmtUsd(k.cost) : "–", "", u.prices_set ? `<span class="muted">at the prices you set</span>` : `<button type="button" class="linkish" data-ux="prices">set prices</button>`)}
    </div>
    <div class="ux-row">
      <div class="cx-cellbox ux-card ux-grow">
        <div class="ux-card-head"><div><div class="cx-lbl">Generated tokens per ${u.step}, by model</div>
          <div class="ux-big-line">${fmtCount(k.output_tokens)} tokens ${u.range === "24h" ? "in 24 hours" : u.range === "7d" ? "this week" : "in 30 days"}</div></div>
          <div class="cx-legend">${legend}</div></div>
        ${stackedChart(u)}
        ${k.estimated ? `<div class="cx-note mono">~ ${k.estimated} streamed answers had no usage report: their output is counted from the stream (≈ 1 token per event).</div>` : ""}
      </div>
      <div class="cx-cellbox ux-card ux-side"><div class="cx-lbl">When people use it</div>${heatmapHtml(u)}</div>
    </div>
    <div class="ux-row">
      <div class="cx-cellbox ux-card ux-grow"><div class="cx-lbl">Clients</div>
        <div class="table-wrap"><table class="cx-table ux-clients">
          <thead><tr><th scope="col" style="width:24%">Client</th><th scope="col" class="num" style="width:11%">Requests</th><th scope="col" style="width:21%">Share of tokens</th>
            <th scope="col" class="num" style="width:11%">TTFT p50</th><th scope="col" class="num" style="width:11%">p95 total</th><th scope="col" class="num" style="width:10%">Errors</th><th scope="col" class="num" style="width:12%">≈ API cost</th></tr></thead>
          <tbody>${clientRows}</tbody></table></div>
        <div class="cx-note">A client is named by an <code>X-Client</code> header, else the request's <code>user</code> field, else the app's User-Agent.</div>
      </div>
      <div class="cx-cellbox ux-card ux-side"><div class="cx-lbl">Time to first token</div>${histHtml(u)}
        <dl class="mono ux-facts">
          <dt>Waited for a model to load</dt><dd>${k.waited_load}</dd>
          <dt>p95 total time</dt><dd>${fmtMs(k.total_p95)}</dd>
          <dt>Failed requests</dt><dd class="${k.errors ? "warn" : ""}">${k.errors}</dd>
        </dl>
      </div>
    </div>`;
}

$("#usage-range").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-range]");
  if (!b) return;
  cx.range = b.dataset.range;
  try { localStorage.setItem("llm.usageRange", cx.range); } catch { /* ignore */ }
  loadUsage();
});

async function togglePrices(open) {
  const form = $("#usage-prices");
  const show = open ?? form.classList.contains("hidden");
  form.classList.toggle("hidden", !show);
  $("#btn-usage-prices").setAttribute("aria-expanded", String(show));
  if (show) {
    try {
      const p = await api("/api/usage/prices");
      for (const key of ["price_in", "price_cached", "price_out"]) form.elements[key].value = p[key] || "";
    } catch { /* leave the fields as they are */ }
  }
}
$("#btn-usage-prices").addEventListener("click", () => togglePrices());
$("#usage-root").addEventListener("click", (ev) => { if (ev.target.closest("[data-ux=prices]")) togglePrices(true); });
oneSubmit($("#usage-prices"), async () => {
  const f = $("#usage-prices").elements;
  const body = Object.fromEntries(["price_in", "price_cached", "price_out"].map((k) => [k, Number(f[k].value) || 0]));
  try {
    await api("/api/usage/prices", { method: "PUT", body });
    toast("Prices saved", "ok");
    togglePrices(false);
    loadUsage();
  } catch (e) { toast(e.message, "bad"); }
});

setInterval(() => { if (!document.hidden && state.tab === "usage") loadUsage(); }, 30000);
