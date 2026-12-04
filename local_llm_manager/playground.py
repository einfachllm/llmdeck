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
MAX_PROMPTS = 128
MAX_PROMPT_CHARS = 8000
MAX_TOKENS = 32768  # engines with very large contexts (e.g. 8126 in the dashboard) need this
MAX_OUTPUT_CHARS = 20000
# Every agent runs at once; cap the HTTP connection pool instead of throttling requests.
MAX_CONNECTIONS = 256
MAX_SSE_LINE = 1024 * 1024  # cap a single streamed SSE line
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
    """Mutable state of one agent's run, read by the progress task."""

    def __init__(self, index: int, prompt: str):
        self.index = index
        self.prompt = prompt
        self.output: list[str] = []       # normal answer text
        self.reasoning: list[str] = []    # engine "thinking" tokens (reasoning_content), kept separate
        self.tokens = 0
        self._last_token_at: Optional[float] = None  # time the newest token arrived
        self.tps: Optional[float] = None
        self.usage_tokens: Optional[int] = None
        # Engines that stream without a usage chunk never report prompt_tokens. Estimate from the
        # prompt text so prefill still has a number; snapshot marks it as approximate.
        self.prompt_tokens: Optional[int] = token_count(prompt)
        self.prompt_tokens_estimated = True
        self.ttft: Optional[float] = None        # seconds from request start to first output token
        self.first_token_at: Optional[float] = None
        self.finished = False
        self.error: Optional[str] = None
        self.started: Optional[float] = None
        self.elapsed = 0.0
        self._last_sample = (0.0, 0)
        self.chars = 0
        self.peak_tps: Optional[float] = None

    def add(self, text: str, now: float, reasoning: bool = False) -> None:
        if not text:
            return
        if self.first_token_at is None:
            self.first_token_at = now
            self.ttft = round(now - self.started, 3) if self.started is not None else None
        room = MAX_OUTPUT_CHARS - self.chars
        if room <= 0:
            return
        text = text[:room]
        (self.reasoning if reasoning else self.output).append(text)
        self.chars += len(text)
        # tok/s covers both thinking and answer tokens - that is what the engine actually produces.
        self.tokens += token_count(text)
        self._last_token_at = now

    def sample(self, now: float) -> None:
        """Cumulative tok/s: tokens produced so far / time since the first token.

        A rolling window over the last sample would report ~0 once generation pauses at the end,
        which showed as a bogus 0.6 tok/s on a card that had actually produced 500+ tokens in 10 s.
        """
        if self.first_token_at is None or self.tokens <= 1:
            return
        end = self._last_token_at if self._last_token_at is not None else now
        span = end - self.first_token_at
        if span <= 0:
            return
        rate = self.tokens / span
        # EMA toward the cumulative rate: smooth jitter without ever falling to 0 at the end.
        self.tps = round(rate if self.tps is None else self.tps + TPS_SMOOTHING * (rate - self.tps), 1)
        if self.tps and (self.peak_tps is None or self.tps > self.peak_tps):
            self.peak_tps = self.tps

    def finish(self, now: float) -> None:
        """Finalise metrics: speed over the whole generation, not the last (possibly empty) slice."""
        self.elapsed = now - self.started if self.started is not None else 0.0
        if not self.usage_tokens:
            self.usage_tokens = self.tokens
        if self.error:
            self.tps = None
            self.ttft = None
        elif self.tokens:
            # Active generation window: first token to LAST token, not to [DONE]/usage, which arrive
            # afterwards and would drag the rate down (the 0.6 tok/s bug).
            end = self._last_token_at if self._last_token_at is not None else now
            span = max(end - self.first_token_at, 0.05) if self.first_token_at is not None else self.elapsed
            self.tps = round(self.tokens / span, 1)
        else:
            self.tps = 0.0
        self.finished = True

    def snapshot(self) -> dict:
        tokens = self.usage_tokens if self.usage_tokens is not None else self.tokens
        return {
            "index": self.index,
            "prompt": self.prompt,
            "output": "".join(self.output),
            "reasoning": "".join(self.reasoning),
            "tokens": tokens,
            "tps": self.tps,
            "ttft": self.ttft,
            "prompt_tokens": self.prompt_tokens,
            "prompt_estimated": self.prompt_tokens_estimated,
            "finished": self.finished,
            "error": self.error,
            "elapsed": round(self.elapsed, 1),
        }


def validate(body: dict) -> tuple[str, str, list[str], int]:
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
    return endpoint, model, clean, max_tokens


