"use strict";

// Login page. Step 1: name and password; the hub answers with a session cookie. Step 2, only when the
// password was set by someone else (DGXM_PASSWORD for the first admin, or an admin for another user):
// choose your own before the dashboard opens.
const form = document.getElementById("form-login");
const change = document.getElementById("form-change");
const error = document.getElementById("login-error");
const changeError = document.getElementById("change-error");

async function detail(res) {
  const text = await res.text().catch(() => "");
  try { return JSON.parse(text).detail || res.statusText; } catch { return text || res.statusText; }
}

// knownPassword: the one just typed in step 1, so it is not asked twice. Without it (back on this page
// later with a session that still has to change it) the current password field is shown.
function showChange(username, knownPassword) {
  form.classList.add("hidden");
  change.classList.remove("hidden");
  document.getElementById("change-user").textContent = username;
  const current = change.elements.current_password;
  current.value = knownPassword || "";
  current.required = !knownPassword;
  document.getElementById("change-current").classList.toggle("hidden", !!knownPassword);
  (knownPassword ? change.elements.new_password : current).focus();
}

form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = form.querySelector('[type="submit"]');
  btn.disabled = true;
  error.textContent = "";
  const password = form.elements.password.value;
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: form.elements.username.value, password,
                             remember: form.elements.remember.checked }),
    });
    if (res.status === 409) { location.replace("/"); return; }  // no users (any more): the dashboard is open
    if (!res.ok) {
      error.textContent = await detail(res);
      form.elements.password.select();
      return;
    }
    const me = await res.json();
    if (me.must_change_password) showChange(me.username, password);
    else location.replace("/");
  } catch {
    error.textContent = "The manager does not answer. Is it running?";
  } finally {
    btn.disabled = false;
  }
});

change.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  changeError.textContent = "";
  const f = change.elements;
  if (f.new_password.value !== f.repeat.value) { changeError.textContent = "The new passwords differ"; return; }
  const btn = change.querySelector('[type="submit"]');
  btn.disabled = true;
  try {
    const res = await fetch("/api/auth/password", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_password: f.current_password.value, new_password: f.new_password.value }),
    });
    if (res.ok) { location.replace("/"); return; }
    changeError.textContent = await detail(res);
  } catch {
    changeError.textContent = "The manager does not answer. Is it running?";
  } finally {
    btn.disabled = false;
  }
});

document.getElementById("btn-change-logout").addEventListener("click", async (ev) => {
  const btn = ev.currentTarget;
  btn.disabled = true;
  changeError.textContent = "";
  try {
    const res = await fetch("/api/auth/logout", { method: "POST" });
    if (res.ok || res.status === 401) { location.replace("/login"); return; }
    changeError.textContent = `Not logged out: ${await detail(res)}. Try again.`;
  } catch {
    changeError.textContent = "Not logged out: the manager does not answer. Try again.";
  } finally {
    btn.disabled = false;
  }
});

// Opened with a session that still has to choose its own password: go straight to step 2.
fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)).then((me) => {
  if (me?.must_change_password) showChange(me.username, "");
}).catch(() => { /* not logged in: step 1 */ });
