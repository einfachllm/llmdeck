"use strict";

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
