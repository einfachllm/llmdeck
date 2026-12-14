"""FastAPI application: middleware, lifecycle, UI static routes, and router wiring."""

import ipaddress
import logging
import os
import re
import secrets
import sqlite3
import sys
import time
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import NoReturn, Optional
from urllib.parse import urlsplit

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles

from . import __version__, auth, config
from .agent import create_agent_app
from .db import Database
from .docker import Docker
from .gateway import MAX_BODY_BYTES, Gateway, error as gateway_error
from .health import HealthMonitor
from .manager import ActionError, Manager
from .playground import run as run_playground
from .processes import ProcessRunner
from .recipefile import RecipeFileError, parse_recipe_file, recipe_from_file
from .routes import auth as auth_routes
from .routes import benchmarks as benchmark_routes
from .routes import hosts as host_routes
from .routes import recipes as recipe_routes
from .routes import schedules as schedule_routes
from .routes import system as system_routes
from .routes import usage as usage_routes
from .routes import weights as weight_routes
from .routes.deps import AppContext
from .scheduler import Scheduler
from .schemas import (  # noqa: F401 - re-exported for callers/tests
    NAME_RE,
    AdoptIn,
    BenchmarkIn,
    CopyIn,
    CopyJobIn,
    DownloadJobIn,
    HealthMuteIn,
    HostIn,
    ImportIn,
    JoinApproveIn,
    JoinIn,
    LoginIn,
    NoteIn,
    PasswordChangeIn,
    PullJobIn,
    QuickIn,
    RecipeIn,
    RestartJobIn,
    ScheduleIn,
    SettingsIn,
    UserIn,
    UserUpdateIn,
    WeightIn,
    WeightPathIn,
)
from .selfmetrics import Sink
from .shares import add_share_routes

STATIC_DIR = Path(__file__).parent / "static"
# The UI's files are loaded by fixed names (/static/app.js, ...). Without this header a browser may keep an
# old script after an update and run it against the new index.html: the page then stops at start-up and
# shows empty tabs. "no-cache" still lets it keep the file, but it asks first (a cheap 304 when unchanged).
NO_CACHE = {"Cache-Control": "no-cache"}


class UIStaticFiles(StaticFiles):
    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers.update(NO_CACHE)
        return response

SEED_EXAMPLE = Path(__file__).resolve().parent.parent / "examples/recipes/qwen38-mtp.yaml"
# A pip install ships no examples/ folder: the same file travels inside the package (package-data in
# pyproject.toml). tests/test_packaging.py keeps the two copies byte-identical.
SEED_FALLBACK = Path(__file__).resolve().parent / "seed" / "qwen38-mtp.yaml"


def seed_examples(db: Database) -> None:
    """On a fresh database, add the qwen3.8-mtp example recipe: from examples/recipes in a checkout,
    from the packaged copy in llmdeck/seed in a pip install."""
    if db.list_recipes():
        return
    try:
        text = SEED_EXAMPLE.read_text()
    except OSError:
        try:
            text = SEED_FALLBACK.read_text()
        except OSError:
            return
    try:
        data = parse_recipe_file(text)
    except RecipeFileError:
        return
    if data is None:
        return
    raw = data.get("weights")
    # `weights:` may name one entry or a list (model + drafter); register each, never str(list).
    names = [str(n).strip() for n in (raw if isinstance(raw, (list, tuple)) else [raw]) if str(n or "").strip()]
    existing = {str(w["name"]).lower() for w in db.list_weights()}
    for name in names:
        if name.lower() not in existing:
            db.create_weight(name, "", {})
            existing.add(name.lower())
    recipe, _ = recipe_from_file(data, db.list_weights())
    recipe["host_id"] = db.local_host_id()
    db.create_recipe(recipe)


def _served_name(recipe: dict) -> str:
    """The name clients send as "model" (vLLM/SGLang --served-model-name, llama.cpp --alias, TensorFold --name)."""
    args = recipe.get("args") or ""
    m = re.search(r"(?:^|\s)(?:--served-model-name|--alias)(?:=|\s+)(\S+)", args)
    if not m and "tensorfold" in (recipe.get("framework") or ""):
        m = re.search(r"(?:^|\s)--name(?:=|\s+)(\S+)", args)
    return m.group(1).strip("'\"") if m else ""


