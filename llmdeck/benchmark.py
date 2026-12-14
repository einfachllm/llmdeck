"""Saved benchmarks: run one prompt on N concurrent agents against a running model, boil the live
playground's numbers down to a few comparable metrics, and compare two saved runs.

The measuring itself is the playground's (same requests, same token counting), so a saved benchmark and
what the Live tab shows agree. What is new is that the hub runs it, records which recipe version it ran
with, and keeps the result.
"""

import json
import statistics
import time
from typing import Optional

from . import playground

MAX_AGENTS = playground.MAX_PROMPTS
WARMUP_TOKENS = 16
# Differences below this (in percent) are noise between two runs of the same setup, not a result.
SAME_BELOW_PERCENT = 2.0

# key, label, unit, which direction is better
METRICS = (
    ("throughput_tps", "Throughput (all agents)", "tok/s", "higher"),
    ("avg_tps", "Speed per agent", "tok/s", "higher"),
    ("ttft_avg", "Time to first token (avg)", "s", "lower"),
    ("ttft_p95", "Time to first token (p95)", "s", "lower"),
    ("prefill_tps", "Prefill speed", "tok/s", "higher"),
    ("errors", "Failed agents", "", "lower"),
    ("elapsed", "Total time", "s", "lower"),
)
# What must match for two runs to be a fair comparison (the model itself is what is supposed to differ).
COMPARABLE_PARAMS = ("prompt", "agents", "max_tokens")


class BenchmarkError(Exception):
    pass


def _event(chunk: str) -> tuple[str, dict]:
    name, _, data = chunk.partition("\n")
    try:
        return name.removeprefix("event: ").strip(), json.loads(data.removeprefix("data: ").strip() or "{}")
    except ValueError:
        return "", {}


async def _final(body: dict) -> dict:
    """Run the playground to its end and return the `done` payload."""
    done: Optional[dict] = None
    async for chunk in playground.run(body):
        kind, data = _event(chunk)
        if kind == "error":
            raise BenchmarkError(data.get("message") or "The run failed")
        if kind == "done":
            done = data
    if done is None:
        raise BenchmarkError("The run ended without a result")
    return done


def percentile(values: list[float], pct: float) -> Optional[float]:
    if not values:
        return None
    ordered = sorted(values)
    k = (len(ordered) - 1) * pct / 100
    lo, hi = int(k), min(int(k) + 1, len(ordered) - 1)
    return round(ordered[lo] + (ordered[hi] - ordered[lo]) * (k - lo), 3)


def summarize(done: dict) -> tuple[dict, list[dict]]:
    """(metrics, per-agent rows) of a finished run. Output text is not kept: it is large and not a metric."""
    rows = done.get("prompts") or []
    ok = [r for r in rows if not r.get("error")]
    ttfts = [r["ttft"] for r in ok if r.get("ttft") is not None]
    tps = [r["tps"] for r in ok if r.get("tps") is not None]
    tokens = sum(r.get("tokens") or 0 for r in ok)
    elapsed = done.get("elapsed") or 0
    total_tps = done.get("total_tps")
    summary = {
        "agents": len(rows),
        "errors": len(rows) - len(ok),
        "tokens": tokens,
        "elapsed": elapsed,
        # Use Playground's decode-window total_tps so Live and Benchmarks report the exact same throughput.
        "throughput_tps": total_tps if total_tps is not None else (round(tokens / elapsed, 1) if elapsed else None),
        "avg_tps": round(statistics.fmean(tps), 1) if tps else None,
        "min_tps": round(min(tps), 1) if tps else None,
        "ttft_avg": round(statistics.fmean(ttfts), 3) if ttfts else None,
        "ttft_p50": percentile(ttfts, 50),
        "ttft_p95": percentile(ttfts, 95),
        "prefill_tps": done.get("prefill_tps"),
        "prompt_tokens": done.get("prompt_tokens"),
        "prompt_estimated": bool(done.get("prompt_estimated")),
        # v2: decode-window throughput_tps + aggregate prefill_tps (v1 used E2E throughput & per-agent prefill).
        "metric_version": 2,
    }
    agents = [{k: r.get(k) for k in ("index", "tokens", "tps", "ttft", "prompt_tokens", "elapsed", "error")}
              for r in rows]
    return summary, agents


