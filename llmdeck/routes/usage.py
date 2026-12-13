"""Gateway usage: per-request rows summarised for the Console and Usage tabs, and the prices behind
the "same on a paid API" estimate."""

from datetime import datetime
from typing import Optional

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from .. import usage
from .deps import AppContext


class PricesIn(BaseModel):
    """USD per million tokens. 0 = not set."""
    price_in: float = Field(0, ge=0, le=10000)
    price_out: float = Field(0, ge=0, le=10000)
    price_cached: float = Field(0, ge=0, le=10000)


def register(app: FastAPI, ctx: AppContext) -> None:
    db = ctx.db

    @app.get("/api/usage")
    async def usage_summary(range: str = "7d"):
        """Requests, tokens, speed and clients through the /v1 gateway over 24h, 7d or 30d."""
        if range not in usage.RANGES:
            raise HTTPException(422, f"range must be one of {', '.join(usage.RANGES)}")
        now = datetime.now().astimezone()
        span = usage.RANGES[range]
        start, before = now - span, now - 2 * span
        rows = db.list_gateway_requests(start.isoformat(timespec="seconds"))
        previous = db.list_gateway_requests(before.isoformat(timespec="seconds"), start.isoformat(timespec="seconds"))
        return usage.summarize(rows, range, now, usage.prices(db), previous)

    @app.get("/api/usage/live")
    async def usage_live(limit: int = 12):
        """The Console tab's table and totals: the latest requests and today's figures."""
        limit = max(1, min(limit, 100))
        now = datetime.now().astimezone()
        midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
        p = usage.prices(db)
        today = db.list_gateway_requests(midnight.isoformat(timespec="seconds"))
        ok = [r for r in today if r["status"] < 400]
        return {
            "recent": [usage.recent_out(r) for r in db.recent_gateway_requests(limit)],
            "today": {
                "requests": len(today),
                "errors": len(today) - len(ok),
                "prompt_tokens": sum(r.get("prompt_tokens") or 0 for r in ok),
                "cached_tokens": sum(r.get("cached_tokens") or 0 for r in ok),
                "output_tokens": sum(r.get("output_tokens") or 0 for r in ok),
                "cost": round(sum(usage.cost(r, p) for r in ok), 2),
                "prices_set": any(p.values()),
            },
        }

    @app.get("/api/usage/prices")
    async def get_prices():
        return usage.prices(db)

    @app.put("/api/usage/prices")
    async def set_prices(body: PricesIn):
        for key in usage.PRICE_KEYS:
            value: Optional[float] = getattr(body, key)
            db.set_setting(f"usage.{key}", str(value or 0))
        return usage.prices(db)
