# Security, users and monitoring

## Security

Anyone who can log in to the dashboard, or who knows an agent's token, can run any container or command
on those machines - effectively root. So: always set `DGXM_PASSWORD`, use a long random agent token, and
keep everything on a trusted network or VPN (or behind an HTTPS reverse proxy). Report vulnerabilities
as described in [SECURITY.md](https://github.com/einfachllm/local-llm-manager/blob/main/SECURITY.md).

Built-in protections: the installers generate a random password; the hub refuses to start with a password
under 12 characters or a well-known one (`change-me`, `admin`, …), an agent with a token under 32 characters;
after 10 wrong logins within 10 minutes an address is locked out for the rest of that window (logged);
the database (it stores agent tokens) is readable by its owner only; requests that change
something are only accepted from the dashboard itself (other websites cannot use your browser's saved
login), and the dashboard cannot be embedded in other sites. Without any users it only answers when
opened by IP address, `localhost` or a local/Tailscale name. Behind a reverse proxy, pass the original host (`X-Forwarded-Host`).

## Users and roles

Then open `http://<machine>:8090` and log in as `admin` with that password on the login page. That password
works once: right after logging in you choose your own, and from then on only yours works (the database keeps
just its hash, never the password). The same goes for passwords an admin sets for others. Add more people
under **Users**: **admins** can do everything, **members** see everything and start, stop, restart and switch
models, but cannot edit recipes, hosts, weights, images, schedules or users. Everyone changes their own
password under 👤 in the sidebar. Forgot the admin password? Put a new `DGXM_PASSWORD` in the env file and
restart: a changed `DGXM_PASSWORD` resets that user's password (an unchanged one leaves the users alone).
Scripts can keep using HTTP Basic auth (`curl -u name:password`) with any user; they get that user's role.

## Monitoring

`GET /healthz` answers `ok` while the manager process is up and its database is reachable (503 otherwise).
It needs no login on hub and agent, so an external monitor (e.g. Uptime Kuma, `curl` from a watchdog)
notices a dead machine. The Docker image's own health check (`python -m local_llm_manager.healthcheck`)
asks it where the manager listens - `DGXM_PORT`, and `DGXM_HOST` when that is one address such as
`tailscale`. With `DGXM_METRICS=1` in `.env`, `GET /metrics` additionally serves the
manager's own metrics in Prometheus format (uptime, request and action counts, stored recipes/hosts) -
again without login, and again without any recipe or host data.