def _handle_event(ev: Optional[dict], state: RunState) -> bool:
    """One parsed SSE event -> False at [DONE], True to keep reading. Never raises on bad chunks."""
    if ev is None:
        return True
    if not ev:  # [DONE]
        return False
    usage = ev.get("usage")
    if isinstance(usage, dict):
        total = usage.get("completion_tokens")
        if isinstance(total, (int, float)):
            state.usage_tokens = int(total)
        prompt_tokens = usage.get("prompt_tokens")
        if isinstance(prompt_tokens, (int, float)):
            state.prompt_tokens = int(prompt_tokens)
            state.prompt_tokens_estimated = False
    choices = ev.get("choices")
    if not choices:
        return True
    try:
        delta = choices[0].get("delta") or {}
    except (AttributeError, IndexError, TypeError):
        return True  # malformed chunk: skip it, do not fail the whole agent
    now = time.monotonic()
    # Stream both fields when present: thinking and answer can arrive in the same chunk.
    content = delta.get("content") if isinstance(delta, dict) else ""
    reasoning = delta.get("reasoning_content") if isinstance(delta, dict) else ""
    if isinstance(reasoning, str) and reasoning:
        state.add(reasoning, now, reasoning=True)
    if isinstance(content, str) and content:
        state.add(content, now)
    return True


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
                raw = b""
                async for chunk in response.aiter_bytes():
                    raw += chunk[:300 - len(raw)]
                    if len(raw) >= 300:
                        break
                state.error = f"HTTP {response.status_code}: " + raw.decode("utf-8", errors="replace")
                return
            # Bound line length ourselves: aiter_lines() would buffer an entire (possibly huge) line.
            buf = b""
            async for chunk in response.aiter_bytes():
                while b"\n" in chunk:
                    part, chunk = chunk.split(b"\n", 1)
                    line = buf + part
                    buf = b""
                    if len(line) > MAX_SSE_LINE:
                        state.error = f"Response line too long (>{MAX_SSE_LINE} bytes)"
                        return
                    if not _handle_event(parse_sse(line.decode("utf-8", errors="replace")), state):
                        return
                if len(buf) + len(chunk) > MAX_SSE_LINE:
                    state.error = f"Response line too long (>{MAX_SSE_LINE} bytes)"
                    return
                buf += chunk
            if buf:
                _handle_event(parse_sse(buf.decode("utf-8", errors="replace")), state)
    except httpx.HTTPError as e:
        state.error = str(e)[:300] or f"{type(e).__name__} while contacting the model"
    except Exception as e:  # malformed chunks must not escape the worker and abort other agents
        state.error = f"Unexpected response: {type(e).__name__}: {str(e)[:200]}"
    finally:
        state.finish(time.monotonic())


def _summary(rows: list[dict], started: float) -> dict:
    """Aggregate counters across agents, including prefill and TTFT."""
    ttfts = [r["ttft"] for r in rows if r.get("ttft") is not None]
    return {
        "tokens": sum(r["tokens"] for r in rows),
        "total_tps": round(sum(r["tps"] or 0 for r in rows), 1),
        "prompt_tokens": sum(r["prompt_tokens"] or 0 for r in rows),
        "prompt_estimated": any(r.get("prompt_estimated") for r in rows),
        # Prefill tok/s = prompt tokens fed in before the first output, per agent; averaged.
        "prefill_tps": round(sum((r["prompt_tokens"] or 0) / r["ttft"] for r in rows
                                 if r.get("ttft")) / len(ttfts), 1) if ttfts else None,
        "ttft": round(sum(ttfts) / len(ttfts), 3) if ttfts else None,
        "elapsed": round(time.monotonic() - started, 1),
    }


async def run(body: dict) -> AsyncIterator[str]:
    """SSE generator: progress events *while* running, then a final `done` event.

    Every agent starts at once (no concurrency throttle); the browser yields each event as soon as
    it is queued, so the cards show live tok/s, prefill and TTFT while tokens arrive.
    """
    try:
        endpoint, model, prompts, max_tokens = validate(body)
    except ValueError as e:
        yield f"event: error\ndata: {json.dumps({'message': str(e)})}\n\n"
        return
    states = [RunState(i, p) for i, p in enumerate(prompts)]
    queue: asyncio.Queue[Optional[str]] = asyncio.Queue()

    def emit(event: str, payload: dict) -> None:
        queue.put_nowait(f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n")

    def progress() -> None:
        rows = []
        for s in states:
            if not s.finished:  # finished metrics are final; sampling again could revive a failed agent
                s.sample(time.monotonic())
            row = s.snapshot()
            row["elapsed"] = (round(s.elapsed, 1) if s.finished
                              else round(time.monotonic() - s.started, 1) if s.started else 0.0)
            rows.append(row)
        emit("progress", {"prompts": rows, **_summary(rows, started)})

    started = time.monotonic()
    client: Optional[httpx.AsyncClient] = None

    async def worker(s: RunState) -> None:
        await _run_one(client, endpoint, model, s.prompt, max_tokens, s)

    async def produce() -> None:
        nonlocal client
        try:
            client = httpx.AsyncClient(limits=httpx.Limits(max_connections=MAX_CONNECTIONS,
                                                          max_keepalive_connections=MAX_CONNECTIONS))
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
            emit("done", {"prompts": done_rows, **_summary(done_rows, started)})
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
