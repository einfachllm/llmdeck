"""Gateway usage: request rows, token parsing, summaries and the /api/usage endpoints."""

from datetime import datetime, timedelta

import pytest
from test_gateway import engine  # noqa: F401  (fixture)

from llmdeck import usage


def test_client_name_prefers_header_then_user_then_agent():
    assert usage.client_name({"X-Client": "notes-app"}, {"user": "bob"}) == "notes-app"
    assert usage.client_name({"x-title": "Editor"}, None) == "Editor"
    assert usage.client_name({}, {"user": " bob "}) == "bob"
    assert usage.client_name({"User-Agent": "OpenAI/Python 1.2"}, {}) == "OpenAI"
    assert usage.client_name({}, {}) == "unknown"
    assert len(usage.client_name({"X-Client": "x" * 200}, {})) == usage.MAX_CLIENT_LEN


def test_parse_usage_reads_chat_and_responses_shapes():
    chat = '{"usage":{"prompt_tokens":12,"completion_tokens":34,"prompt_tokens_details":{"cached_tokens":5}}}'
    assert usage.parse_usage(chat) == {"prompt_tokens": 12, "output_tokens": 34, "cached_tokens": 5}
    resp = '{"usage": {"input_tokens": 7, "output_tokens": 9}}'
    assert usage.parse_usage(resp) == {"prompt_tokens": 7, "output_tokens": 9}
    assert usage.parse_usage('{"choices":[]}') == {}


def test_meter_times_first_byte_and_estimates_a_stream():
    t = iter([1.25, 2.0])
    m = usage.Meter(started=1.0, clock=lambda: next(t))
    m.feed(b'data: {"choices":[{"delta":{"content":"a"}}]}\n\ndata: {"choices":[{"del')
    m.feed(b'ta":{"content":"b"}}]}\n\ndata: [DONE]\n\n')
    out = m.result(streamed=True)
    assert out["ttft_ms"] == 250 and out["total_ms"] == 1000
    assert out["output_tokens"] == 2 and out["estimated"] is True


def test_meter_uses_reported_usage_over_the_estimate():
    t = iter([1.1, 1.5])
    m = usage.Meter(started=1.0, clock=lambda: next(t))
    m.feed(b'data: {"choices":[{"delta":{"content":"a"}}]}\n\n'
           b'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":40}}\n\n')
    out = m.result(streamed=True)
    assert out["output_tokens"] == 40 and out["prompt_tokens"] == 3 and out["estimated"] is False


def _row(now, minutes_ago, **kw):
    base = {"ts": (now - timedelta(minutes=minutes_ago)).isoformat(timespec="seconds"), "client": "app",
            "model": "m1", "status": 200, "prompt_tokens": 100, "output_tokens": 50, "cached_tokens": 0,
            "ttft_ms": 200, "total_ms": 900, "estimated": 0, "waited_load": 0}
    base.update(kw)
    return base


def test_summarize_kpis_series_and_clients():
    now = datetime(2026, 3, 4, 15, 30).astimezone()
    rows = [_row(now, 10), _row(now, 70, model="m2", output_tokens=150, client="bot"),
            _row(now, 5, status=502, output_tokens=None)]
    p = {"price_in": 1.0, "price_out": 2.0, "price_cached": 0.0}
    s = usage.summarize(rows, "24h", now, p, previous=[_row(now, 2000)])
    k = s["kpis"]
    assert k["requests"] == 3 and k["errors"] == 1 and k["output_tokens"] == 200
    assert k["success"] == pytest.approx(66.7)
    assert s["previous"]["requests"] == 1
    assert [x["model"] for x in s["series"]] == ["m2", "m1"]
    assert len(s["requests_series"]) == 24 and sum(s["requests_series"]) == 3
    assert sum(map(sum, s["heat"])) == 3
    assert sum(s["ttft_hist"]["counts"]) == 2
    bot, app = s["clients"]
    assert bot["client"] == "bot" and bot["share"] == 75.0
    assert app["requests"] == 2 and app["error_rate"] == 50.0
    assert s["prices_set"] is True


def test_cost_prices_cached_tokens_separately():
    p = {"price_in": 2.0, "price_out": 10.0, "price_cached": 0.5}
    row = {"prompt_tokens": 1_000_000, "cached_tokens": 400_000, "output_tokens": 100_000}
    assert usage.cost(row, p) == pytest.approx(0.6 * 2 + 0.4 * 0.5 + 0.1 * 10)


def test_gateway_records_requests(client, engine):  # noqa: F811
    r = client.post("/v1/chat/completions", headers={"X-Client": "tester"},
                    json={"model": "qwen3-8b", "messages": [], "stream": True})
    assert r.status_code == 200
    client.post("/v1/chat/completions", json={"model": "nope", "messages": []})
    live = client.get("/api/usage/live").json()
    by_status = {x["status"]: x for x in live["recent"]}
    ok = by_status[200]
    assert ok["client"] == "tester" and ok["model"] == "qwen3-8b" and ok["stream"]
    assert ok["output_tokens"] == 1 and ok["estimated"] is True and ok["ttft_ms"] is not None
    assert by_status[404]["model"] == "nope"
    assert live["today"]["requests"] == 2 and live["today"]["errors"] == 1
    summary = client.get("/api/usage?range=24h").json()
    assert summary["kpis"]["requests"] == 2
    assert [c["client"] for c in summary["clients"]][0] == "tester"


def test_usage_range_is_validated(client):
    assert client.get("/api/usage?range=1y").status_code == 422
    for rng in ("24h", "7d", "30d"):
        body = client.get(f"/api/usage?range={rng}").json()
        assert body["kpis"]["requests"] == 0 and body["clients"] == []


def test_prices_round_trip(client):
    assert client.get("/api/usage/prices").json() == {"price_in": 0.0, "price_out": 0.0, "price_cached": 0.0}
    r = client.put("/api/usage/prices", json={"price_in": 0.5, "price_out": 1.5})
    assert r.status_code == 200 and r.json()["price_out"] == 1.5
    assert client.put("/api/usage/prices", json={"price_in": -1}).status_code == 422
    assert client.get("/api/usage/live").json()["today"]["prices_set"] is True
