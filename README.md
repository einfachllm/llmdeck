# Local LLM Manager

**One dashboard for every local LLM, on every machine you own.**

[![CI](https://github.com/einfachllm/local-llm-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/einfachllm/local-llm-manager/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/einfachllm/local-llm-manager?sort=semver)](https://github.com/einfachllm/local-llm-manager/releases)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)

Stop juggling `docker run` scripts, port numbers and model folders across your DGX Spark, your Mac and
that Linux box under the desk. Save each working setup once as a **recipe** for vLLM, SGLang, llama.cpp,
MLX or any other engine. Then start, stop or **switch** models with one click, from any browser on your
network, including your phone.

![Recipes dashboard, dark theme](docs/screenshots/recipes-dark.png)

## Try it in 30 seconds

```bash
git clone https://github.com/einfachllm/local-llm-manager.git
cd local-llm-manager
./install.sh            # macOS: ./install-macos.sh. Prints your first password.
```

Open `http://<machine>:8090` and log in as `admin`. Prefer Docker? Run
`cp .env.example .env`, set a password, then `docker compose up -d`.
→ [Quick start guide](https://einfachllm.github.io/local-llm-manager/stable/quick-start/)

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
- **⚡ Benchmark in seconds.** The live playground sends one prompt to up to 128 concurrent agents and
  shows tok/s, TTFT and prefill speed per agent in real time.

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

| Live playground: tok/s per agent | Weights on every host |
|---|---|
| ![Live playground](docs/screenshots/live-playground-dark.png) | ![Weights](docs/screenshots/weights-dark.png) |

| Hosts graph with live metrics | Add a recipe: paste YAML or a script |
|---|---|
| ![Hosts](docs/screenshots/hosts-dark.png) | ![Add a recipe](docs/screenshots/add-recipe-dark.png) |

<details>
<summary>More screenshots</summary>

| Recipe editor with command preview | Schedules & timeline |
|---|---|
| ![Recipe editor](docs/screenshots/recipe-editor-dark.png) | ![Schedules](docs/screenshots/schedules-dark.png) |

![Light theme, recipes dashboard](docs/screenshots/recipes-light.png)

Screenshots are taken with the **🙈 Blur** toggle on, which hides host names and IPs for screen shares.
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
manager on a trusted network. [Tailscale](https://einfachllm.github.io/local-llm-manager/stable/several-machines/)
is the recommended setup. The installers generate strong passwords and tokens, weak ones are refused,
and logins are rate-limited. Details: [Security & users](https://einfachllm.github.io/local-llm-manager/dev/security/)
and [SECURITY.md](SECURITY.md).

## Documentation

📖 **[einfachllm.github.io/local-llm-manager](https://einfachllm.github.io/local-llm-manager/)**

[Quick start](https://einfachllm.github.io/local-llm-manager/stable/quick-start/) ·
[Recipes](https://einfachllm.github.io/local-llm-manager/stable/recipes/) ·
[Weights](https://einfachllm.github.io/local-llm-manager/stable/weights/) ·
[Several machines](https://einfachllm.github.io/local-llm-manager/stable/several-machines/) ·
[Schedules](https://einfachllm.github.io/local-llm-manager/dev/schedules/) ·
[Health findings](https://einfachllm.github.io/local-llm-manager/stable/health/) ·
[Configuration](https://einfachllm.github.io/local-llm-manager/stable/configuration/)

## What's new in 0.6.0

Live playground with per-agent tok/s · a real login page with admin and member roles · missing images
pull in the background with live progress. Full history: [CHANGELOG.md](CHANGELOG.md).

## Contributing

Issues, ideas and pull requests are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md). If the manager saves you time, a ⭐ helps others find it.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
