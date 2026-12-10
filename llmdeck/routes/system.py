"""Self-monitoring, metadata, images, system controls, live playground, and OpenAI /v1 gateway routes."""

import sys
from typing import Optional

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import PlainTextResponse, StreamingResponse

from .. import __version__, config, system
from ..gateway import error as gateway_error
from ..health import RULES as HEALTH_RULES
from ..recipes import CARD_COLORS, FRAMEWORKS, KINDS, RUNTIMES
from ..scheduler import ACTIONS
from ..transfers import check_image
from .deps import AppContext, is_local_endpoint


def register(app: FastAPI, ctx: AppContext) -> None:
    db, manager, scheduler, health, gateway = ctx.db, ctx.manager, ctx.scheduler, ctx.health, ctx.gateway

    # ---- self-monitoring (no login: liveness for scrapers, no sensitive data) ----

    @app.get("/healthz", include_in_schema=False)
    async def healthz():
        """Process is up and the database answers. 503 (not 4xx) means "retry", for monitors."""
        if not db.ping():
            return PlainTextResponse("database unreachable", status_code=503)
        return PlainTextResponse("ok")

    @app.get("/metrics", include_in_schema=False)
    async def self_metrics():
        """The manager's own metrics (Prometheus text), enabled with DGXM_METRICS=1."""
        if not config.METRICS_ENABLED:
            raise HTTPException(404)
        sink = ctx.metrics
        sink.gauge("dgxm_build_info", "Manager build.", 1.0, version=__version__, mode="hub")
        sink.gauge("dgxm_uptime_seconds", "Seconds since the manager started.", sink.uptime())
        counts = db.counts()
        sink.gauge("dgxm_recipes_total", "Stored recipes.", counts["recipes"])
        sink.gauge("dgxm_hosts_total", "Configured hosts.", counts["hosts"])
        sink.gauge("dgxm_schedules_total", "Stored schedules.", counts["schedules"])
        sink.gauge("dgxm_schedules_enabled_total", "Enabled schedules.", counts["schedules_enabled"])
        for (action, result), n in manager.actions.items():
            sink.counter("dgxm_actions_total", "Recipe actions since start, by action and result.",
                         n, action=action, result=result)
        for result, n in scheduler.runs.items():
            sink.counter("dgxm_schedule_runs_total", "Scheduled runs since start, by result.", n, result=result)
        found: dict[tuple[str, str], int] = {}
        for f in health.findings():
            if not f["muted"]:
                found[(f["rule"], f["severity"])] = found.get((f["rule"], f["severity"]), 0) + 1
        for rule in HEALTH_RULES:
            for severity in ("warning", "critical"):
                sink.gauge("dgxm_health_findings", "Active (not muted) health findings, by rule and severity.",
                           found.get((rule, severity), 0), rule=rule, severity=severity)
        return PlainTextResponse(sink.render(), media_type="text/plain; version=0.0.4; charset=utf-8")

    # ---- meta, images, models, system ----------------------------------

    @app.get("/api/meta")
    async def meta():
        return {
            "version": __version__,
            "frameworks": FRAMEWORKS,
            "colors": CARD_COLORS,
            "runtimes": RUNTIMES,
            "kinds": KINDS,
            "platform": sys.platform,
            "actions": ACTIONS,
            "timezone": ctx.hub_timezone(),
        }

    @app.get("/api/images")
    async def images():
        return await manager.images_overview()

    @app.get("/api/images/check")
    async def image_check(host_id: int, image: str):
        """Whether a Docker image is present on one host (the recipe editor asks this as you type)."""
        ctx.get_host_or_404(host_id)
        try:
            image = check_image(image)
        except ValueError as e:
            raise HTTPException(422, str(e))
        return await manager.image_status(image, host_id)

    @app.get("/api/models")
    async def models():
        return await manager.models_overview()

    @app.get("/api/system")
    async def system_info():
        return await system.snapshot()

    @app.post("/api/system/free-memory")
    async def free_memory(request: Request, host_id: Optional[int] = None):
        if host_id is not None:
            ctx.get_host_or_404(host_id)
        return {"message": await manager.free_memory(ctx.actor(request), host_id=host_id)}

    @app.post("/api/system/stop-all")
    async def stop_all(request: Request, host_id: Optional[int] = None):
        if host_id is not None:
            ctx.get_host_or_404(host_id)
        return {"message": await manager.stop_all(ctx.actor(request), host_id=host_id)}

    # ---- live playground -----------------------------------------------

    @app.post("/api/live/run")
    async def live_run(body: dict):
        """Live playground: stream per-prompt progress and token speed as SSE events."""
        data = dict(body)
        rid = data.get("recipe_id")
        if rid is not None:
            try:
                rid = int(rid)
            except (ValueError, TypeError):
                raise HTTPException(404, "Recipe not found")
            _, data["endpoint"], served = await ctx.ready_model_target(rid)
            data["model"] = data.get("model") or served
        elif not is_local_endpoint(str(data.get("endpoint") or "")):
            raise HTTPException(422, "The endpoint must be a local/private address")
        return StreamingResponse(ctx.run_playground(data), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    # ---- OpenAI-compatible gateway: /v1/... in front of every running model ----

    @app.get("/v1/models")
    async def gateway_models():
        return await gateway.list_models()

    @app.api_route("/v1/{path:path}", methods=["GET", "POST", "DELETE"])
    async def gateway_any(path: str, request: Request):
        limit = ctx.max_body_bytes()
        try:
            content_length = int(request.headers.get("content-length") or 0)
        except ValueError:
            content_length = 0
        if content_length > limit:
            return gateway_error(413, "The request is too large", code="request_too_large")
        buf = bytearray()
        async for chunk in request.stream():
            buf += chunk
            if len(buf) > limit:
                return gateway_error(413, "The request is too large", code="request_too_large")
        return await gateway.handle(request.method, path, request.url.query, dict(request.headers), bytes(buf))

