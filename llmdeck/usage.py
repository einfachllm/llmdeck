"""Usage of the `/v1` gateway: one row per request, and the summaries the Console and Usage tabs show.

The gateway forwards requests unchanged, so the numbers come from what passes through it:

- time to first token = from the request reaching the hub to the first byte of the answer (for a request
  that waited for an auto-load, that wait is included and the row says so);
- tokens = the `usage` object the engine sends (OpenAI chat/completions, Responses API). A stream only
  carries one when the client asked for it (`stream_options.include_usage`); otherwise the output tokens are
  counted as the stream's content events (about one token each) and the row is marked as estimated;
- the client = an `X-Client` / `X-Title` header, else the OpenAI `user` field, else the User-Agent's product.

Nothing of the prompt or the answer is stored.
"""

import re
import time
from datetime import datetime, timedelta
from typing import Any, Optional

TAIL_BYTES = 64 * 1024  # the `usage` object sits at the end of a response: keep that much of it
RANGES = {"24h": timedelta(hours=24), "7d": timedelta(days=7), "30d": timedelta(days=30)}
TTFT_BUCKETS_MS = [100 * i for i in range(1, 21)]  # 0-100 ms ... 1.9-2 s, and one more for "over 2 s"
MAX_CLIENT_LEN = 60
PRICE_KEYS = ("price_in", "price_out", "price_cached")  # USD per million tokens, in settings
TOP_MODELS = 4  # the chart's series; the rest are folded into "other"

_NUM = r"\s*:\s*(\d+)"
_PROMPT_RE = re.compile(r'"(?:prompt_tokens|input_tokens)"' + _NUM)
_OUTPUT_RE = re.compile(r'"(?:completion_tokens|output_tokens)"' + _NUM)
_CACHED_RE = re.compile(r'"cached_tokens"' + _NUM)
_UA_PRODUCT_RE = re.compile(r"^\s*([A-Za-z0-9._\-]+)")


def client_name(headers: dict, data: Any) -> str:
    """Who sent a request, as a short label for the Usage tab."""
    low = {k.lower(): v for k, v in headers.items()}
    for key in ("x-client", "x-title"):
        if low.get(key):
            return str(low[key]).strip()[:MAX_CLIENT_LEN]
    if isinstance(data, dict) and isinstance(data.get("user"), str) and data["user"].strip():
        return data["user"].strip()[:MAX_CLIENT_LEN]
    if m := _UA_PRODUCT_RE.match(str(low.get("user-agent") or "")):
        return m.group(1)[:MAX_CLIENT_LEN]
    return "unknown"


def parse_usage(text: str) -> dict:
    """Token counts from the last `usage` object in a response body or stream tail ({} if none)."""
    at = text.rfind('"usage"')
    if at < 0:
        return {}
    part = text[at:at + 4000]
    out = {}
    for key, rx in (("prompt_tokens", _PROMPT_RE), ("output_tokens", _OUTPUT_RE), ("cached_tokens", _CACHED_RE)):
        if m := rx.search(part):
            out[key] = int(m.group(1))
    return out


class Meter:
    """Watches one answer as it streams through: first byte, content events, and its tail."""

    def __init__(self, started: float, clock=time.monotonic):
        self.clock = clock
        self.started = started
        self.first: Optional[float] = None
        self.tail = b""
        self.events = 0
        self._partial = b""

    def feed(self, chunk: bytes) -> None:
        if self.first is None and chunk:
            self.first = self.clock()
        self.tail = (self.tail + chunk)[-TAIL_BYTES:]
        # Count SSE events that carry generated text, across chunk boundaries.
        lines = (self._partial + chunk).split(b"\n")
        self._partial = lines.pop()[-4096:]
        for line in lines:
            if line.startswith(b"data:") and (b'"content"' in line or b'"delta"' in line or b'"text"' in line) \
                    and b"[DONE]" not in line:
                self.events += 1

    def result(self, streamed: bool) -> dict:
        end = self.clock()
        tokens = parse_usage(self.tail.decode("utf-8", "ignore"))
        estimated = False
        if "output_tokens" not in tokens and streamed and self.events:
            tokens["output_tokens"] = self.events
            estimated = True
        return {
            "ttft_ms": round((self.first - self.started) * 1000) if self.first is not None else None,
            "total_ms": round((end - self.started) * 1000),
            "prompt_tokens": tokens.get("prompt_tokens"),
            "output_tokens": tokens.get("output_tokens"),
            "cached_tokens": tokens.get("cached_tokens"),
            "estimated": estimated,
        }


def wants_stream(data: Any) -> bool:
    return isinstance(data, dict) and bool(data.get("stream"))


# ---- summaries --------------------------------------------------------------------------------------


def prices(db) -> dict[str, float]:
    out = {}
    for key in PRICE_KEYS:
        try:
            out[key] = float(db.get_setting(f"usage.{key}", "") or 0)
        except ValueError:
            out[key] = 0.0
    return out


def cost(row: dict, p: dict[str, float]) -> float:
    """What the request would have cost at the prices set (USD), cached prompt tokens at their own price."""
    prompt = row.get("prompt_tokens") or 0
    cached = min(row.get("cached_tokens") or 0, prompt)
    cached_price = p.get("price_cached") or p.get("price_in", 0)
    return ((prompt - cached) * p.get("price_in", 0) + cached * cached_price
            + (row.get("output_tokens") or 0) * p.get("price_out", 0)) / 1_000_000