def _model_endpoint(recipe: dict, host_url: str = "") -> str:
    """The OpenAI-compatible base URL of a model recipe on its host."""
    if host_url:
        try:
            u = urlsplit(host_url)
            return f"{u.scheme}://{u.hostname}:{recipe['host_port']}/v1"
        except ValueError:
            pass
    return f"http://{config.HEALTH_HOST if config.HEALTH_HOST != '127.0.0.1' else 'localhost'}:{recipe['host_port']}/v1"


def sse_text(line: str) -> str:
    """One log line as the payload of a single SSE `data:` field."""
    parts = [p for p in line.replace("\n", "\r").split("\r") if p]
    return parts[-1] if parts else ""


def hub_timezone() -> str:
    """Zone the scheduler uses, e.g. "CET (UTC+01:00)". In Docker this is UTC unless the host's is mounted."""
    now = datetime.now().astimezone()
    offset = now.strftime("%z")
    return f"{now.tzname()} (UTC{offset[:3]}:{offset[3:]})"


SECURITY_HEADERS = {
    # The dashboard must not be framed by other sites (clickjacking with the browser's saved login).
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
}
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}


def secured(response: Response) -> Response:
    """The response with SECURITY_HEADERS - also the early 401/403/429 answers of the auth middleware."""
    response.headers.update(SECURITY_HEADERS)
    return response


MIN_PASSWORD_LENGTH = 3
MIN_AGENT_TOKEN_LENGTH = 32
# Brute-force protection: after this many wrong logins from one address within the window, it gets 429.
LOGIN_MAX_FAILURES = 10
LOGIN_WINDOW_SECONDS = 600


def password_problem(password: str, user: str = "") -> Optional[str]:
    """Why a dashboard password is not accepted, or None. Only a minimum length: the initial admin/admin
    works for the first login, then everyone chooses their own."""
    if len(password) < MIN_PASSWORD_LENGTH:
        return f"is shorter than {MIN_PASSWORD_LENGTH} characters"
    return None


class LoginThrottle:
    """Counts failed logins per client address in a sliding window (in memory, per process)."""

    def __init__(self, max_failures: int = LOGIN_MAX_FAILURES, window: float = LOGIN_WINDOW_SECONDS):
        self.max_failures, self.window = max_failures, window
        self._failures: dict[str, list[float]] = {}

    def _recent(self, key: str, now: float) -> list[float]:
        recent = [t for t in self._failures.get(key, []) if now - t < self.window]
        if recent:
            self._failures[key] = recent
        else:
            self._failures.pop(key, None)
        return recent

    def retry_after(self, key: str) -> int:
        """Seconds until this address may try again (0 = not locked)."""
        now = time.monotonic()
        recent = self._recent(key, now)
        return int(self.window - (now - recent[0])) + 1 if len(recent) >= self.max_failures else 0

    def failed(self, key: str) -> None:
        now = time.monotonic()
        self._failures[key] = [*self._recent(key, now), now]
        if len(self._failures) > 10_000:  # bound memory under a flood of distinct addresses
            self._failures.pop(next(iter(self._failures)))

    def succeeded(self, key: str) -> None:
        self._failures.pop(key, None)


def _hostname(netloc: str) -> str:
    """Host part of a Host header / URL netloc, without port or IPv6 brackets."""
    netloc = netloc.strip().lower()
    if netloc.startswith("["):
        return netloc[1:netloc.find("]")] if "]" in netloc else netloc
    return netloc.rsplit(":", 1)[0] if netloc.count(":") == 1 else netloc


def _is_private_name(host: str) -> bool:
    """IP addresses, localhost, and names that only resolve inside your own network."""
    if host in ("localhost",) or host.endswith((".localhost", ".local", ".ts.net")) or "." not in host:
        return bool(host)
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def request_guard(request: Request, login_required: bool) -> Optional[Response]:
    """Reject cross-site state-changing requests (CSRF) and DNS rebinding when no login is configured."""
    host = request.headers.get("host", "")
    if not login_required and host and not _is_private_name(_hostname(host)):
        return PlainTextResponse("Open the dashboard by IP address or local/Tailscale name, or add a user "
                                 "(or set DGXM_PASSWORD) to use other host names.", status_code=403)
    if request.method not in SAFE_METHODS:
        origin = request.headers.get("origin")
        if origin is not None:
            parsed = urlsplit(origin)
            forwarded = request.headers.get("x-forwarded-host", "").split(",")
            allowed = {h.strip().lower() for h in (host, *forwarded)} - {""}
            if parsed.netloc.lower() not in allowed:
                return PlainTextResponse("Cross-site request blocked", status_code=403)
        elif request.headers.get("sec-fetch-site") in ("cross-site", "same-site"):
            return PlainTextResponse("Cross-site request blocked", status_code=403)
    return None