async def run_benchmark(endpoint: str, model: str, prompt: str, agents: int, max_tokens: int,
                        warmup: bool = True, api: str = "auto",
                        reasoning_effort: Optional[str] = None) -> tuple[dict, list[dict]]:
    """Measure a running model. The warm-up is one short request that is thrown away: the first request
    after a start often pays for CUDA graphs / caches and would make a fresh start look slower."""
    if not 1 <= agents <= MAX_AGENTS:
        raise BenchmarkError(f"agents must be between 1 and {MAX_AGENTS}")
    extra: dict = {"api": api or "auto"}
    if reasoning_effort:
        extra["reasoning_effort"] = reasoning_effort
    if warmup:
        await _final({"endpoint": endpoint, "model": model, "prompts": [prompt], "max_tokens": WARMUP_TOKENS, **extra})
    began = time.monotonic()
    done = await _final({"endpoint": endpoint, "model": model, "prompts": [prompt] * agents,
                         "max_tokens": max_tokens, **extra})
    done["elapsed"] = round(time.monotonic() - began, 3)  # the playground rounds to 0.1 s: too coarse for short runs
    summary, rows = summarize(done)
    if summary["errors"] == summary["agents"]:
        first = next((r["error"] for r in rows if r.get("error")), "")
        raise BenchmarkError(f"Every agent failed: {first}"[:300])
    return summary, rows


def compare(a: dict, b: dict) -> dict:
    """Metric by metric: both values, the change from a to b, and which one is better.

    `better` is "a", "b" or "same" (within SAME_BELOW_PERCENT), or None when a value is missing.
    `warnings` names what differs between the runs besides the model, which would make the numbers unfair.
    """
    ver_a, ver_b = a["summary"].get("metric_version") or 1, b["summary"].get("metric_version") or 1
    mixed_metrics = ver_a != ver_b
    metrics = []
    for key, label, unit, direction in METRICS:
        va, vb = a["summary"].get(key), b["summary"].get(key)
        row = {"key": key, "label": label, "unit": unit, "direction": direction, "a": va, "b": vb,
               "delta": None, "percent": None, "better": None}
        if mixed_metrics and key in ("throughput_tps", "prefill_tps"):
            metrics.append(row)
            continue
        if va is not None and vb is not None:
            row["delta"] = round(vb - va, 3)
            if va:
                row["percent"] = round((vb - va) / va * 100, 1)
            if (row["percent"] is not None and abs(row["percent"]) < SAME_BELOW_PERCENT) or va == vb:
                row["better"] = "same"
            elif row["delta"] != 0:
                row["better"] = "b" if (row["delta"] > 0) == (direction == "higher") else "a"
        metrics.append(row)
    warnings = [f"{key.replace('_', ' ')} differs ({a['params'].get(key)!r} vs {b['params'].get(key)!r})"
                if key != "prompt" else "the prompts differ"
                for key in COMPARABLE_PARAMS if a["params"].get(key) != b["params"].get(key)]
    for key, default in (("api", "auto"), ("reasoning_effort", "")):
        va, vb = (a["params"].get(key) or default), (b["params"].get(key) or default)
        if va != vb:
            warnings.append(f"{key.replace('_', ' ')} differs ({va!r} vs {vb!r})")
    if mixed_metrics:
        warnings.append(f"throughput and prefill metric definitions differ (v{ver_a} vs v{ver_b})")
    if a.get("host_name") != b.get("host_name"):
        warnings.append(f"the hosts differ ({a.get('host_name')} vs {b.get('host_name')})")
    return {"metrics": metrics, "warnings": warnings}
