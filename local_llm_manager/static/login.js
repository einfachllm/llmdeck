"use strict";

// Login page: POST the name and password, the hub answers with a session cookie.
const form = document.getElementById("form-login");
const error = document.getElementById("login-error");

form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = form.querySelector('[type="submit"]');
  btn.disabled = true;
  error.textContent = "";
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: form.elements.username.value, password: form.elements.password.value,
                             remember: form.elements.remember.checked }),
    });
    if (res.ok || res.status === 409) {  // 409: no users (any more) - the dashboard is open
      location.replace("/");
      return;
    }
    let msg = res.statusText;
    try { msg = (await res.json()).detail || msg; } catch { msg = (await res.text().catch(() => "")) || msg; }
    error.textContent = msg;
    form.elements.password.select();
  } catch {
    error.textContent = "The manager does not answer. Is it running?";
  } finally {
    btn.disabled = false;
  }
});
