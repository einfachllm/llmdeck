"""Pydantic request schemas for the LLMDeck REST API."""

import re
from typing import Any, Literal, Optional

from pydantic import BaseModel, Field, field_validator, model_validator

from . import auth
from .db import normalize_tags
from .recipes import CARD_COLORS, FRAMEWORKS, KINDS, RUNTIMES, split_args, uses_host_network
from .scheduler import ACTIONS, parse_time, validate_cron

NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]*$")


class RecipeIn(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    description: str = ""
    host_id: Optional[int] = None  # None = this machine
    runtime: str = "docker"
    framework: str = "vllm"
    image: str = ""
    model: str = ""
    container_name: str = ""
    host_port: int = Field(ge=1, le=65535)
    container_port: int = Field(ge=1, le=65535)
    command: str = ""
    args: str = ""
    env: str = ""
    volumes: str = ""
    docker_args: str = ""
    gpus: str = "all"
    health_path: str = "/health"
    est_memory_gb: Optional[float] = Field(default=None, ge=0)
    tags: list[str] = []
    color: str = ""
    pinned: bool = False
    kind: str = "model"
    weights_id: Optional[int] = None  # the primary registered weights entry; its path fills {weights}
    weights_ids: Optional[list[int]] = None  # all selected entries, ordered; the rest fill {weights:Name}

    @model_validator(mode="after")
    def normalize_weights(self):
        # weights_ids is canonical; keep weights_id (the primary) in sync. Older callers send only
        # weights_id. An explicit empty list clears the selection.
        if self.weights_ids is None:
            self.weights_ids = [self.weights_id] if self.weights_id else []
        ids, seen = [], set()
        for x in self.weights_ids:
            if x and x not in seen:
                seen.add(x)
                ids.append(x)
        self.weights_ids = ids
        self.weights_id = ids[0] if ids else None
        return self

    @field_validator("kind")
    @classmethod
    def known_kind(cls, v: str) -> str:
        v = v.strip().lower()
        if v not in KINDS:
            raise ValueError(f"kind must be one of {', '.join(KINDS)}")
        return v

    @field_validator("color")
    @classmethod
    def known_color(cls, v: str) -> str:
        v = v.strip().lower()
        if v not in CARD_COLORS:
            raise ValueError(f"color must be one of {', '.join(c for c in CARD_COLORS if c)} or empty")
        return v

    @field_validator("tags", mode="before")
    @classmethod
    def clean_tags(cls, v):
        return normalize_tags(v)

    @field_validator("name", "image", "model", "container_name", "gpus", "health_path")
    @classmethod
    def strip(cls, v: str) -> str:
        return v.strip()

    @field_validator("framework")
    @classmethod
    def known_framework(cls, v: str) -> str:
        if v not in FRAMEWORKS:
            raise ValueError(f"framework must be one of {', '.join(FRAMEWORKS)}")
        return v

    @model_validator(mode="after")
    def check_runtime(self):
        if self.runtime not in RUNTIMES:
            raise ValueError(f"runtime must be one of {', '.join(RUNTIMES)}")
        if FRAMEWORKS[self.framework]["runtime"] != self.runtime:
            # A preset names the runtime its engine is usually run in, not the only one it can run in:
            # TensorFold also arrives as a container image (its own starter recipe). Crossing over that
            # way is fine when the recipe brings what the container needs itself, because the preset
            # describes the native binary. The other way stays refused - a Docker engine run natively
            # needs an installation on the host that no preset can describe.
            if not (self.runtime == "docker" and self.image.strip() and self.command.strip()):
                # (an image and a command of its own mean the preset's native ones are not needed)
                raise ValueError(f"framework '{self.framework}' is not a {RUNTIMES[self.runtime]} framework")
        if self.runtime == "docker" and not self.image:
            raise ValueError("image is required for Docker recipes")
        if self.runtime == "process":
            if not self.command.strip():
                raise ValueError("command is required for native-process recipes")
            # The server listens on the host directly: one port, and the docker-only fields are unused.
            self.container_port = self.host_port
        return self

    @model_validator(mode="after")
    def derive_container_name(self):
        if not self.container_name:
            self.container_name = re.sub(r"[^a-zA-Z0-9_.-]+", "-", self.name).strip("-._").lower() or "model"
        if not NAME_RE.match(self.container_name):
            raise ValueError("container_name may only contain letters, digits, '_', '.', '-'")
        if self.health_path and not self.health_path.startswith("/"):
            self.health_path = "/" + self.health_path
        try:
            host_network = uses_host_network(split_args(self.docker_args))
        except ValueError:
            raise ValueError("Extra docker flags: unbalanced quotes")
        if host_network:
            # The server listens on the host directly, so there is only one port.
            self.container_port = self.host_port
        return self


class ImportIn(BaseModel):
    text: str = Field(min_length=1, max_length=200_000)


class HealthMuteIn(BaseModel):
    key: str = Field(min_length=1, max_length=200)
    hours: float = Field(default=24, gt=0, le=24 * 30)


class SettingsIn(BaseModel):
    schedules_paused: bool


class ScheduleIn(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    action: str
    recipe_id: Optional[int] = None
    cron: Optional[str] = None
    run_at: Optional[str] = None
    enabled: bool = True
    host_id: Optional[int] = None  # stop_all / free_memory: one host, or None for all hosts

    @model_validator(mode="after")
    def check(self):
        if self.action not in ACTIONS:
            raise ValueError(f"action must be one of {', '.join(ACTIONS)}")
        if ACTIONS[self.action]["needs_recipe"]:
            if self.recipe_id is None:
                raise ValueError("this action needs a recipe")
        else:
            self.recipe_id = None
        if ACTIONS[self.action]["needs_recipe"]:
            self.host_id = None  # the recipe's host is used
        self.cron = (self.cron or "").strip() or None
        self.run_at = (self.run_at or "").strip() or None
        if bool(self.cron) == bool(self.run_at):
            raise ValueError("set exactly one of cron or run_at")
        if self.cron:
            validate_cron(self.cron)
        else:
            try:
                parse_time(self.run_at)
            except ValueError:
                raise ValueError("run_at must be an ISO date-time, e.g. 2026-10-25T22:00")
        return self


class WeightIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    source: str = Field(default="", max_length=300)
    # host id -> path of these weights on that host; an empty path removes the host.
    locations: dict[int, str] = {}

    @model_validator(mode="after")
    def check(self):
        self.name, self.source = self.name.strip(), self.source.strip()
        if not self.name:
            raise ValueError("name is required")
        for path in self.locations.values():
            if ":" in path or "\n" in path:
                raise ValueError("a path may not contain ':' or line breaks (it becomes a docker volume)")
        return self


class AdoptIn(BaseModel):
    recipe_ids: list[int] = Field(min_length=1)
    name: str = Field(default="", max_length=120)


class QuickIn(BaseModel):
    """A recipe made from an existing recipe's (or a preset's) settings and other weights."""
    host_id: Optional[int] = None
    base_recipe_id: Optional[int] = None   # copy this recipe's engine settings ...
    framework: str = ""                    # ... or start from this preset
    weights_id: Optional[int] = None       # the model: registered weights,
    path: str = Field(default="", max_length=1000)   # a folder / .gguf on the host (registered on save),
    model: str = Field(default="", max_length=300)   # or a Hugging Face id
    name: str = Field(default="", max_length=100)
    context: Optional[int] = Field(default=None, ge=256, le=10_000_000)
    port: Optional[int] = Field(default=None, ge=1, le=65535)
    save: bool = True                      # False: only return the draft and its command

    @model_validator(mode="after")
    def check(self):
        self.path, self.model, self.name = self.path.strip(), self.model.strip(), self.name.strip()
        if sum(bool(x) for x in (self.weights_id, self.path, self.model)) != 1:
            raise ValueError("pick the model: registered weights, a path on the host or a Hugging Face id")
        if ":" in self.path or "\n" in self.path:
            raise ValueError("a path may not contain ':' or line breaks (it becomes a docker volume)")
        if not self.base_recipe_id and self.framework not in FRAMEWORKS:
            raise ValueError("pick the settings: an existing recipe or an engine preset")
        return self


class RestartJobIn(BaseModel):
    recipe_ids: list[int] = Field(min_length=1, max_length=200)
    title: str = Field(default="", max_length=120)


class PullJobIn(BaseModel):
    image: str = Field(min_length=1, max_length=300)
    host_ids: list[int] = Field(min_length=1, max_length=100)


class DownloadJobIn(BaseModel):
    repo: str = Field(min_length=1, max_length=200)   # Hugging Face model id, e.g. Qwen/Qwen3-8B
    name: str = Field(default="", max_length=128)     # folder in each host's model dir; default: the repo name
    host_ids: list[int] = Field(min_length=1, max_length=100)
    weight_id: Optional[int] = None                   # register the paths on this entry (default: by name)
    once: bool = True                                 # download on the first host only, copy to the others


class CopyJobIn(BaseModel):
    weight_id: int
    host_ids: list[int] = Field(min_length=1, max_length=100)


class CopyIn(BaseModel):
    host_ids: list[int] = Field(min_length=1)


class WeightPathIn(BaseModel):
    path: str = Field(default="", max_length=1000)


class JoinIn(BaseModel):
    """An agent asking to be added (DGXM_HUB_URL on that machine)."""
    name: str = Field(min_length=1, max_length=60)
    url: str = Field(min_length=1, max_length=300)
    token: str = Field(min_length=32, max_length=300)
    version: str = Field(default="", max_length=40)
    info: dict[str, Any] = {}

    @model_validator(mode="after")
    def check(self):
        self.name, self.url = self.name.strip(), self.url.strip().rstrip("/")
        if not re.match(r"^[A-Za-z0-9][\w.-]*$", self.name):
            raise ValueError("name may only contain letters, digits, '_', '.', '-'")
        if not re.match(r"^https?://[A-Za-z0-9.\-\[\]:]+$", self.url):
            raise ValueError("url must be http(s)://host:port")
        self.info = {k: str(v)[:100] for k, v in list(self.info.items())[:10]}
        return self


class JoinApproveIn(BaseModel):
    name: str = Field(default="", max_length=60)   # list it under another name than the agent's own


class HostIn(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    url: str = ""     # empty for this machine; e.g. http://mac-studio.local:8090 for an agent
    token: str = ""   # agent token; empty on update = keep the stored one

    @model_validator(mode="after")
    def check(self):
        self.name, self.url, self.token = self.name.strip(), self.url.strip().rstrip("/"), self.token.strip()
        if self.url and not re.match(r"^https?://[^\s/]+(:\d+)?(/.*)?$", self.url):
            raise ValueError("url must look like http://hostname:8090")
        return self


class BenchmarkIn(BaseModel):
    prompt: str = Field(min_length=1, max_length=8000)
    agents: int = Field(default=8, ge=1, le=128)
    max_tokens: int = Field(default=256, ge=1, le=32768)
    warmup: bool = True
    note: str = Field(default="", max_length=300)
    api: Literal["auto", "chat", "responses"] = "auto"
    reasoning_effort: Optional[Literal["", "off", "low", "medium", "high"]] = None


class AgentRunIn(BaseModel):
    agent: Literal["claude", "opencode", "kilo", "pi", "omp"]
    prompt: str = Field(min_length=1, max_length=21000)  # a comparison's prompt and where to save the page
    options: dict[str, Any] = {}  # what all agents run with, see coding_agents.OPTIONS


class ComparisonTestIn(BaseModel):
    title: str = Field(max_length=200)
    passed: bool
    problem: str = Field(default="", max_length=500)


class ComparisonEntryIn(BaseModel):
    recipe_id: int
    version: Optional[int] = None  # the recipe version that ran (X-Recipe-Version of the answer)
    name: str = Field(default="", max_length=200)
    note: str = Field(default="", max_length=200)
    reasoning: str = Field(default="", max_length=20)
    agent: Literal["", "claude", "opencode", "kilo", "pi", "omp"] = ""  # the coding agent that did the task
    agent_version: str = Field(default="", max_length=40)
    calls: Optional[int] = Field(default=None, ge=0)  # how often the agent asked the model
    status: Literal["finished", "failed", "skipped", "stopped"]
    error: str = Field(default="", max_length=500)
    tps: Optional[float] = Field(default=None, ge=0)
    ttft: Optional[float] = Field(default=None, ge=0)  # seconds, as are the next two
    elapsed: Optional[float] = Field(default=None, ge=0)
    load_seconds: Optional[float] = Field(default=None, ge=0)
    tokens: Optional[int] = Field(default=None, ge=0)
    estimated: bool = False
    tests: list[ComparisonTestIn] = Field(default=[], max_length=50)


class ComparisonIn(BaseModel):
    task: str = Field(default="", max_length=200)
    prompt: str = Field(min_length=1, max_length=20000)
    temperature: Optional[float] = None
    max_tokens: Optional[int] = Field(default=None, ge=1)
    order: Literal["turns", "together"] = "turns"
    entries: list[ComparisonEntryIn] = Field(min_length=1, max_length=4)


class NoteIn(BaseModel):
    note: str = Field(default="", max_length=300)


class LoginIn(BaseModel):
    username: str = Field(max_length=200)
    password: str = Field(max_length=1000)
    remember: bool = False  # "Stay logged in": a cookie for 30 days instead of until the browser closes


class PasswordChangeIn(BaseModel):
    current_password: str = Field(max_length=1000)
    new_password: str = Field(max_length=1000)


class UserIn(BaseModel):
    username: str = Field(max_length=64)
    password: str = Field(max_length=1000)
    role: str = "member"

    @field_validator("username")
    @classmethod
    def valid_name(cls, v: str) -> str:
        v = v.strip()
        if problem := auth.username_problem(v):
            raise ValueError(f"User name {problem}")
        return v

    @field_validator("role")
    @classmethod
    def known_role(cls, v: str) -> str:
        if v not in auth.ROLES:
            raise ValueError(f"Role must be one of {', '.join(auth.ROLES)}")
        return v


class UserUpdateIn(BaseModel):
    role: Optional[str] = None
    password: Optional[str] = Field(default=None, max_length=1000)  # None/"" = keep

    @field_validator("role")
    @classmethod
    def known_role(cls, v: Optional[str]) -> Optional[str]:
        if v is not None and v not in auth.ROLES:
            raise ValueError(f"Role must be one of {', '.join(auth.ROLES)}")
        return v
