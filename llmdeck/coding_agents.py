"""Coding agents on the Compare page: Claude Code, OpenCode, Kilo Code, Pi and oh-my-pi do a task with a recipe.

An agent runs commands without asking, and anyone who may use the dashboard can start one. So each run gets a
container of its own, which is thrown away afterwards:

- no network at all (`--network none`): not the internet, not this machine, not the dashboard;
- nothing of the host: no mounts, no Docker socket, none of the hub's environment, a read-only image;
- an unprivileged user without capabilities, with limits on memory, CPU, processes and time.

The only way out is stdin/stdout of `sandbox/runner.mjs`, which hands over the agent's requests to its model. The
hub sends them to the engine of the chosen recipe and nowhere else. What comes out of the container is written by
a program that cannot be trusted, so every line is checked here.
"""

import asyncio
import codecs
import hashlib
import json
import logging
import os
import re
import secrets
import time
from pathlib import Path
from typing import Any, AsyncIterator, Optional

import httpx
from fastapi.responses import Response, StreamingResponse

from . import config, messages_api
from .docker import run as run_command
from .gateway import Gateway
from .recipes import CONTEXT_FLAGS, flag_value

log = logging.getLogger(__name__)

SANDBOX = Path(__file__).parent / "sandbox"
# id: (name, npm package in the Dockerfile)
AGENTS = {
    "claude": ("Claude Code", "@anthropic-ai/claude-code"),
    "opencode": ("OpenCode", "opencode-ai"),
    "kilo": ("Kilo Code", "@kilocode/cli"),
    "pi": ("Pi", "@earendil-works/pi-coding-agent"),
    "omp": ("oh-my-pi", "@oh-my-pi/pi-coding-agent"),
}
IMAGE = "llmdeck-coding-agents"
MAX_RUNS = 3  # at once: one comparison
MAX_CALLS = 8  # requests one agent may have open
MAX_LINE = 16 * 1024 * 1024  # one message from the container; a request carries the whole conversation
MAX_PAGE = 5_000_000
QUEUE = 8  # messages waiting for the browser; bounds what a flood from the container can take up
MEMORY = "4g"  # its files count as well: they are in memory
MAX_CPUS = 4
DEFAULT_CONTEXT = 128_000
BEAT_S = 1.0  # a sign of life for the browser, and how a closed connection is noticed
# What the page sets for all agents alike, in place of each agent's own choice.
OPTIONS = ("temperature", "max_tokens", "reasoning_effort", "chat_template_kwargs")
# What an agent may ask of the engine. Everything else is dropped.
REQUEST_FIELDS = ("messages", "tools", "tool_choice", "parallel_tool_calls", "stream", "stop", "temperature", "top_p",
                  "max_tokens", "max_completion_tokens", "reasoning_effort")
ANSI = re.compile(r"\x1b\[[\d;?]*[a-zA-Z]")


def dockerfile() -> str:
    return (SANDBOX / "Dockerfile").read_text()


def image_tag() -> str:
    """Changes with the Dockerfile, so an LLMDeck update with other agent versions asks for a new image."""
    return f"{IMAGE}:{hashlib.sha256(dockerfile().encode()).hexdigest()[:12]}"


def versions() -> dict[str, str]:
    text = dockerfile()
    return {agent: re.search(rf"\s{re.escape(package)}@(\S+)", text).group(1)  # type: ignore[union-attr]
            for agent, (_, package) in AGENTS.items()}


def sandbox_argv(docker: str, name: str, image: str, cpus: int) -> list[str]:
    """The `docker run` of one agent. A fixed list: nothing a user or an agent sends gets in here."""
    tmpfs = "rw,exec,nosuid,nodev,size=1g,mode=1777"
    return [docker, "run", "--rm", "--interactive", "--init", "--name", name, "--label", "llmdeck.coding-agent=1",
            "--pull", "never", "--network", "none", "--read-only", "--tmpfs", f"/work:{tmpfs}", "--tmpfs", f"/tmp:{tmpfs}",
            "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000",
            "--memory", MEMORY, "--memory-swap", MEMORY, "--cpus", str(cpus), "--pids-limit", "512",
            "--log-driver", "none",  # its output is ours to read, not to fill the disk with
            "--workdir", "/work", image,
            "node", "--input-type=module", "--eval", (SANDBOX / "runner.mjs").read_text()]


def _safe_content(content: Any) -> Any:
    """Text and embedded images only. Engines fetch images and videos given by address, which would be a way
    out of the sandbox: into the network of the machine the model runs on."""
    if not isinstance(content, list):
        return content if isinstance(content, str) else None
    return [p for p in content if isinstance(p, dict) and (
        (p.get("type") == "text" and isinstance(p.get("text"), str)) or
        (p.get("type") == "image_url" and isinstance(p.get("image_url"), dict)
         and str(p["image_url"].get("url")).startswith("data:")))]


