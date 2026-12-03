"""Live playground: run several prompts against a model endpoint and stream per-prompt token speed.

This is the engine behind the dashboard's "Live" tab. Each prompt is one OpenAI-compatible chat
completion request; the requests run concurrently. While a response streams in, completion tokens
are counted from the SSE `data:` chunks (no tokenizers dependency) and turned into a per-second
rate over a short sliding window. The browser gets one JSON event per update, so it can show the
prompts and their tok/s side by side, with a total like a benchmark capture.

Prompts are never persisted and never logged by the manager; they only travel to the model endpoint
named by the request.
"""

import asyncio
import json
import time
from typing import AsyncIterator, Optional

import httpx

# Bounds so a paste in the browser cannot turn a run into an unbounded fan-out / memory hog.
MAX_PROMPTS = 16
MAX_PROMPT_CHARS = 8000
MAX_TOKENS = 4096
MAX_OUTPUT_CHARS = 20000
MAX_CONCURRENCY = 8
SAMPLE_INTERVAL = 0.25  # seconds between progress events while tokens are arriving

# A token count from the server's `usage` (final chunk) is authoritative; otherwise fall back to
# counting delta text. Splitting on whitespace is close enough for a live speed readout: the final
# count is corrected from `usage` when the engine reports it.
MIN_COMPLETION_WINDOW = 0.2
# Smooth the per-sample rate so short bursts do not make the chart jump from 0 to 50 and back.
TPS_SMOOTHING = 0.35  # weight of the newest sample; older speed keeps 65%


def token_count(text: str) -> int:
    """Approximate delta token count (BPE pieces for words/punctuation, ~4 chars otherwise)."""
    if not text:
        return 0
    pieces = 0
    for word in text.split():
        pieces += 1 + len(word) // 4
    return pieces


def parse_sse(line: str) -> Optional[dict]:
    """One `data:` payload -> dict; None for comments, keepalives, [DONE] and malformed lines."""
    line = line.strip()
    if not line or line.startswith(":") or not line.startswith("data:"):
        return None
    payload = line[5:].strip()
    if payload == "[DONE]":
        return {}
    try:
        data = json.loads(payload)
    except (ValueError, TypeError):
        return None
    return data if isinstance(data, dict) else None


class RunState:
    """Mutable state of one prompt's run, read by the progress task."""

    def __init__(self, index: int, prompt: str):
        self.index = index
        self.prompt = prompt
        self.output: list[str] = []
        self.tokens = 0
        self.tps: Optional[float] = None
        self.usage_tokens: Optional[int] = None
        self.finished = False
        self.error: Optional[str] = None
        self.started: Optional[float] = None
        self.elapsed = 0.0
        self._last_sample = (0.0, 0)
        self.chars = 0
        self.peak_tps: Optional[float] = None

    def add(self, text: str) -> None:
        if not text:
            return
        room = MAX_OUTPUT_CHARS - self.chars
        if room <= 0:
            return
        self.output.append(text[:room])
        self.chars += len(text[:room])
        self.tokens += token_count(text[:room])

    def sample(self, now: float) -> None:
        """Recompute tok/s over the window since the last progress sample, smoothed with an EMA."""
        last_time, last_tokens = self._last_sample
        dt = now - last_time
        if dt >= MIN_COMPLETION_WINDOW:
            rate = max(0, self.tokens - last_tokens) / dt
            self.tps = round(rate if self.tps is None else self.tps + TPS_SMOOTHING * (rate - self.tps), 1)
            if self.tps and (self.peak_tps is None or self.tps > self.peak_tps):
                self.peak_tps = self.tps
            self._last_sample = (now, self.tokens)

    def snapshot(self) -> dict:
        tokens = self.usage_tokens if self.usage_tokens is not None else self.tokens
        return {
            "index": self.index,
            "prompt": self.prompt,
            "output": "".join(self.output),
            "tokens": tokens,
            "tps": self.tps,
            "finished": self.finished,
            "error": self.error,
            "elapsed": round(self.elapsed, 1),
        }


def validate(body: dict) -> tuple[str, str, list[str], int, int]:
    """Check and normalise a playground request; raise ValueError with a user-facing message."""
    endpoint = str(body.get("endpoint") or "").strip()
    if not endpoint.startswith(("http://", "https://")):
        raise ValueError("Pick a running model first (its endpoint must be an http(s) URL)")
    endpoint = endpoint.rstrip("/")
    if "/chat/completions" in endpoint:
        endpoint = endpoint.split("/chat/completions")[0]
    if endpoint.endswith("/v1"):
        pass
    elif endpoint.rstrip("/").endswith("/completions"):
        endpoint = endpoint.rsplit("/completions", 1)[0]
    elif "/v1/" in endpoint:
        endpoint = endpoint.split("/v1/", 1)[0] + "/v1"
    else:
        endpoint = endpoint + "/v1"
    model = str(body.get("model") or "").strip()
    if not model or len(model) > 300 or "\n" in model:
        raise ValueError("The served model name is missing or invalid")
    prompts = body.get("prompts")
    if not isinstance(prompts, list) or not prompts:
        raise ValueError("Add at least one prompt")
    clean = []
    for p in prompts:
        text = str(p).strip()
        if not text:
            raise ValueError("A prompt is empty")
        if len(text) > MAX_PROMPT_CHARS:
            raise ValueError(f"A prompt is longer than {MAX_PROMPT_CHARS} characters")
        clean.append(text)
    if len(clean) > MAX_PROMPTS:
        raise ValueError(f"At most {MAX_PROMPTS} prompts per run")
    try:
        max_tokens = int(body.get("max_tokens", 256))
    except (ValueError, TypeError):
        raise ValueError("max_tokens must be a number")
    if not 1 <= max_tokens <= MAX_TOKENS:
        raise ValueError(f"max_tokens must be between 1 and {MAX_TOKENS}")
    try:
        concurrency = int(body.get("concurrency", MAX_CONCURRENCY))
    except (ValueError, TypeError):
        raise ValueError("concurrency must be a number")
    if not 1 <= concurrency <= MAX_CONCURRENCY:
        raise ValueError(f"concurrency must be between 1 and {MAX_CONCURRENCY}")
    return endpoint, model, clean, max_tokens, concurrency


