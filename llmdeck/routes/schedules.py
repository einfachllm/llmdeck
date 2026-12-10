"""Schedules, timeline, settings, start times, activity log, and health finding routes."""

from datetime import timedelta
from typing import Optional

from fastapi import FastAPI, HTTPException
from fastapi.responses import Response

from ..health import RULES as HEALTH_RULES
from ..scheduler import compute_next_run, local_now
from ..schemas import HealthMuteIn, ScheduleIn, SettingsIn
from ..timeline import build_timeline
from .deps import AppContext


def register(app: FastAPI, ctx: AppContext) -> None:
    db, manager, scheduler, health = ctx.db, ctx.manager, ctx.scheduler, ctx.health

    def check_recipe_ref(body: ScheduleIn) -> None:
        if body.recipe_id is not None:
            ctx.get_recipe_or_404(body.recipe_id)
        if body.host_id is not None:
            ctx.get_host_or_404(body.host_id)

    def next_run_for(body: ScheduleIn) -> Optional[str]:
        return compute_next_run(body.model_dump()) if body.enabled else None

    # ---- schedules -----------------------------------------------------

    @app.get("/api/schedules")
    async def list_schedules():
        return db.list_schedules()

    @app.get("/api/schedules/timeline")
    async def schedule_timeline(hours: int = 168):
        """Which model runs when over the next `hours`, if every scheduled action succeeds."""
        start = local_now().replace(second=0, microsecond=0)
        end = start + timedelta(hours=max(1, min(hours, 24 * 31)))
        recipes = await manager.recipes_with_status()
        running = {r["id"] for r in recipes if r["status"] in ("ready", "loading", "starting")}
        hosts = {h["id"]: h["name"] for h in db.list_hosts()}
        return build_timeline(db.list_schedules(), recipes, running, start, end, hosts)

    @app.post("/api/schedules", status_code=201)
    async def create_schedule(body: ScheduleIn):
        check_recipe_ref(body)
        data = body.model_dump()
        data["enabled"] = int(body.enabled)
        sid = db.create_schedule(data, next_run_for(body))
        return db.get_schedule(sid)

    @app.put("/api/schedules/{schedule_id}")
    async def update_schedule(schedule_id: int, body: ScheduleIn):
        if not db.get_schedule(schedule_id):
            raise HTTPException(404, "Schedule not found")
        check_recipe_ref(body)
        data = body.model_dump()
        data["enabled"] = int(body.enabled)
        db.update_schedule(schedule_id, data, next_run_for(body))
        return db.get_schedule(schedule_id)

    @app.delete("/api/schedules/{schedule_id}", status_code=204)
    async def delete_schedule(schedule_id: int):
        db.delete_schedule(schedule_id)
        return Response(status_code=204)

    @app.post("/api/schedules/{schedule_id}/run")
    async def run_schedule(schedule_id: int):
        s = db.get_schedule(schedule_id)
        if not s:
            raise HTTPException(404, "Schedule not found")
        ok, msg = await scheduler.run_schedule(s, source=f"manual:{s['name']}")
        if not ok:
            raise HTTPException(409, msg)
        return {"message": msg}

    # ---- settings ------------------------------------------------------

    @app.get("/api/settings")
    async def get_settings():
        return {"schedules_paused": db.get_setting("schedules_paused") == "1"}

    @app.put("/api/settings")
    async def put_settings(body: SettingsIn):
        db.set_setting("schedules_paused", "1" if body.schedules_paused else "0")
        # On resume, realign next runs so a long pause does not fire every missed run at once.
        scheduler.resync()
        return {"schedules_paused": body.schedules_paused}

    # ---- start times ---------------------------------------------------

    @app.get("/api/start-times")
    async def start_times():
        """Seconds from start trigger to ready, newest first, grouped per recipe."""
        out: dict[str, list[float]] = {}
        for row in db.list_start_times():
            out.setdefault(str(row["recipe_id"]), []).append(row["seconds"])
        return out

    # ---- activity ------------------------------------------------------

    @app.get("/api/events")
    async def events(limit: int = 200, source: Optional[str] = None):
        """The activity log, optionally filtered by source (e.g. ?source=health for the Health filter)."""
        return db.list_events(max(1, min(limit, 2000)), source)

    @app.delete("/api/events", status_code=204)
    async def clear_events():
        db.clear_events()
        return Response(status_code=204)

    # ---- health findings -----------------------------------------------

    @app.get("/api/health")
    async def health_findings():
        """Active findings (muted ones included, marked) and the rules behind them."""
        return {"findings": health.findings(), "last_check": health.last_run,
                "rules": {k: {"title": v["title"], "hold": v["hold"], "hint": v["hint"]}
                          for k, v in HEALTH_RULES.items()}}

    @app.post("/api/health/mute")
    async def health_mute(body: HealthMuteIn):
        return {"key": body.key, "muted_until": health.mute(body.key, body.hours)}

    @app.post("/api/health/unmute", status_code=204)
    async def health_unmute(body: HealthMuteIn):
        health.unmute(body.key)
        return Response(status_code=204)

