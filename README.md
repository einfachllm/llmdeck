# LLMDeck

**One dashboard for every local LLM, on every machine you own.**

[![CI](https://github.com/einfachllm/llmdeck/actions/workflows/ci.yml/badge.svg)](https://github.com/einfachllm/llmdeck/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/einfachllm/llmdeck?sort=semver)](https://github.com/einfachllm/llmdeck/releases)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)

Stop juggling `docker run` scripts, port numbers and model folders across your DGX Spark, your Mac and
that Linux box under the desk. Save each working setup once as a **recipe** for vLLM, SGLang, llama.cpp,
MLX or any other engine. Then start, stop or **switch** models with one click, from any browser on your
network, including your phone.

![A 30-second tour: Console, 8 agents in Live, comparing two benchmarks, Usage and the recipes](docs/screenshots/tour.gif)

## Try it in 30 seconds

```bash
git clone https://github.com/einfachllm/llmdeck.git
cd llmdeck
./install.sh            # macOS: ./install-macos.sh
```

Open `http://<machine>:8090` and log in as `admin` / `admin`; you then choose your own password. Prefer
Docker? See [Run with Docker](#run-with-docker).
→ [Quick start guide](https://einfachllm.github.io/llmdeck/stable/quick-start/)

## Run with Docker

Linux only, and only for Docker recipes (on a Mac, use `./install-macos.sh` with the native MLX or
llama.cpp presets: Docker on macOS cannot use the GPU). The prebuilt image
`ghcr.io/einfachllm/llmdeck` is published for **amd64 and arm64** (e.g. DGX Spark).

```bash
git clone https://github.com/einfachllm/llmdeck.git
cd llmdeck
cp .env.example .env      # edit: port, HF_TOKEN, agent mode, Tailscale, …
docker compose up -d
```

Then open `http://<machine>:8090` and log in as `admin` / `admin`. The container uses host networking,
talks to the host's Docker daemon through `/var/run/docker.sock`, and keeps its database in `./data`.

| What you want | Command |
| --- | --- |
| GPU load and temperatures on NVIDIA hosts | `docker compose -f docker-compose.yml -f docker-compose.nvidia.yml up -d` |
| Tailscale mode (`DGXM_HOST=tailscale`) | `docker compose -f docker-compose.yml -f docker-compose.tailscale.yml up -d` |
| Build the image yourself instead of pulling | `docker compose up -d --build` |
| Upgrade to the newest release | `docker compose pull && docker compose up -d --remove-orphans` |
| Logs | `docker compose logs -f llmdeck` |
| Stop | `docker compose down` |

The overlay files can be combined (`-f docker-compose.yml -f docker-compose.nvidia.yml -f
docker-compose.tailscale.yml`).

**Image tags:** `:latest` is the newest stable release, `:X.Y.Z` a fixed release (e.g. `:0.9.1`) and
`:X.Y` the newest patch of that minor version. To pin one, change `image:` in `docker-compose.yml`, for
example `image: ghcr.io/einfachllm/llmdeck:0.9`.

<details>
<summary>Without Compose: plain <code>docker run</code></summary>

```bash
docker run -d --name llmdeck --restart unless-stopped \
  --network host \
  --env-file .env \
  -e HOME="$HOME" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$PWD/data:/data" \
  -v /etc/localtime:/etc/localtime:ro \
  -v "$HOME:$HOME:ro" \
  ghcr.io/einfachllm/llmdeck:latest
```

`HOME` and the read-only home mount matter: recipe volume paths such as `~/.cache/huggingface` are
resolved by the host's Docker daemon, so `~` must point to your home on the host.
</details>

All settings: [Configuration](https://einfachllm.github.io/llmdeck/stable/configuration/).

## Why you'll like it

- **🔁 Switch models in one click.** **Switch to** stops what's running, frees the memory and starts the
  new model on the same port, so your apps keep the endpoint `http://<host>:<port>/v1`. A preview
  shows what stops and how much memory that frees, and **Undo** switches back.
- **🖥️ All your machines, one screen.** Install the same app on every box, connect them as agents, and
  see memory, GPU load, temperatures and what runs where at a glance.
- **📦 Never hunt for weights again.** A table shows which model is on which machine. Download from
  Hugging Face once, then copy machine to machine over your LAN (SHA-256 checked, resumable). Recipes
  say `{weights}`, so they run on any host without edits.
- **📋 Bring the scripts you already have.** Paste a `docker run`, a start script or a short YAML file
  and get a recipe. No forms to fill in.
- **📈 Know what's happening.** Live tokens/s, running requests, KV-cache use, typical boot time, and
  health findings that explain a failed start in plain words (e.g. *CUDA out of memory*, plus what
  usually helps).
- **🌐 One OpenAI-compatible `/v1` gateway.** Point any app at `http://<hub>:8090/v1` and pick models by
  name across all your machines — `chat/completions`, `responses`, `embeddings` and streaming included.
  Optionally auto-load models on demand and unload them after inactivity.
- **📊 See who uses it and how fast.** The **Console** tab shows live decode and prefill speed, a memory
  map of each machine and the latest requests through `/v1`. The **Usage** tab shows requests, tokens,
  time to first token, busy hours and a per-app breakdown over 24 h, 7 or 30 days, plus what the same
  traffic would cost on a paid API at prices you set. Apps name themselves with an `X-Client` header.
- **⚡ Benchmark & compare in seconds.** Test up to 128 concurrent agents live (Chat or Responses API,
  multi-turn chaining, reasoning effort), save benchmark runs tied to **numbered recipe versions**, and
  compare changes side by side with diffs and one-click restore.

## Works with your engines

| Engine | Runs as | Good for |
| --- | --- | --- |
| **vLLM** | Docker | High-throughput serving on NVIDIA GPUs (e.g. DGX Spark) |
| **SGLang** | Docker | Fast serving with structured output and speculative decoding |
| **llama.cpp** | Docker or native | GGUF models, CPUs and smaller GPUs |
| **MLX** | Native | Macs with Apple silicon |
| **TensorFold** *(experimental)* | Docker | Trying TensorFold builds side by side |
| **Anything else** | Docker or native | Any image or binary, via the *Custom* preset |

All built-in engines serve an OpenAI-compatible API, so your apps don't care which one is running.

## See it

| Console: live speed, memory and the latest requests | Usage: tokens, speed and cost by model and client |
|---|---|
| ![Console](docs/screenshots/console-light.png) | ![Usage](docs/screenshots/usage-light.png) |

| Live playground: 4-col grid, Responses API & chaining | Saved benchmarks, comparison & recipe history |
|---|---|
| ![Live playground](docs/screenshots/live-playground-light.png) | ![Benchmarks and recipe history](docs/screenshots/benchmarks-light.png) |

| Hosts graph with live metrics | Weights on every host |
|---|---|
| ![Hosts](docs/screenshots/hosts-light.png) | ![Weights](docs/screenshots/weights-light.png) |

<details>
<summary>More screenshots</summary>

| Add a recipe: paste YAML or a script | Recipe editor with command preview |
|---|---|
| ![Add a recipe](docs/screenshots/add-recipe-light.png) | ![Recipe editor](docs/screenshots/recipe-editor-light.png) |

| Recipes: host memory and the model library | Schedules & timeline |
|---|---|
| ![Recipes](docs/screenshots/recipes-light.png) | ![Schedules](docs/screenshots/schedules-light.png) |

The **🙈 Blur** toggle hides host names and IPs, which is handy for screen shares.
</details>

## Made for setups like these

- **A DGX Spark plus a Mac Studio:** vLLM on the Spark, MLX on the Mac, one dashboard for both.
- **Agents that need a model:** run tools such as a [Hermes Agent](examples/hermes-agent/) Telegram
  gateway as recipes too. They keep running when you switch models.
- **Small disks:** copy a model to a machine only when it's needed there, and see what each machine holds.
- **Quiet nights:** schedules stop models in the evening and start them again in the morning.
- **Client machines:** add each one over Tailscale and roll out updated recipes from one place.

Ready-to-paste recipes: [examples/recipes](examples/recipes/).

## More features

Schedules with a timeline · Docker image pulls across hosts · pinned recipes, saved views and list
view with bulk actions · users and roles (admin / member) · activity log · dark and light themes ·
keyboard shortcuts · installable on your phone's home screen · a JSON API for everything (`/docs`)
· Prometheus metrics.

## Security in one paragraph

Anyone who can log in or holds an agent token can run any container on your machines, so keep the
manager on a trusted network. [Tailscale](https://einfachllm.github.io/llmdeck/stable/several-machines/)
is the recommended setup. The first login (`admin` / `admin`) asks for your own password, agent tokens are long and random,
and logins are rate-limited. Details: [Security & users](https://einfachllm.github.io/llmdeck/stable/security/)
and [SECURITY.md](SECURITY.md).

## Documentation

📖 **[einfachllm.github.io/llmdeck](https://einfachllm.github.io/llmdeck/)**

[Quick start](https://einfachllm.github.io/llmdeck/stable/quick-start/) ·
[Recipes](https://einfachllm.github.io/llmdeck/stable/recipes/) ·
[Live playground](https://einfachllm.github.io/llmdeck/stable/live/) ·
[OpenAI gateway](https://einfachllm.github.io/llmdeck/stable/gateway/) ·
[Benchmarks & history](https://einfachllm.github.io/llmdeck/stable/benchmarks/) ·
[Weights](https://einfachllm.github.io/llmdeck/stable/weights/) ·
[Several machines](https://einfachllm.github.io/llmdeck/stable/several-machines/) ·
[Schedules](https://einfachllm.github.io/llmdeck/stable/schedules/) ·
[Health findings](https://einfachllm.github.io/llmdeck/stable/health/) ·
[Configuration](https://einfachllm.github.io/llmdeck/stable/configuration/)

## What's new in 0.9.1

The Recipes page has **one section per model**: every setup that serves the same weights side by side,
smallest first. An old saved filter no longer hides the page, and two gateway fixes: a client that
disconnects mid-answer no longer leaves its model "busy" for good, and overlapping autoload switches on
one machine no longer expose a model that is still stopping.

## What's new in 0.9.0

A **Console** tab (the new start page) with live decode/prefill speed, time to first token, a memory
map per machine and the latest `/v1` requests; a **Usage** tab with requests, tokens by model and by
client, speed, and an optional "same on a paid API" cost in total and per client; a **magazine-style
Recipes page** whose catalog shows the example recipes you have not added yet (a fresh install starts
with every example model in its library), and **Start** that fetches missing weights; and a new dark
theme.

**Upgrade notes:** the initial login is now `admin` / `admin` (you set your own password at the first
login), the Images tab and the import's script check (`POST /api/recipes/import/check`) are gone, and
after updating do one hard reload (Ctrl+Shift+R) - from now on the browser picks up new app files by
itself. Full history: [CHANGELOG.md](CHANGELOG.md).

## Releases

Every release is on the [Releases page](https://github.com/einfachllm/llmdeck/releases) with its
changelog, a Python wheel and sdist, and Docker images `ghcr.io/einfachllm/llmdeck:X.Y.Z` / `:X.Y`.

**Making a release (maintainers):**

1. Move the `## [Unreleased]` entries in [CHANGELOG.md](CHANGELOG.md) to a new
   `## [X.Y.Z] - YYYY-MM-DD` section and set `__version__ = "X.Y.Z"` in `llmdeck/__init__.py`.
   Merge this into `main`.
2. Tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`. The
   [release workflow](.github/workflows/release.yml) checks that the tag matches `__version__`, runs lint
   and tests, publishes the `:X.Y.Z` and `:X.Y` images (amd64 + arm64) and creates the GitHub Release.
   Tags like `vX.Y.Z-rc.1` become pre-releases and do not move `:X.Y`.
3. Move `:latest`: *Actions → Docker latest → Run workflow* on `main`
   ([docker.yml](.github/workflows/docker.yml)). Until then, `docker compose pull` still gets the
   previous release.

Details (screenshots, pre-releases): [CONTRIBUTING.md](CONTRIBUTING.md#releases-maintainers).

## Contributing

Issues, ideas and pull requests are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md). If the manager saves you time, a ⭐ helps others find it.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