def _pct(values: list[float], q: float) -> Optional[float]:
    if not values:
        return None
    s = sorted(values)
    return s[min(len(s) - 1, int(round(q * (len(s) - 1))))]


def _parse_ts(ts: str) -> datetime:
    return datetime.fromisoformat(ts)


def summarize(rows: list[dict], range_key: str, now: datetime, p: dict[str, float],
              previous: Optional[list[dict]] = None) -> dict:
    """Everything the Usage tab draws, from the request rows of one time range."""
    span = RANGES[range_key]
    hourly = range_key != "30d"
    step = timedelta(hours=1) if hourly else timedelta(days=1)
    start = now - span
    n_buckets = int(span / step)

    ok = [r for r in rows if r["status"] < 400]
    ttfts = [r["ttft_ms"] for r in ok if r.get("ttft_ms") is not None]
    totals = [r["total_ms"] for r in ok if r.get("total_ms") is not None]
    out_tokens = sum(r.get("output_tokens") or 0 for r in ok)
    prompt_tokens = sum(r.get("prompt_tokens") or 0 for r in ok)

    # Models by output tokens: the biggest get their own series, in a fixed order for the period.
    by_model: dict[str, int] = {}
    for r in ok:
        by_model[r["model"]] = by_model.get(r["model"], 0) + (r.get("output_tokens") or 0)
    ranked = sorted(by_model, key=lambda m: (-by_model[m], m))
    series_names = ranked[:TOP_MODELS] + (["other"] if len(ranked) > TOP_MODELS else [])
    series = {name: [0] * n_buckets for name in series_names}
    req_buckets = [0] * n_buckets
    for r in rows:
        i = int((_parse_ts(r["ts"]) - start) / step)
        if not 0 <= i < n_buckets:
            continue
        req_buckets[i] += 1
        if r["status"] < 400:
            name = r["model"] if r["model"] in series else "other"
            if name in series:
                series[name][i] += r.get("output_tokens") or 0

    heat = [[0] * 24 for _ in range(7)]  # [weekday Mon=0][hour], hub time
    for r in rows:
        t = _parse_ts(r["ts"])
        heat[t.weekday()][t.hour] += 1

    hist = [0] * (len(TTFT_BUCKETS_MS) + 1)
    for v in ttfts:
        hist[next((i for i, edge in enumerate(TTFT_BUCKETS_MS) if v < edge), len(TTFT_BUCKETS_MS))] += 1

    clients: dict[str, dict] = {}
    for r in rows:
        c = clients.setdefault(r["client"], {"client": r["client"], "requests": 0, "errors": 0, "output_tokens": 0,
                                             "prompt_tokens": 0, "ttft": [], "total": [], "models": {}, "cost": 0.0,
                                             "last": r["ts"]})
        c["requests"] += 1
        c["last"] = max(c["last"], r["ts"])
        if r["status"] >= 400:
            c["errors"] += 1
            continue
        c["output_tokens"] += r.get("output_tokens") or 0
        c["prompt_tokens"] += r.get("prompt_tokens") or 0
        c["cost"] += cost(r, p)
        c["models"][r["model"]] = c["models"].get(r["model"], 0) + 1
        if r.get("ttft_ms") is not None:
            c["ttft"].append(r["ttft_ms"])
        if r.get("total_ms") is not None:
            c["total"].append(r["total_ms"])
    client_rows = []
    for c in sorted(clients.values(), key=lambda c: (-c["output_tokens"], -c["requests"], c["client"])):
        client_rows.append({
            "client": c["client"], "requests": c["requests"], "output_tokens": c["output_tokens"],
            "prompt_tokens": c["prompt_tokens"],
            "share": round(100 * c["output_tokens"] / out_tokens, 1) if out_tokens else 0.0,
            "ttft_p50": _pct(c["ttft"], 0.5), "total_p95": _pct(c["total"], 0.95),
            "error_rate": round(100 * c["errors"] / c["requests"], 1),
            "top_model": max(c["models"], key=c["models"].get) if c["models"] else "",
            "cost": round(c["cost"], 2), "last": c["last"],
        })

    def kpis(rs: list[dict]) -> dict:
        good = [r for r in rs if r["status"] < 400]
        tt = [r["ttft_ms"] for r in good if r.get("ttft_ms") is not None]
        return {"requests": len(rs), "output_tokens": sum(r.get("output_tokens") or 0 for r in good),
                "ttft_p50": _pct(tt, 0.5),
                "success": round(100 * len(good) / len(rs), 1) if rs else None,
                "cost": round(sum(cost(r, p) for r in good), 2)}

    return {
        "range": range_key,
        "start": start.isoformat(timespec="seconds"),
        "step": "hour" if hourly else "day",
        "kpis": {**kpis(rows), "prompt_tokens": prompt_tokens,
                 "ttft_p90": _pct(ttfts, 0.9), "total_p95": _pct(totals, 0.95),
                 "estimated": sum(1 for r in ok if r.get("estimated")),
                 "waited_load": sum(1 for r in rows if r.get("waited_load")),
                 "errors": len(rows) - len(ok)},
        "previous": kpis(previous) if previous is not None else None,
        "requests_series": req_buckets,
        "series": [{"model": name, "values": series[name]} for name in series_names],
        "heat": heat,
        "ttft_hist": {"edges_ms": TTFT_BUCKETS_MS, "counts": hist},
        "clients": client_rows,
        "prices_set": any(p.values()),
    }


def recent_out(row: dict) -> dict:
    out = dict(row)
    out["estimated"] = bool(out.get("estimated"))
    out["waited_load"] = bool(out.get("waited_load"))
    return out

