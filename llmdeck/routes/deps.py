"""Shared runtime context and helpers passed to route factories."""

from dataclasses import dataclass
from typing import Any, Callable, Optional
from urllib.parse import urlsplit

import httpx
from fastapi import HTTPException, Request
from fastapi.responses import Response

from .. import config
from ..coding_agents import CodingAgents
from ..db import Database
from ..gateway import Gateway
from ..health import HealthMonitor
from ..manager import Manager
from ..scheduler import Scheduler
from ..selfmetrics import Sink


@dataclass
class AppContext:
    db: Database
    manager: Manager
    scheduler: Scheduler
    health: HealthMonitor
    gateway: Gateway
    coding_agents: CodingAgents
    throttle: Any
    basic_cache: dict
    metrics: Sink
    served_name: Callable[[dict], str]
    model_endpoint: Callable[[dict, str], str]
    password_problem: Callable[[str, str], Optional[str]]
    client_ip: Callable[[Request], str]
    too_many: Callable[[str], Optional[Response]]
    max_body_bytes: Callable[[], int]
    sse_text: Callable[[str], str]
    hub_timezone: Callable[[], str]
    run_playground: Callable[[dict], Any]

    def actor(self, request: Request) -> str:
        """Event source for an action someone took in the dashboard: "user:<name>", or "user" without login."""
        user = request.state.user
        return f"user:{user['username']}" if user else "user"

    def check_password(self, password: str, username: str) -> None:
        if problem := self.password_problem(password, username):
            raise HTTPException(422, f"The password {problem}")

    def get_recipe_or_404(self, recipe_id: int) -> dict:
        r = self.db.get_recipe(recipe_id)
        if not r:
            raise HTTPException(404, "Recipe not found")
        return r

    def get_host_or_404(self, host_id: int) -> dict:
        h = self.db.get_host(host_id)
        if not h:
            raise HTTPException(404, "Host not found")
        return h

    def get_weight_or_404(self, weight_id: int) -> dict:
        w = self.db.get_weight(weight_id)
        if not w:
            raise HTTPException(404, "Weights not found")
        return w

    async def ready_model_target(self, recipe_id: int) -> tuple[dict, str, str]:
        """(recipe, OpenAI base URL, served model name) of a model that is ready; HTTPException otherwise.

        The endpoint is derived from the recipe and its host here, never from the request, so a browser
        cannot turn the hub into a proxy for arbitrary addresses."""
        recipe = self.db.get_recipe(recipe_id)
        if not recipe:
            raise HTTPException(404, "Recipe not found")
        if recipe.get("kind") == "agent":
            raise HTTPException(422, "Agents serve no LLM API — pick a model recipe")
        statuses = await self.manager._statuses([recipe])
        if statuses.get(recipe["id"], {}).get("status") != "ready":
            raise HTTPException(409, "The model must be ready before running prompts")
        host = self.db.get_host(recipe.get("host_id") or self.db.local_host_id())
        endpoint = self.model_endpoint(recipe, (host or {}).get("url") or "")
        served = self.served_name(recipe) or await _probe_served_name(endpoint)
        return recipe, endpoint, served


async def _probe_served_name(endpoint: str) -> str:
    """Ask a running OpenAI-compatible server for its model id via GET /v1/models (for engines like
    Tortoise / qwen4-engine or MLX that don't take a --served-model-name CLI flag)."""
    try:
        async with httpx.AsyncClient(timeout=2.0) as client:
            r = await client.get(f"{endpoint.rstrip('/')}/models")
            if r.status_code == 200:
                body = r.json()
                data = body.get("data") if isinstance(body, dict) else None
                if isinstance(data, list) and data and isinstance(data[0], dict) and data[0].get("id"):
                    return str(data[0]["id"]).strip()
    except (httpx.HTTPError, ValueError):
        pass
    return ""


def is_local_endpoint(endpoint: str) -> bool:
    """True if an explicit playground endpoint points at a private/local address."""
    import ipaddress
    import re

    try:
        ep = endpoint.strip().rstrip("/")
        if "/chat/completions" in ep:
            ep = ep.split("/chat/completions")[0]
        if ep.endswith("/v1"):
            ep = ep[:-3]
        host = urlsplit(ep).hostname if ep else ""
    except ValueError:
        host = ""
    host = host or ""
    try:
        addr = ipaddress.ip_address(host)
        return (getattr(addr, "ipv4_mapped", None) or addr).is_private
    except ValueError:
        return bool(host) and not re.fullmatch(r"(0x[0-9a-f]+|\d+)", host, re.I) and (
            host == "localhost" or host.endswith((".local", ".ts.net")) or "." not in host)


def hub_url(request: Request, transport_of: Callable[[str], str]) -> str:
    """Where other machines reach this hub (to copy weights from its own host)."""
    if config.PUBLIC_URL:
        return config.PUBLIC_URL
    url = str(request.base_url).rstrip("/")
    return "" if transport_of(url) == "local" else url