async def _run_one(client: httpx.AsyncClient, endpoint: str, model: str, prompt: str,
                   max_tokens: int, state: RunState) -> None:
    state.started = time.monotonic()
    try:
        async with client.stream("POST", f"{endpoint}/chat/completions", json={
            "model": model,
            "messages": [{"role": "user", "content": prompt}],
            "max_tokens": max_tokens,
            "stream": True,
            "temperature": 0,
        }, timeout=httpx.Timeout(30.0, read=60.0)) as response:
            if response.status_code >= 400:
                body = (await response.aread()).decode("utf-8", errors="replace")[:300]
                state.error = f"HTTP {response.status_code}: {body}"
                return
            async for line in response.aiter_lines():
                ev = parse_sse(line)
                if ev is None:
                    continue
                if not ev:  # [DONE]
                    break
                usage = ev.get("usage")
                if isinstance(usage, dict):
                    total = usage.get("completion_tokens")
                    if isinstance(total, (int, float)):
                        state.usage_tokens = int(total)
                choices = ev.get("choices")
                if not choices:
                    continue
                delta = choices[0].get("delta") or {}
                text = delta.get("content") or ""
                if not text and isinstance(delta.get("reasoning_content"), str):
                    text = delta["reasoning_content"]
                state.add(text)
    except httpx.HTTPError as e:
        state.error = str(e)[:300]
    except (ValueError, KeyError, TypeError) as e:
        state.error = f"Unexpected response: {str(e)[:200]}"
    finally:
        state.elapsed = time.monotonic() - state.started
        if not state.usage_tokens:
            state.usage_tokens = state.tokens
        # Keep the last observed speed in the final card (like the capture in the screenshot);
        # a failed request has no token speed to show.
        if state.error:
            state.tps = None
        state.finished = True


async def run(body: dict) -> AsyncIterator[str]:
    """SSE generator: progress events *while* running, then a final `done` event.

    The requests run in a producer task; this generator yields each event as soon as it is queued,
    so the browser sees live tok/s instead of a frozen page until the last prompt finishes.
    """
    try:
        endpoint, model, prompts, max_tokens, concurrency = validate(body)
    except ValueError as e:
        yield f"event: error\ndata: {json.dumps({'message': str(e)})}\n\n"
        return
    states = [RunState(i, p) for i, p in enumerate(prompts)]
    queue: asyncio.Queue[Optional[str]] = asyncio.Queue()
    sem = asyncio.Semaphore(min(concurrency, len(states)))

    def emit(event: str, payload: dict) -> None:
        queue.put_nowait(f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n")

    def progress() -> None:
        rows = []
        for s in states:
            s.sample(time.monotonic())
            row = s.snapshot()
            row["elapsed"] = round((time.monotonic() - s.started), 1) if s.started else 0.0
            rows.append(row)
        total_tokens = sum(r["tokens"] for r in rows)
        total_tps = round(sum(r["tps"] or 0 for r in rows), 1)
        emit("progress", {"prompts": rows, "tokens": total_tokens, "total_tps": total_tps,
                          "elapsed": round(time.monotonic() - started, 1)})

    started = time.monotonic()
    client: Optional[httpx.AsyncClient] = None

    async def worker(s: RunState) -> None:
        async with sem:
            await _run_one(client, endpoint, model, s.prompt, max_tokens, s)

    async def produce() -> None:
        nonlocal client
        try:
            client = httpx.AsyncClient()
            tasks = [asyncio.create_task(worker(s)) for s in states]

            async def ticker():
                while True:
                    await asyncio.sleep(SAMPLE_INTERVAL)
                    if all(s.finished for s in states):
                        return
                    progress()

            tick = asyncio.create_task(ticker())
            await asyncio.gather(*tasks)
            tick.cancel()
            await asyncio.gather(tick, return_exceptions=True)
        except Exception as e:  # a failure must reach the browser, not hang the stream
            emit("error", {"message": str(e)[:300]})
        finally:
            if client is not None:
                await client.aclose()
            progress()
            done_rows = []
            for s in states:
                row = s.snapshot()
                row["elapsed"] = round(s.elapsed, 1)
                done_rows.append(row)
            emit("done", {"prompts": done_rows,
                          "tokens": sum(r["tokens"] for r in done_rows),
                          "total_tps": round(sum(s.peak_tps or 0 for s in states), 1),
                          "elapsed": round(time.monotonic() - started, 1)})
            queue.put_nowait(None)  # end of stream

    producer = asyncio.create_task(produce())
    try:
        while True:
            item = await queue.get()
            if item is None:
                break
            yield item
    finally:
        if not producer.done():  # e.g. the browser pressed Stop
            producer.cancel()
            await asyncio.gather(producer, return_exceptions=True)
