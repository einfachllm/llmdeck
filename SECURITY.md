# Security Policy

## Supported versions

Security fixes are made on `main` and shipped in the next release. Only the latest release is supported.

## Reporting a vulnerability

**Please do not report security vulnerabilities in public issues, discussions or pull requests.**

Report them privately through GitHub's
[private vulnerability reporting](https://github.com/einfachllm/llmdeck/security/advisories/new)
(*Security → Report a vulnerability*). Please include:

- a description of the issue and its impact,
- steps to reproduce or a proof of concept,
- the affected version / commit and how the manager is deployed (hub, agent, Docker, systemd, launchd).

We aim to acknowledge reports within 7 days and to agree on a disclosure timeline with you. We are happy
to credit you in the advisory unless you prefer to stay anonymous.

## Threat model - please read before deploying

LLMDeck is built to **run arbitrary containers and processes** on the machines it manages:

- Anyone who can log in to the dashboard can start any Docker container on the hub and its agents,
  which is effectively **root** on those machines.
- The Docker Compose deployment runs the manager itself as **root inside the container** and mounts the
  host's Docker socket — root in the container plus the socket is root on the host. This is inherent to
  managing Docker; run it only on machines you trust, on a private network (see below).
- The agent token grants the same level of control over an agent machine.
- Hub ↔ agent traffic is plain HTTP (run it over Tailscale/WireGuard, which encrypts it). The Hosts tab
  marks each host 🔒 Tailscale / 🔒 HTTPS or ⚠ plain HTTP.
- **Machines asking to be added** (`DGXM_HUB_URL` on an agent): `POST /api/join` needs no login. A request
  only lands in the list under Hosts (at most 20 open, expired after an hour); nothing is reachable for it
  until someone approves it. Approve only when the machine shows the same join code - the code is derived
  from the agent's token, so a different machine announcing the same name shows a different one. An
  approved agent may update its own address (it proves itself with its token); rejected ones are blocked
  for a week.
- **Copying weights between machines:** the hub asks the source machine (with its agent token) for a
  read-only *share* of one registered weights path. It is valid for 6 hours and readable only with its
  random ticket, which the hub hands to the copying machine; that machine never gets the source's agent
  token. Share URLs (`GET /agent/v1/shares/...`) need no dashboard login or agent token, only the ticket.
  Symlinks leaving the shared folder are not followed (except, in a Hugging Face cache, to the same
  model's blobs). Every file is checked against the source's SHA-256 on arrival, so damaged or swapped
  files are rejected - but over plain HTTP the weights themselves travel unencrypted.
- *Import script* runs user-supplied shell scripts in a restricted, but **not sandboxed**, environment:
  bash with a `PATH` of a few read-only text tools, where every other command found by `PATH` is only
  recorded. That restriction cannot stop a program run by path (also quoted, or named by a variable or
  `$(...)`), a nested `bash`, writes outside the import folder, `eval`, `source` or awk/sed side
  effects, and there is no check or confirmation before the script runs: treat a script from an
  untrusted source as code you are about to run. A single plain command (one `docker run …` or one
  server started by its path) is only split into fields, never run. To take over a recipe without running
  anything, paste it as a **JSON/YAML recipe file**: those are parsed (`yaml.safe_load`), never executed.
- **Coding agents (Compare page)** run commands a model came up with, and members may start them. Each run is a
  container with `--network none`, no mounts, no environment of the hub, a read-only image, an unprivileged
  user, `--cap-drop ALL`, `no-new-privileges` and limits on memory, CPUs, processes and time. Its only channel
  is stdin/stdout, on which the hub accepts requests for the chosen recipe's chat completions (fields are
  allow-listed, images only embedded and never by address) and the finished page, which the browser shows in a
  sandboxed frame. The image is built from npm packages when an admin asks for it. Ways out of this sandbox
  **are** vulnerabilities; it is still a container, so it relies on the host's kernel.
- Agents are trusted by the hub: a compromised agent can send misleading status data to the dashboard.

What the hub does to protect the dashboard:

- **Users and roles:** a login page with a session cookie (`HttpOnly`, `SameSite=Lax`, `Secure` over
  HTTPS; only a SHA-256 of the token is stored, 30 days, removed on logout, password change or user
  deletion). Passwords are stored as salted scrypt hashes. HTTP Basic auth still works for scripts. Members
  may only read and operate models (start, stop, restart, switch, stop all, free memory); every other
  change, and the user list, is admin-only and checked by the hub on each request. The last admin cannot
  be deleted or demoted.
- **Initial passwords work once:** the first admin's `DGXM_PASSWORD`, and any password an admin sets for
  someone else, only allows choosing one's own password right after the login; every other request is
  refused (`403`) until then, for Basic auth too. Afterwards the `.env` value no longer logs anyone in.
- The installers generate a random password for the first admin (`DGXM_USER` / `DGXM_PASSWORD`); the hub
  refuses to start with a password under 12 characters, with fewer than 4 different characters or a
  well-known one (`change-me`, `admin`, `password`, …), and an agent refuses a token under 32 characters.
- **Brute force:** after 10 wrong logins from one address within 10 minutes, that address gets
  `429 Too Many Requests` for the rest of the window; failed logins are logged. (Behind a reverse proxy
  all clients share the proxy's address, so a lockout affects everyone using it.)
- **Files:** the database (which stores the agent tokens) and the env files are readable by their owner
  only; the manager runs with umask `077`.
- **Cross-site requests:** requests that change something (`POST`/`PUT`/`DELETE`) are rejected when the
  browser's `Origin` (or `Sec-Fetch-Site`) shows they come from another site, so a malicious web page
  cannot use your browser's saved login to start or stop models. API clients without `Origin` (curl,
  scripts) are unaffected.
- **DNS rebinding:** without any users, only requests addressed to an IP address, `localhost` or a
  local name (single-label MagicDNS name, `*.local`, `*.ts.net`) are answered.
- **Network exposure:** `DGXM_HOST=tailscale` and `DGXM_PUBLISH_IP=tailscale` limit the manager and the
  model ports to the machine's Tailscale address (see the README).
- **Framing:** `X-Frame-Options: DENY` and `frame-ancestors 'none'` against clickjacking, plus
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin`.
- Host names, URLs and agent error messages are HTML-escaped in the UI.

Therefore: always set `DGXM_PASSWORD`, use a long random `DGXM_AGENT_TOKEN`, and only expose the
dashboard and agents on a trusted network, a VPN (e.g. Tailscale/WireGuard) or behind an HTTPS reverse
proxy. Reports about these documented properties are not vulnerabilities, but ways to bypass
authentication, the agent token check, or the script-import restrictions **are** - please report them.
