"""Host management and agent join-request routes."""

import secrets
from datetime import datetime, timedelta

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import Response

from ..executor import transport_of
from ..joining import join_code
from ..schemas import HostIn, JoinApproveIn, JoinIn
from .deps import AppContext

MAX_PENDING_JOINS = 20


def register(app: FastAPI, ctx: AppContext) -> None:
    db, manager, health = ctx.db, ctx.manager, ctx.health

    def _expire_joins() -> None:
        now = datetime.now().astimezone()
        db.expire_join_requests((now - timedelta(hours=1)).isoformat(timespec="seconds"),
                                (now - timedelta(days=7)).isoformat(timespec="seconds"))

    def get_join_or_404(request_id: int) -> dict:
        r = db.get_join_request(request_id)
        if not r:
            raise HTTPException(404, "Join request not found (expired after an hour without news from the agent?)")
        return r

    @app.get("/api/hosts")
    async def list_hosts():
        """All hosts with online state and memory/GPU readings. Tokens are never returned."""
        hosts = await manager.host_overview()
        findings = health.findings()
        for h in hosts:
            # Host-level findings only; a recipe's findings come with the recipe.
            h["findings"] = [f for f in findings if f["host_id"] == h["id"] and f["recipe_id"] is None]
        return hosts

    @app.post("/api/hosts", status_code=201)
    async def create_host(body: HostIn):
        if not body.url:
            raise HTTPException(422, "url is required (this machine is already listed)")
        if not body.token:
            raise HTTPException(422, "token is required: the agent's DGXM_AGENT_TOKEN")
        hid = db.create_host(body.name, body.url, body.token)
        return next(h for h in await manager.host_overview() if h["id"] == hid)

    @app.put("/api/hosts/{host_id}")
    async def update_host(host_id: int, body: HostIn):
        host = ctx.get_host_or_404(host_id)
        if not host["url"] and body.url:
            raise HTTPException(422, "This machine has no URL; add other machines as new hosts")
        if host["url"] and not body.url:
            raise HTTPException(422, "url is required for a remote host")
        db.update_host(host_id, body.name, body.url, body.token or host["token"])
        return next(h for h in await manager.host_overview() if h["id"] == host_id)

    @app.post("/api/join")
    async def join(body: JoinIn, request: Request):
        """Called by agents (no login). Unknown agents land in the list under Hosts until approved there."""
        _expire_joins()
        # Compared as bytes: compare_digest refuses str with non-ASCII characters (TypeError -> 500).
        token = body.token.encode()
        known = next((h for h in db.list_hosts() if h["url"] and secrets.compare_digest(h["token"].encode(), token)), None)
        if known:
            # Only the approved agent knows its token: it may tell its new address.
            if known["url"].rstrip("/") != body.url:
                db.update_host(known["id"], known["name"], body.url, known["token"])
                db.add_event("agent", "join", True, f"{known['name']} moved to {body.url}", target=known["name"])
            return {"state": "approved"}
        existing = next((r for r in db.list_join_requests() if secrets.compare_digest(r["token"].encode(), token)), None)
        if existing and existing["state"] == "rejected":
            return {"state": "rejected"}
        if not existing and sum(r["state"] == "pending" for r in db.list_join_requests()) >= MAX_PENDING_JOINS:
            raise HTTPException(429, "Too many open join requests on the hub: approve or reject some there")
        code = join_code(body.token)
        ip = request.client.host if request.client else ""
        db.upsert_join_request(body.name, body.url, body.token, code, {**body.info, "version": body.version}, ip)
        if not existing:
            db.add_event("agent", "join", True, f"{body.name} ({body.url}, from {ip}) asks to be added - code {code}",
                         target=body.name)
        return {"state": "pending", "code": code}

    @app.get("/api/join-requests")
    async def join_requests():
        _expire_joins()
        return [{k: v for k, v in r.items() if k != "token"} | {"transport": transport_of(r["url"])}
                for r in db.list_join_requests()]

    @app.post("/api/join-requests/{request_id}/approve")
    async def approve_join(request_id: int, body: JoinApproveIn):
        """Add the agent as a host. Only approve when the agent shows the same code as listed here."""
        r = get_join_or_404(request_id)
        if r["state"] != "pending":
            raise HTTPException(409, "This request was rejected")
        name = body.name.strip() or r["name"]
        same = next((h for h in db.list_hosts() if h["name"].lower() == name.lower()), None)
        if same and same["url"].rstrip("/") != r["url"]:
            raise HTTPException(409, f"A host named '{name}' exists already: approve under another name")
        if same:
            db.update_host(same["id"], same["name"], r["url"], r["token"])  # the same machine, reinstalled
            host_id = same["id"]
        else:
            host_id = db.create_host(name, r["url"], r["token"])
        db.delete_join_request(request_id)
        db.add_event("user", "join", True, f"Added {name} ({r['url']}), code {r['code']}", target=name)
        return next(h for h in await manager.host_overview() if h["id"] == host_id)

    @app.post("/api/join-requests/{request_id}/reject", status_code=204)
    async def reject_join(request_id: int):
        r = get_join_or_404(request_id)
        db.set_join_request_state(request_id, "rejected")
        db.add_event("user", "join", False, f"Rejected {r['name']} ({r['url']}), code {r['code']}", target=r["name"])
        return Response(status_code=204)

    @app.delete("/api/hosts/{host_id}", status_code=204)
    async def delete_host(host_id: int):
        host = ctx.get_host_or_404(host_id)
        if not host["url"]:
            raise HTTPException(409, "This machine cannot be removed")
        n = db.count_host_recipes(host_id)
        if n:
            raise HTTPException(409, f"Move or delete the {n} recipe(s) on this host first")
        # Stop-all / free-memory schedules for this host would otherwise fail on every run.
        n = sum(s["host_id"] == host_id for s in db.list_schedules())
        if n:
            raise HTTPException(409, f"Change or delete the {n} schedule(s) for this host first")
        db.delete_host(host_id)
        return Response(status_code=204)