def create_app(db: Optional[Database] = None, docker: Optional[Docker] = None,
               run_scheduler: bool = True, procs: Optional[ProcessRunner] = None,
               remote_transport: Optional[httpx.AsyncBaseTransport] = None) -> FastAPI:
    db = db or Database(config.DB_PATH)
    if os.environ.get("DGXM_SEED", "1") != "0":
        seed_examples(db)
    manager = Manager(db, docker, procs, remote_transport)
    scheduler = Scheduler(db, manager)
    health = HealthMonitor(db, manager)
    if config.API_KEY and len(config.API_KEY) < 16:
        config_error("DGXM_API_KEY must be at least 16 characters (openssl rand -hex 24)")
    gateway = Gateway(db, manager, _served_name, _model_endpoint, config.GATEWAY_AUTOLOAD,
                      config.GATEWAY_LOAD_TIMEOUT, remote_transport, config.GATEWAY_IDLE_TIMEOUT)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if run_scheduler:
            scheduler.start()
            health.start()
            manager.resume_jobs()  # unfinished jobs from before the restart: follow them again
        yield
        await health.stop()
        await scheduler.stop()
        await gateway.close()

    auth.bootstrap(db, config.AUTH_USER, config.AUTH_PASSWORD)

    async def authorize(request: Request) -> None:
        """Role check for every API route (after routing, so the route's path pattern is known)."""
        role = getattr(request.state, "role", None)
        route = request.scope.get("route")
        if role and route is not None and not auth.allowed(role, request.method, route.path):
            raise HTTPException(403, "Only admins can do this")

    app = FastAPI(title="LLMDeck", version=__version__, lifespan=lifespan,
                  dependencies=[Depends(authorize)], telemetry=config.NO_TELEMETRY)
    app.state.db, app.state.manager, app.state.scheduler = db, manager, scheduler
    app.state.health = health
    app.state.gateway = gateway
    app.state.metrics = Sink()

    throttle = LoginThrottle()
    app.state.login_throttle = throttle
    basic_cache = auth.BasicAuthCache()

    def client_ip(request: Request) -> str:
        return request.client.host if request.client else "unknown"

    def too_many(client: str) -> Optional[Response]:
        if wait := throttle.retry_after(client):
            return secured(PlainTextResponse(f"Too many failed logins - try again in {wait} s", status_code=429,
                                             headers={"Retry-After": str(wait)}))
        return None

    @app.middleware("http")
    async def authenticate(request: Request, call_next):
        path = request.url.path
        request.state.user, request.state.role = None, None
        if path in ("/healthz", "/metrics") or (
                path.startswith("/agent/v1/shares/") and request.method in ("GET", "HEAD")) or (
                path == "/api/join" and request.method == "POST"):
            return await call_next(request)
        login_required = db.has_users()
        is_gateway = path.startswith("/v1/")
        auth_required = login_required or (is_gateway and bool(config.API_KEY))
        if blocked := request_guard(request, auth_required):
            return secured(blocked)
        if not auth_required:
            request.state.role = "admin"  # no users (and no gateway key on /v1): open dashboard
        else:
            user = auth.session_user(db, request.cookies.get(auth.SESSION_COOKIE, "")) if login_required else None
            attempted = False
            if not user and login_required and request.headers.get("authorization"):
                client = client_ip(request)
                if locked := too_many(client):
                    return locked
                user, attempted = auth.basic_user(db, request.headers["authorization"], basic_cache)
                if attempted:
                    if user:
                        throttle.succeeded(client)
                    else:
                        throttle.failed(client)
                        logging.warning("Failed dashboard login (Basic auth) from %s", client)
            if not user and is_gateway and config.API_KEY and secrets.compare_digest(
                    request.headers.get("authorization", "").encode(), f"Bearer {config.API_KEY}".encode()):
                # The gateway's API key: a member, and only for /v1/... (every other path still needs a login).
                user = {"id": 0, "username": "api-key", "role": "member", "must_change_password": False}
            if user:
                request.state.user, request.state.role = user, user["role"]
                if user["must_change_password"] and not (
                        path in auth.PASSWORD_CHANGE_PATHS or path.startswith("/static/")):
                    if path == "/" and request.method == "GET":
                        return secured(RedirectResponse("/login", status_code=303))
                    return secured(JSONResponse(
                        {"detail": "Choose your own password first: log in on the dashboard's login page"},
                        status_code=403))
            elif not (path in ("/login", "/api/auth/me") or path.startswith("/static/")
                      or (path == "/api/auth/login" and request.method == "POST")):
                if path == "/" and request.method == "GET":
                    return secured(RedirectResponse("/login", status_code=303))
                headers = ({"WWW-Authenticate": 'Basic realm="LLMDeck"'}
                           if attempted and "sec-fetch-mode" not in request.headers else None)
                if is_gateway:
                    return secured(gateway_error(401, "Missing or wrong API key (Authorization: Bearer <DGXM_API_KEY>)",
                                                 kind="authentication_error", code="invalid_api_key",
                                                 headers=headers))
                return secured(JSONResponse({"detail": "Login required"}, status_code=401, headers=headers))
        response = secured(await call_next(request))
        route = request.scope.get("route")
        if route is not None and getattr(route, "path", None):
            app.state.metrics.add("dgxm_api_requests_total", "API requests, by method, route and status.",
                                  method=request.method, path=route.path, status=str(response.status_code))
        return response

    @app.exception_handler(ActionError)
    async def action_error(_: Request, exc: ActionError):
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.message})

    # This machine as a copy source for the others (weights copied from the hub's own host).
    add_share_routes(app, manager.local.shares)

    @app.exception_handler(sqlite3.IntegrityError)
    async def integrity_error(_: Request, exc: sqlite3.IntegrityError):
        msg = str(exc)
        if "recipes.name" in msg:
            msg = "A recipe with this name already exists"
        elif "recipes.container_name" in msg:
            msg = "Another recipe already uses this container name"
        elif "hosts.name" in msg:
            msg = "A host with this name already exists"
        return JSONResponse(status_code=409, content={"detail": msg})

    ctx = AppContext(
        db=db,
        manager=manager,
        scheduler=scheduler,
        health=health,
        gateway=gateway,
        throttle=throttle,
        basic_cache=basic_cache,
        metrics=app.state.metrics,
        served_name=_served_name,
        model_endpoint=_model_endpoint,
        password_problem=password_problem,
        client_ip=client_ip,
        too_many=too_many,
        max_body_bytes=lambda: MAX_BODY_BYTES,
        sse_text=sse_text,
        hub_timezone=hub_timezone,
        run_playground=lambda data: run_playground(data),
    )

    for module in (auth_routes, system_routes, host_routes, weight_routes,
                   recipe_routes, benchmark_routes, schedule_routes, usage_routes):
        module.register(app, ctx)

    # ---- UI ------------------------------------------------------------

    app.mount("/static", UIStaticFiles(directory=STATIC_DIR), name="static")

    @app.get("/", include_in_schema=False)
    async def index():
        return FileResponse(STATIC_DIR / "index.html", headers=NO_CACHE)

    @app.get("/login", include_in_schema=False)
    async def login_page(request: Request):
        user = request.state.user
        if (user and not user["must_change_password"]) or not db.has_users():
            return RedirectResponse("/", status_code=303)
        return FileResponse(STATIC_DIR / "login.html", headers=NO_CACHE)

    return app