def safe_request(asked: dict, options: dict, model: str) -> tuple[dict, bool]:
    """(what the engine is asked, whether this is the agent at work). Small questions on the side, such as for a
    title, come without tools: they keep their own settings and are not shown."""
    out = {k: asked[k] for k in REQUEST_FIELDS if asked.get(k) is not None}
    out["messages"] = [{**{k: m[k] for k in ("role", "name", "tool_calls", "tool_call_id", "reasoning_content") if k in m},
                        "content": _safe_content(m.get("content"))} for m in asked["messages"]]
    main = bool(out.get("tools"))
    if main:
        for name in ("temperature", "top_p", "max_tokens", "max_completion_tokens", "reasoning_effort"):
            out.pop(name, None)
        out.update(options)
    if out.get("stream"):
        out["stream_options"] = {"include_usage": True}
    out["model"] = model
    return out, main


async def context_of(recipe: dict, endpoint: str, served: str) -> int:
    """How many tokens fit, so that an agent shortens its conversation in time: as the engine says, else as the
    recipe sets it."""
    async def ask(url: str) -> dict:
        try:
            r = await client.get(url)
            data = r.json() if r.status_code == 200 else {}
            return data if isinstance(data, dict) else {}
        except (httpx.HTTPError, ValueError):
            return {}

    async with httpx.AsyncClient(timeout=3.0) as client:
        models = [m for m in (await ask(f"{endpoint}/models")).get("data") or [] if isinstance(m, dict)]
        model = next((m for m in models if m.get("id") == served), models[0] if models else {})
        found = model.get("max_model_len")
        if not found:  # llama.cpp: for each slot, which -c is shared among
            props = await ask(f"{endpoint.removesuffix('/v1')}/props")
            found = (props.get("default_generation_settings") or {}).get("n_ctx")
    if not found:
        found = flag_value(f"{recipe.get('command') or ''}\n{recipe.get('args') or ''}", CONTEXT_FLAGS)
    try:
        return int(found) if int(found) > 0 else DEFAULT_CONTEXT
    except (TypeError, ValueError):
        return DEFAULT_CONTEXT


class Run:
    """One agent at work, and what is open for it."""

    def __init__(self, recipe: dict, model: str, options: dict):
        self.recipe, self.model, self.options = recipe, model, options
        self.name = f"llmdeck-agent-{secrets.token_hex(6)}"
        self.events: asyncio.Queue[dict] = asyncio.Queue(QUEUE)
        self.proc: Optional[asyncio.subprocess.Process] = None
        self.reader: Optional[asyncio.Task] = None
        self.calls: dict[int, asyncio.Task] = {}
        self.writing = asyncio.Lock()
        self.problem = ""  # what the engine last refused
        self.saved = False  # a page

    async def tell(self, message: dict) -> None:
        assert self.proc and self.proc.stdin
        async with self.writing:
            try:
                self.proc.stdin.write(json.dumps(message).encode() + b"\n")
                await self.proc.stdin.drain()
            except (ConnectionError, RuntimeError):
                pass  # the container has ended; its reader says so


