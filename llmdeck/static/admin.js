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

/* Age of a Docker image, for the weights tab's image check. */
function imageAge(iso, short = false) {
  const d = new Date(iso);
  if (isNaN(d)) return short ? "?" : "age unknown";
  const days = Math.floor((Date.now() - d) / 86400e3);
  if (short) return days < 1 ? "today" : `${days}d`;
  return days < 1 ? "built today" : days === 1 ? "1 day old" : `${days} days old`;
}

/* ---------------- keyboard shortcuts ---------------- */

const TAB_KEYS = { "1": "console", "2": "recipes", "3": "usage", "4": "live", "5": "schedules", "6": "activity", "7": "hosts", "8": "models", "9": "users" };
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
  if (k === "?") { toast("Shortcuts: 1–9 tabs · / search · i add a recipe · arrows move between cards · Enter details · s start, x stop, r restart, l logs, e edit on the focused card · t theme · b blur"); return; }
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
  $("#user-pw-hint").textContent = user ? "At least 3 characters. A new password logs this user out everywhere; they choose their own at the next login."
                                        : "At least 3 characters. Give it to the user: it works for the first login only, then they choose their own.";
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
  loadCatalog();
  loadWeightStates();
  // A fresh install has nothing to show on the Console yet: start where the first recipe is added.
  if (!state.recipes.length && state.tab === "console") $('.tab[data-tab="recipes"]').click();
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