# Exit status for configuration errors (sysexits EX_CONFIG). The systemd unit does not restart on it,
# since retrying cannot fix a weak password; a missing Tailscale address (exit 1) is retried.
EX_CONFIG = 78


def config_error(message: str) -> NoReturn:
    print(message, file=sys.stderr)
    raise SystemExit(EX_CONFIG)


def run() -> None:
    import uvicorn

    logging.basicConfig(level=logging.INFO)
    os.umask(0o077)  # database, WAL and process logs: owner only
    config.resolve_network()
    if config.MODE == "agent":
        if not config.AGENT_TOKEN:
            config_error("DGXM_MODE=agent needs DGXM_AGENT_TOKEN (a long random secret shared with the hub)")
        if len(config.AGENT_TOKEN) < MIN_AGENT_TOKEN_LENGTH:
            config_error(f"DGXM_AGENT_TOKEN is shorter than {MIN_AGENT_TOKEN_LENGTH} characters; "
                         "generate one with: openssl rand -hex 32")
        uvicorn.run(create_agent_app(), host=config.HOST, port=config.PORT, log_level="info")
        return
    if config.AUTH_PASSWORD and (problem := password_problem(config.AUTH_PASSWORD, config.AUTH_USER)):
        config_error(f"DGXM_PASSWORD {problem}. Set one with at least {MIN_PASSWORD_LENGTH} characters in .env, then restart the service")
    uvicorn.run(create_app(), host=config.HOST, port=config.PORT, log_level="info")


if __name__ == "__main__":
    run()