class CodingAgents:
    def __init__(self, gateway: Gateway, docker: str = config.DOCKER_BIN):
        self.gateway = gateway
        self.docker = docker
        self.runs: set[Run] = set()
        self._ending: set[asyncio.Task] = set()
        self._build: Optional[asyncio.Task] = None
        self._build_line = ""
        self._build_error = ""

    # ---- the image -------------------------------------------------------------------------

    @property
    def installing(self) -> bool:
        return self._build is not None and not self._build.done()

    async def state(self) -> dict[str, Any]:
        """What the page needs to know: whether agents can run, else why not."""
        info = await run_command([self.docker, "info", "--format", "{{.NCPU}}"], timeout=15)
        # A daemon that is down still lets the client exit with 0 in some versions, but then knows no CPUs.
        docker = info.ok and info.stdout.strip().isdigit() and int(info.stdout) > 0
        installed = docker and (await run_command([self.docker, "image", "inspect", image_tag()], timeout=15)).ok
        numbers = versions()
        return {"docker": docker, "installed": installed, "installing": self.installing,
                "progress": self._build_line if self.installing else "", "error": self._build_error,
                "agents": [{"id": k, "name": name, "version": numbers[k]} for k, (name, _) in AGENTS.items()]}

    def install(self) -> None:
        if not self.installing:
            self._build_line, self._build_error = "", ""
            self._build = asyncio.create_task(self._install())

    async def _install(self) -> None:
        tag, proc, last = image_tag(), None, []
        try:
            proc = await asyncio.create_subprocess_exec(
                self.docker, "build", "--pull", "--tag", tag, "-", stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, limit=1024 * 1024,
                env={**os.environ, "BUILDKIT_PROGRESS": "plain"})
            assert proc.stdin and proc.stdout
            proc.stdin.write(dockerfile().encode())  # no build context: nothing of the host gets into the image
            proc.stdin.close()
            async for line in proc.stdout:
                if text := ANSI.sub("", line.decode(errors="replace")).strip():
                    self._build_line = text[:300]
                    last = [*last, text[:300]][-8:]
            if await proc.wait() != 0:
                self._build_error = "\n".join(last) or "docker build failed"
                return
            await self._forget_old_images(tag)
        except (OSError, ValueError) as e:
            self._build_error = str(e)
        finally:
            if proc and proc.returncode is None:
                proc.kill()

    async def _forget_old_images(self, tag: str) -> None:
        listed = await run_command([self.docker, "image", "ls", IMAGE, "--format", "{{.Repository}}:{{.Tag}}"])
        for old in listed.stdout.split():
            if old.startswith(f"{IMAGE}:") and old != tag:
                await run_command([self.docker, "image", "rm", old])

    # ---- a run -----------------------------------------------------------------------------

    @property
    def full(self) -> bool:
        return len(self.runs) >= MAX_RUNS

    async def run(self, recipe: dict, endpoint: str, model: str, agent: str, prompt: str,
                  options: dict) -> AsyncIterator[str]:
        """Runs the agent and yields one JSON event per line:
        `{call, main}` the agent asks the model; `{id, sse}` the raw answer to that call, piece by piece;
        `{page}` its web page as saved; at the end `{done}` or `{error}`. Closing the iterator stops everything."""
        if self.full:
            yield json.dumps({"error": "Too many coding agents are running already"}) + "\n"
            return
        run = Run(recipe, model, {k: options[k] for k in OPTIONS if options.get(k) is not None})
        self.runs.add(run)
        self.gateway.hold(recipe["id"])  # also between two calls the model must stay
        name = AGENTS[agent][0]
        try:
            deadline = time.monotonic() + config.AGENT_TIMEOUT
            cpus = await run_command([self.docker, "info", "--format", "{{.NCPU}}"], timeout=15)
            count = int(cpus.stdout) if cpus.stdout.strip().isdigit() else 1
            run.proc = await asyncio.create_subprocess_exec(
                *sandbox_argv(self.docker, run.name, image_tag(), max(1, min(MAX_CPUS, count))),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                limit=MAX_LINE)
            context = await context_of(recipe, endpoint, model)
            await run.tell({"agent": agent, "prompt": prompt, "model": model, "context": context})
            run.reader = asyncio.create_task(self._read(run, name))
            while True:
                left = deadline - time.monotonic()
                if left <= 0:
                    yield json.dumps({"error": f"{name} was stopped after {config.AGENT_TIMEOUT / 60:g} minutes "
                                               "(DGXM_AGENT_TIMEOUT)"}) + "\n"
                    return
                try:
                    event = await asyncio.wait_for(run.events.get(), min(BEAT_S, left))
                except asyncio.TimeoutError:
                    yield "\n"
                    continue
                yield json.dumps(event) + "\n"
                if "done" in event or "error" in event:
                    return
        except OSError as e:
            yield json.dumps({"error": f"Docker could not be started: {e}"}) + "\n"
        finally:
            # A task of its own: when the browser has gone, everything awaited here is cancelled at once.
            ending = asyncio.create_task(self._end(run))
            self._ending.add(ending)
            ending.add_done_callback(self._ending.discard)
            await asyncio.shield(ending)

    async def _end(self, run: Run) -> None:
        """Nothing of a run may stay behind, however it ended."""
        try:
            tasks = [t for t in (run.reader, *run.calls.values()) if t]
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            if run.proc:
                if run.proc.stdin:
                    run.proc.stdin.close()  # the runner ends with it, also if the container is only starting
                if run.proc.returncode is None:
                    await run_command([self.docker, "rm", "--force", run.name], timeout=60)
                    try:
                        await asyncio.wait_for(run.proc.wait(), 10)
                    except asyncio.TimeoutError:
                        run.proc.kill()
                        await run_command([self.docker, "rm", "--force", run.name], timeout=60)
        except Exception:
            log.exception("could not clean up the coding agent %s", run.name)
        finally:
            self.gateway.release(run.recipe["id"])
            self.runs.discard(run)

    async def close(self) -> None:
        if self._build:
            self._build.cancel()
        await asyncio.gather(*(self._end(run) for run in list(self.runs)), *self._ending, return_exceptions=True)

    async def _read(self, run: Run, name: str) -> None:
        """Reads what the container says until it ends."""
        assert run.proc and run.proc.stdout and run.proc.stderr
        try:
            while line := await run.proc.stdout.readline():
                try:
                    message = json.loads(line)
                except (ValueError, RecursionError):
                    continue
                if not isinstance(message, dict):
                    continue
                if isinstance(page := message.get("page"), str) and len(page) <= MAX_PAGE:
                    run.saved = True
                    await run.events.put({"page": page})
                elif isinstance(call := message.get("ask"), int) and call not in run.calls:
                    if len(run.calls) >= MAX_CALLS:
                        await self._refuse(run, call, 429, "Too many requests at once")
                        continue
                    task = asyncio.create_task(self._call(run, call, message.get("path"), message.get("body")))
                    run.calls[call] = task
                    task.add_done_callback(lambda _, call=call: run.calls.pop(call, None))
                elif isinstance(call := message.get("drop"), int):
                    if call in run.calls:
                        run.calls[call].cancel()
                elif "exit" in message:
                    if message["exit"] == 0 and (run.saved or not run.problem):
                        return await run.events.put({"done": True})
                    said = ANSI.sub("", str(message.get("said") or ""))[-600:].strip()
                    return await run.events.put({"error": run.problem or f"{name} ended with an error. {said}".strip()})
            stderr = (await run.proc.stderr.read(4000)).decode(errors="replace").strip()
            why = stderr or "It may have run out of memory."
            await run.events.put({"error": f"The sandbox of {name} ended early. {why}"})
        except ValueError:  # a line over MAX_LINE
            await run.events.put({"error": f"{name} sent more than LLMDeck takes in one message"})

    @staticmethod
    async def _refuse(run: Run, call: int, status: int, message: str) -> None:
        await run.tell({"id": call, "status": status, "type": "application/json",
                        "data": json.dumps(messages_api.error(status, message)), "end": True})

    async def _call(self, run: Run, call: int, path: Any, body: Any) -> None:
        """Passes one request of the agent on to the engine, and the answer back to it and to the page."""
        if path not in ("/v1/chat/completions", "/v1/messages"):
            return await self._refuse(run, call, 404, "Not found")
        claude = path == "/v1/messages"
        try:
            asked, main = safe_request(messages_api.to_chat(body) if claude else body, run.options, run.model)
            data = json.dumps(asked).encode()
        except (AttributeError, KeyError, TypeError, ValueError, RecursionError):
            return await self._refuse(run, call, 400, "Not a request LLMDeck can pass on")
        await run.events.put({"call": call, "main": main})
        track = {"client": "compare", "model": run.model, "endpoint": "chat/completions",
                 "stream": bool(asked.get("stream")), "started": time.monotonic()}
        response = await self.gateway.forward(run.recipe, "POST", "chat/completions", "",
                                              {"content-type": "application/json"}, data, track=track)
        if not isinstance(response, StreamingResponse):  # the engine is gone: agents would try again for minutes
            return await run.events.put({"error": _message_of(response)})
        pieces = response.body_iterator
        try:
            if response.status_code >= 400:
                text = b"".join([piece async for piece in pieces]).decode(errors="replace")  # type: ignore[misc]
                run.problem = f"The engine answered {response.status_code}. {text[:600]}"
                if claude:
                    return await self._refuse(run, call, response.status_code, text[:2000])
                return await run.tell({"id": call, "status": response.status_code, "type": "application/json",
                                       "data": text, "end": True})
            run.problem = ""
            reply = messages_api.Reply(f"{run.name[-12:]}{call}", run.model) if claude else None
            kind = "text/event-stream" if reply else response.headers.get("content-type", "application/json")
            await run.tell({"id": call, "status": 200, "type": kind, "data": reply.begin() if reply else ""})
            decode = codecs.getincrementaldecoder("utf-8")(errors="replace").decode
            rest = ""
            async for piece in pieces:
                text = decode(piece)  # type: ignore[arg-type]
                if not text:
                    continue
                if reply:
                    *lines, rest = (rest + text).split("\n")
                    out = "".join(e for line in lines for e in reply.feed(_chunk(line)))
                    if out:
                        await run.tell({"id": call, "data": out})
                else:
                    await run.tell({"id": call, "data": text})
                await run.events.put({"id": call, "sse": text})
            await run.tell({"id": call, "data": "".join(reply.end()) if reply else "", "end": True})
        except httpx.HTTPError as e:
            await run.events.put({"error": f"The connection to the engine broke: {e.__class__.__name__}"})
        finally:
            await pieces.aclose()  # type: ignore[union-attr]


def _chunk(line: str) -> dict:
    """The JSON of one `data:` line of a stream, {} for every other line."""
    if not line.startswith("data:"):
        return {}
    try:
        data = json.loads(line[5:])
    except ValueError:  # "[DONE]"
        return {}
    return data if isinstance(data, dict) else {}


def _message_of(response: Response) -> str:
    try:
        return json.loads(bytes(response.body))["error"]["message"]
    except (ValueError, KeyError, TypeError):
        return f"LLMDeck answered {response.status_code}"
