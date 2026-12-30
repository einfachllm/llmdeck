# Changelog

All notable changes to this project are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.10.0] - 2026-12-30

### Added
- **Compare: up to three recipes on the same task.** A new page shows the models side by side while they
  write, tests what came out (small apps, JavaScript functions, any web page) and keeps the results with the
  recipe versions that ran. LLMDeck loads the models one after another; loading and a warm-up request are in
  none of the figures. A run can be recorded as a video.
  See [Compare models](docs/compare.md).
- **Compare coding agents.** Claude Code, OpenCode, Kilo Code, Pi and oh-my-pi can do a comparison's task with a
  recipe as their model. Each runs in a throw-away container without network, host folders or privileges and
  reaches only that model. An admin installs them once on the Compare page; this needs Docker on the hub.
  `DGXM_AGENT_TIMEOUT` limits a run (default 30 minutes).

### Changed
- **Every release moves the Docker image `:latest`.** The *Docker latest* workflow no longer builds `main`;
  it points `:latest` at a released version you enter.
- `LLMDECK_VERSION` in `.env` pins the version Docker Compose runs.

### Documentation
- How to upgrade, go back to an older version and uninstall (README and quick start). The quick start no
  longer mentions a generated password: the first login is `admin` / `admin`.

### Fixed
- **Docker: a fresh install failed and an upgrade stopped at 0.8.0**, because `:latest` had not been moved
  since that release.
- The fonts were missing from a `pip install` of the package.
- **Live and Benchmarks: tok/s of long answers.** Past 20,000 characters the clock stopped while the token
  count went on, so a long answer such as a whole web page showed several times its real speed. Benchmarks
  saved from such answers are too high; run them again before comparing.

## [0.9.2] - 2026-12-14

### Added
- **Pre-start checklist (`GET /api/recipes/{id}/preflight`) and catalog prerequisites.** Catalog and
  magazine example cards show each recipe's setup requirements (`requires:`), and clicking **Start**
  checks missing weights, unset `.env` secrets, local-only Docker images, and native-process recipes
  inside Docker in one dialog (with a **Search hosts for weights…** shortcut).
- **Pre-filled Hugging Face repos for catalog weights.** Catalog recipes can declare `weights_sources:`
  so adding a recipe fills each weight's Hugging Face ID for one-click downloads.
- **Benchmarks: API endpoint and Reasoning selectors.** Choose `Auto`, `Responses (/v1/responses)`, or
  `Chat (/v1/chat/completions)` and reasoning effort (`Default`, `Off`, `Low`, `Medium`, `High`) right in
  the Benchmarks tab; both are saved with each run, restored by **Use**, and flagged in **Compare** when
  two runs differ.
- **Example recipe `qwen38-flash-next-tortoise.yaml`.** Native Tortoise recipe for
  `Qwen3.8-Flash-Next-NVFP4` (MTP-3 + suffix drafting, `fp8` dense/lm-head, 64k context, 4 slots).

### Changed
- **Docker Compose & image.** `~/models` is now mounted read-write on top of `${HOME}:${HOME}:ro`,
  `huggingface_hub` (`hf`) is installed in the Docker image so in-app downloads work in Docker, and fresh
  Docker installs skip seeding native-only (`runtime: process`) recipes.
- **Accurate Live Playground & Benchmark metrics.** Streaming `/chat/completions` now requests
  `stream_options: {"include_usage": true}` for authoritative token counts, `prefill_tps` reports
  aggregate throughput across concurrent agents (consistent with `total_tps`), and Benchmarks'
  `throughput_tps` uses the same decode-window `total_tps` as Live Playground.
- **Example recipe `qwen4-35b-a3b-tortoise.yaml`.** Uses named `{weights:Name}` placeholders for both
  `Qwen4-35B-A3B-NVFP4` and `Qwen4-35B-A3B-Dflash2`, with `--dense-dtype fp8`, `--lm-head-dtype q2bf16`,
  `--hc-dtype fp8`, 270k context, and 8 slots.

### Fixed
- **Benchmarks & Playground: probe `/v1/models` when `--served-model-name` is absent.** Engines like
  Tortoise (`qwen4-engine` / `tortoise`) and MLX now benchmark without needing a `--served-model-name`
  flag; `_served_name()` also checks `command` for TensorFold's `--name`.
- **Installer (`install.sh`).** Include `~/.local/bin` and `~/.cargo/bin` in the systemd unit `PATH` so
  native engines like `tortoise` / `qwen4-engine` and `hf` are found, and fix `./data` ownership if
  Docker ran there previously.
- **Catalog recipe `qwen38-flash-next-tensorfold.yaml`.** Matched `container_port` (`8081`) to
  `host_port` (`8081`) so `--network host` no longer serves on `8888` while health checks probe `8081`.
- **Preflight dialog visibility.** Ensured `[hidden]` overrides `.transfer-once` / `.btn` display rules.

### Documentation
- README: Docker and release sections.
- Updated `examples/recipes/README.md`, `docs/recipes.md`, and `docs/quick-start.md` for Docker mounts,
  two-weight recipes, and the new Tortoise Flash-Next recipe.

## [0.9.1] - 2026-12-14

### Changed
- **Recipes magazine: one section per model.** Recipes that serve the same weights share a section (a
  shared drafter does not count), smallest setup first, and sections are ordered by their smallest setup.
  "The big ones" and the agents section are gone; agents, and agent examples not added yet, show under
  the Agents switch.

### Fixed
- **Recipes: an old saved filter no longer hides the magazine page.** Filters saved by older versions are
  cleared once, and while a filter is on the page says so, with a button that clears it.
- **Gateway: a model no longer stays "busy" for good after a client disconnects mid-answer.** If closing
  the engine connection failed, the request was never counted as finished: the model was never
  idle-unloaded, every autoload switch on its machine was refused with `model_busy`, and the request was
  missing from the Usage tab.
- **Gateway: overlapping autoload switches on one machine.** The first switch to finish no longer lifts
  the protection of models the other switch is still stopping (requests could reach a model mid-stop).

## [0.9.0] - 2026-12-14

### Added
- **Recipes page as a magazine.** A cover with the running model (or the one to start with), a list of
  sections, then the library sorted into them: the same model on several engines side by side, the big
  ones, examples not added yet, agents. Each card shows a memory bar and whether its weights are there.
  Search, filters and grouping fall back to the card grid; card and list views stay under View options.
- **Recipe catalog in the app.** A fresh install starts with every example model in its library (not just
  one), and the examples you don't have appear as cards with **▶ Start** (add and start) / **＋ Add**
  (`GET /api/catalog`, `POST /api/catalog/{file}`). The examples ship inside the package (`llmdeck/seed/`).
- **Start gets missing weights.** When a model's weights are not on its machine, **Start** offers to
  download them from Hugging Face, copy them from a machine that has them, or set the folder, and starts
  the model by itself once they have arrived (`GET /api/recipes/{id}/weights`). A download remembers the
  Hugging Face id on the weights entry.
- **Console tab.** Live decode and prefill speed over all running models (with peaks and a 5-minute
  chart), time to first token, KV-cache and prefix-cache use, a memory map per machine (one cell per GB,
  each model in its colour, bright while it generates), the latest requests through `/v1`, and today's
  totals.
- **Usage tab.** Requests, generated tokens, time to first token (p50/p90), success rate and an
  optional "same on a paid API" cost, compared with the previous period; tokens per hour/day stacked by
  model; a weekday × hour heat map; a TTFT histogram; and a table per client (share of tokens, speed,
  errors, main model). Ranges: 24 h, 7 days, 30 days. Admins set the prices (USD per 1M tokens).
- **Gateway request log.** The `/v1` gateway now stores one row per request (client, model, status,
  token counts from the engine's `usage`, time to first token, total time), never the prompt or the
  answer. Rows follow `DGXM_RETENTION_DAYS`. The client is the `X-Client` or `X-Title` header, else the
  request's `user` field, else the User-Agent. A stream without a usage report is counted as about one
  token per event and marked as estimated. New endpoints: `GET /api/usage`, `GET /api/usage/live`,
  `GET`/`PUT /api/usage/prices`.

### Changed
- **Initial login is `admin` / `admin`** (the dashboard still asks for your own password at the first
  login), and passwords only need **at least 3 characters**. The installers no longer generate a random
  password; `DGXM_PASSWORD` defaults to `admin`, and `DGXM_PASSWORD=` (set but empty) still means no login.
- **Recipes: no separate "Now serving" section.** Running models are cards in the model library, sorted
  first, with their endpoint, live speed and Stop / Restart / Logs on the card. This saves the space the
  wide rows took.
- **Every tab uses the full window width** (up to 2000 px) instead of a 1240 px column.
- **The Images tab is removed.** A recipe's image is still pulled on a host at its first start; the
  `/api/images` endpoints stay.
- **Console is the first tab** and the page the app opens on. Keyboard shortcuts 1–9: Console (1),
  Recipes (2), Usage (3).
- **New dark theme:** graphite with a teal accent, replacing the warm dark palette. The light theme is
  unchanged.

### Removed
- **The import's script check.** No more risk list, **Check** button or "I trust this script" box when
  adding a recipe from a script; `POST /api/recipes/import/check` is gone and `trust` is no longer sent.
  Scripts still run in the restricted bash (see SECURITY.md).
- **The `ux-redesign/` folder** (prototype and notes of the earlier redesign).

### Fixed
- **Importing one plain command no longer runs it.** A single command such as
  `/home/me/.local/bin/server --model-dir ~/models/X --draft-k 3` (or one `docker run ...`) is now split
  as it is: the program is not started on the dashboard's machine just to read it. Before, a program
  given by absolute path really ran during the import, and the import then failed anyway. Scripts with
  variables, several commands or redirects still go through the restricted run. `--model-dir` is now
  recognised as the model argument.
- **Empty Console (and other tabs) after an update.** The browser could keep old scripts from before the
  update and run them against the new page, which stopped the app at start-up. The UI's files are now
  sent with `Cache-Control: no-cache`, so the browser checks for a newer copy on every load.

## [0.8.0] - 2026-12-11

### Added
- **OpenAI-compatible gateway at `/v1`.** One endpoint for every running model on every host: the hub
  routes by the request's `model` and passes the rest through unchanged, streaming included -
  `chat/completions`, `completions`, `responses`, `embeddings` and any other `/v1/...` the engine has.
  `GET /v1/models` lists what runs. `/v1/responses` follow-ups (`previous_response_id`, GET, DELETE) reach
  the engine that holds the response. An optional `DGXM_API_KEY` lets apps log in with a Bearer key
  (only for `/v1`), `DGXM_GATEWAY_AUTOLOAD=1` starts a requested model on demand (never over a model
  that is answering requests), and `DGXM_GATEWAY_IDLE_TIMEOUT` optionally stops auto-loaded models after
  inactivity to free memory.
- **Recipe versions.** Every save that changes how a recipe runs (image, flags, mounts, ports, host,
  weights...) is kept as a numbered version; labels (name, description, tags, color, pin) are not. See the
  changes line by line, add notes, and **restore** an older version as a new one (admins, model stopped).
  Existing recipes get version 1 on upgrade.
- **Saved benchmarks and comparison.** A new **Benchmarks** tab runs one prompt on N concurrent agents
  (after a discarded warm-up request) and keeps throughput, per-agent speed, TTFT avg/p50/p95, prefill
  speed and errors together with the recipe version, host and prompt. Tick two results to compare them:
  percent change per metric, which side is better, warnings for unlike runs, and the recipe settings that
  differ between the two versions.
- **Live playground `/v1/responses`, multi-turn chaining and reasoning effort.** Pick
  `Auto (chat → responses)`, `Responses (/v1/responses)` or `Chat (/v1/chat/completions)` in the Live
  tab (in Auto mode, engines that only serve `/v1/responses` are used automatically). Choose a
  **Reasoning** effort (`Default`, `Off`, `Low`, `Medium`, `High`) to control thinking on reasoning
  models. Turn on **Chain turns** to send each agent's `previous_response_id` on the next run (with
  **Reset session** to clear stored IDs). Cards also display `cached` prompt tokens and the
  `response_id` when reported.
- New example recipe `qwen4-35b-a3b-tortoise.yaml`: Qwen4-35B-A3B-NVFP4 served natively by Tortoise
  (`qwen4-engine`) on DGX Spark (GB10) with 262k context, 4 continuous-batching slots and the OpenAI
  Responses API.

### Changed
- **Modularized hub backend and dashboard frontend.** Split `llmdeck/main.py` into `llmdeck/schemas.py`
  and domain route modules under `llmdeck/routes/`, extracted `llmdeck/manager_inventory.py` and
  `llmdeck/manager_jobs.py` from `llmdeck/manager.py`, and split `llmdeck/static/app.js` into focused
  scripts (`live.js`, `editor.js`, `weights.js`, `copies.js`, `schedules.js`, `admin.js`) with no build
  step required.
- **Wider Live playground grid:** agent cards now lay out in 4 columns on wide screens (2 columns below
  1200 px).

### Fixed
- **Accurate Live playground tok/s:** finished cards now compute tok/s from the engine's reported `usage`
  completion token count when available (instead of the heuristic chunk count), and the streaming
  estimator is tuned to ~5–6 characters per token.
- **Gateway idle auto-unload safety:** idle unload checks the latest start/switch/restart event so it
  only stops models that gateway auto-load itself started last, and detaches the timer before stopping to
  avoid racing with a concurrent autoload switch.

## [0.7.0] - 2026-12-06

### Changed
- **The project is now LLMDeck (`llmdeck`), renamed from *Local LLM Manager*.** Everything that carried
  the old name has a new one:
  - Python package `local_llm_manager` → `llmdeck` (imports, `python -m llmdeck.main`)
  - pip distribution `local-llm-manager` → `llmdeck`, console script `local-llm-manager` → `llmdeck`
  - Docker image `ghcr.io/einfachllm/local-llm-manager` → `ghcr.io/einfachllm/llmdeck`
  - systemd unit `local-llm-manager.service` → `llmdeck.service`, launchd label `com.local-llm-manager`
    → `com.llmdeck`, container name `local-llm-manager` → `llmdeck`
  - Repository and documentation: `github.com/einfachllm/llmdeck` and `einfachllm.github.io/llmdeck`
    (the old repository URL redirects)

  **Upgrading:** rerun `./install.sh` (or `./install-macos.sh`) — it retires the old service and installs
  the new one; `.env`, `data/manager.db`, recipes and running models are untouched. Docker Compose:
  `docker rm -f local-llm-manager` first (the old container is an orphan under the new name), then
  `docker compose pull && docker compose up -d --remove-orphans`. Code that imports the package needs
  `local_llm_manager` → `llmdeck`.
- **Docker Compose follows `:latest` again** (`ghcr.io/einfachllm/llmdeck:latest`) instead of a pinned
  release, so `docker compose pull && docker compose up -d --remove-orphans` upgrades to the newest
  release.
- The opt-in wheel test is now switched on with `LLMDECK_WHEEL_TEST=1` (was `LLM_MANAGER_WHEEL_TEST=1`).

## [0.6.1] - 2026-12-04

### Changed
- **A shorter README.** The README is now a short pitch: what the manager does, one screenshot and a
  three-line quick start on the first screen, then highlights, engines, screenshots and links. The
  reference detail moved to the docs site, which gains two pages: **Schedules** (time zone and DST) and
  **Security & users** (protections, users and roles, monitoring).
- **New screenshots.** All docs screenshots are retaken in the light theme against the current UI
  (Recipes dashboard, Hosts, Weights, Schedules, Add recipe, recipe editor, Live playground); the
  outdated dark ones are removed. The `stable` docs now show these current images.
- **Docker Compose pins the release image** (`ghcr.io/einfachllm/local-llm-manager:0.6.1`) instead of
  following `:latest`, so an upgrade is an explicit, reversible change.
- **Fixed the release CI on Python 3.12:** FastAPI 0.165's native telemetry is disabled on hub and
  agent; when `opentelemetry` was installed it crashed on `logging.getLogger(name, version, …)`.

## [0.6.0] - 2026-12-04

### Added
- **Live playground tab.** Enter one prompt, choose up to 128 agents and run them all at once against a
  running model's OpenAI-compatible endpoint. Each agent gets a card with live tok/s, TTFT, prefill
  tokens, output (and optional separate thinking), with a capture-style summary and a Stop button.
  Prompts are not stored. The hub derives the endpoint from the recipe; a caller may also name an
  explicit endpoint, but only at a local/private address (public addresses are refused), so the hub
  cannot be used as an open proxy. The dashboard documents it on a new **Live playground** page.
- **Users, roles and a login page.** The browser's login popup is gone: the dashboard has its own login
  page (works on phones too) and a session cookie, with 👤 in the sidebar to change your password or log
  out. Admins manage people under **Users**; **members** see everything and start, stop, restart and
  switch models, but cannot edit anything. The activity log says who started or stopped a model
  (`user:alice`). `DGXM_USER` / `DGXM_PASSWORD` become the first admin, so existing logins keep working;
  scripts can keep using HTTP Basic auth.
- **Initial passwords must be replaced.** The password from `.env`, and passwords an admin sets for
  others, only work for the first login: the login page then asks for your own password, which is the
  only one stored (as a hash) and the only one that works afterwards. "Stay logged in on this device"
  keeps a phone logged in for 30 days; without it the login ends with the browser (at most 12 hours).
- New example recipe `qwen4-35b-a3b-sglang.yaml`: Qwen4-35B-A3B-NVFP4 with the DFlash2 drafter on
  SGLang — fp8 indexer, flashinfer linear-attention prefill/decode, DFLASH block verification, the
  `qwen4` reasoning and tool parsers. Model and drafter are two registered weights entries mounted
  by name (`{weights:Name}`), so each can live in its own folder on every host.

### Changed
- **Pulling a missing image is now a background job before start / switch.** The hub first checks the
  start would be allowed (port, memory, weights), then pulls the image, logs the pull and its result,
  and starts or switches when it is done. The card shows "Pulling image… 40%" from the hub, also after
  a reload; a switch no longer stops the running models before a long pull, and a second Start does not
  pull twice.
- **Muted health findings disappear completely** instead of leaving a dimmed chip and box on the card.

### Fixed
- **Live tok/s readings are accurate estimates.** Speed is estimated tokens divided by the time from
  first to last token, so the pause before `usage` / `[DONE]` no longer shows a bogus 0.6 tok/s on a
  card with 500+ tokens.
  Engines that omit `prompt_tokens` get an estimated prefill count (marked `~`). `max_tokens` accepts
  up to 32768 for large-context engines.
- **Live progress is streamed as it happens** — the page no longer freezes at 0 tok/s until the last
  agent finishes.

## [0.5.1] - 2026-12-03

### Changed
- **A calmer dashboard with plain-language help.**
  - **First run:** a short three-step guide (add a recipe, point it at the model files, start it and
    copy the address) replaces the empty page, and the search/filter toolbar is hidden until there is
    something to search.
  - **Next-step tip:** one tip at a time above the cards, for example "8 recipes need model weights" or
    "nothing is serving yet". Each tip can be dismissed for good with "Got it".
  - **View options:** grouping, sorting, list view, filters and saved views moved behind a "⚙ View
    options" button. It stays open while one of those options is in use, and a dot marks the button.
  - **Pick weights:** a recipe that uses `{weights}` but has none selected shows **⛁ Pick weights**
    (which opens the recipe) instead of a Start button the hub could only refuse.
  - **Section headings:** these say what to do there ("copy an endpoint into any OpenAI-compatible
    app", "▶ Start loads one into memory").

### Security
- **Script import: closed ways around the "I trust this script" check.** A program run by a *quoted*
  absolute path (`"/usr/bin/x"`), named by a variable or `$(...)` (`$T args`), started from a command
  array built from a variable, or run through a nested `bash` (`bash -c '…'`, `bash -p`, `bash file`)
  ran on the hub without any warning, and a write to a quoted target (`>> "$HOME/.bashrc"`) was not
  flagged. All of these are now blocking findings; the example and test starter scripts still import
  without one.
- Script import keeps only a bounded tail of the script's output (a script printing without end could
  fill the hub's memory during the 20 s run) and reads at most 4 MB of its recorded calls.
- `POST /api/join` (no login) answered 500 for a token with non-ASCII characters; tokens are now
  compared as bytes.
- The agent API refuses a `container_name` that is not a plain name: it also names the agent's state
  and log files, so a path in it must never get that far.
- The dashboard's early 401 / 403 / 429 answers carry the same security headers as every other response.

### Fixed
- Live logs: a line redrawn with carriage returns (progress bars) is shown as its latest state instead
  of being cut at the first `\r`, and a line longer than 64 KB no longer ends the stream (Docker logs
  and pulls now read lines up to 1 MB and skip longer ones with a note).
- Live logs of native processes no longer read the whole log for the initial tail, and keep following
  after the 50 MB log rotation (they went silent until the new log outgrew the old one).
- The Docker image's health check probes `/healthz` at `DGXM_HOST` / `DGXM_PORT` (resolving
  `tailscale`): with a non-default port or `DGXM_HOST=tailscale` a healthy container showed as unhealthy.
- An agent asking to join (`DGXM_HUB_URL`) kept retrying only while the hub answered JSON: an HTML page
  at that address (e.g. a proxy's login) ended the join loop for good. It now reports and retries.
- Stopping a native process: when the system refused the signal, the stop either failed with a server
  error (500) or was recorded as done while the process kept running - shown as stopped, still holding
  its memory and port. The manager now signals each process it may, records the stop only once nothing
  is left, and otherwise says which PIDs still run.
- A host can't be removed while stop-all / free-memory schedules still name it (they failed on every
  run afterwards).
- Quick recipe from a `.gguf` whose name is taken: the new weights entry is called `model 2`, not
  `model.gguf 2`.
- **Example recipes that could not start on a real host.** Every file in `examples/recipes/` was imported
  through the API and started for real on a DGX Spark; three needed a fix.
  - `nemotron-3.5-super-vl.yaml`: `color: blue` had lost its indentation and became part of the `volumes`
    block instead of a recipe key, so Docker refused the start with `invalid volume specification`. Its
    drafter in `--speculative-config` also still said `/models/...` while the volume mounts that folder at
    the container root (the mounts moved to `{weights:Name}`, the JSON path did not), and vLLM stopped with
    "Invalid repository ID or local directory specified".
  - `qwen38-tensorfold.yaml`: TensorFold's Dockerfile already sets `tensorfold-native` as its entrypoint,
    so the recipe's command was appended to it and the container exited with
    `tensorfold-native tensorfold-native serve ...`. `--entrypoint ''` clears it.
  - `qwen38-flash-next-fp4-b12x.yaml`: `--allowed-local-media-path` pointed at `/qwen-flash-next`, which
    does not exist in the container (the weights are at `/model`), so local media URLs were rejected.
- Two regression tests cover the classes of bug behind those: every `volumes`/`env` line must be a valid
  Docker argument, and every absolute path in `model:` or `args` must sit inside a mounted folder.

## [0.5.0] - 2026-11-23

### Highlights
- **Studio Hardware Rack UI.** The whole interface adopts the warm-stone / charcoal "hardware rack"
  design: a horizontal segmented rack navigation replaces the sidebar, memory meters read as LED
  segments, the serving model sits in a 2px-framed active bay, and panels are flat 1px-hairline
  surfaces with precision 4–8px corners — no gradients, no drop shadows. Light and dark themes both
  carry the palette (signal orange for actions, LED green strictly for live serving / healthy memory).
- **Guided New Recipe wizard.** "＋ Add recipe" now opens a 3-step setup — Model & Weights → Engine &
  Port → Review & Save — with a weights picker that shows sizes and Fits/Tight badges against free
  memory, engine cards with a Recommended marker, a live endpoint preview, and the generated Docker
  command tucked under an Advanced toggle. "Paste YAML / script instead" still hands over to the
  import dialog and full editor.

### Added
- Vendored Space Grotesk, Inter and JetBrains Mono (latin variable-font subsets, ~90 KB) so the new
  typography works fully offline under the existing `default-src 'self'` CSP.
- Three wizard checks in `ux-redesign/verify-live.cjs` (opens, shows step 1, cancels without saving);
  the suite now runs 40 state-driven checks, all passing against the live manager.
- New example recipe `inkling-2-mini.yaml`: Thinking Machines Inkling 2 Mini (26B MoE, multimodal)
  on a DGX Spark via vLLM nightly — DSpark speculative decoding, reasoning + tool parser, 262k window.

### Changed
- Typography: Space Grotesk for headings and telemetry readouts, Inter for labels, JetBrains Mono for
  endpoints/ports/sizes; numeric readouts are tabular everywhere.
- The mobile hamburger drawer is gone: the rack nav scrolls horizontally and keeps the active module
  in view; no horizontal overflow at 420px.
- Favicon, PWA icons and manifest colours match the rack palette.
- Timeline lanes without a card colour use the theme accent instead of a fixed blue.
- Example `qwen38-tensorfold.yaml` updated to TensorFold 1.2.10's CUDA image: 262k window, 2 streams,
  fp8 KV, model and drafter as two registered entries (`{weights:Name}`), memory estimate and
  Docker IPC/ulimit flags; docs tables follow.

### Fixed
- Library cards no longer force a horizontal scrollbar on narrow screens (`min-width: 0` in the grid).
- Importing a YAML/script from the wizard now opens the full editor with the imported recipe (before,
  the editor only existed when "Add recipe" opened it directly).

## [0.4.0] - 2026-11-16

### Highlights
- **A calmer dashboard.** The UI polish round on top of the 0.3.0 Recipes dashboard: the interface now
  carries its information visually instead of with text, so the same facts read faster and take less room.

### Changed
- **Model cards are neutral:** they no longer tint their background with the recipe's chosen colour; the
  engine's colour marks the card's left border and its pet badge, and library cards glow in the engine
  colour on hover.
- **Minimal library cards:** the status row, fit line and the badge's Docker/native mark are gone; the
  description is one ellipsized line, and boot time, port, tags/served chip and the pin appear on hover or
  keyboard focus. Serving cards are unchanged.
- **Slim idle state:** while a model serves no traffic, the metrics column shows one line
  (💤 idle · 0% KV · 0 tok/s) instead of two dashed sparklines, a scrollbar and empty space; the full
  metrics line and sparkline return with traffic.
- **Switch button reads calmer at rest:** transparent with an accent outline on library cards, solid
  accent on hover and keyboard focus.
- **Details drawer says less:** the "Switch stops … → frees …" hint, the "One model, several engines"
  note, the variants-suffix and the VRAM/boot caveats are gone - the numbers stand on their own.
- **Host chip fits the topbar:** columns size to their content, and the host name and memory line
  ellipsize instead of clipping past the viewport edge; the full readings stay in the tooltip.

### Added
- **Owl logo, favicon and one pet icon per engine** (vLLM, SGLang, TensorFold, llama.cpp, MLX, Custom).

### Fixed
- The topbar no longer overflows horizontally on narrow viewports or with long host names.

## [0.3.0] - 2026-11-16

### Highlights
- **An audit-driven reliability and security release - with a new Recipes dashboard.** A full review of
  the POC (five parallel audits plus verification) turned up one silent data loss, two security gaps and
  a set of promises the code did not keep. This release fixes them, plus the long tail of functional gaps
  the review found - and rebuilds the Recipes tab around the machine's state: what runs, what fits, and
  what a switch costs.
- **Copies and weights are trustworthy:** symlinked folders travel correctly, link targets are checked,
  copies to older agents keep working, moving a model into a folder a running recipe uses is refused, and
  a hub restart no longer orphans a running copy. A recipe can bind several weights entries - a model and
  its drafter as two rows, each mounted by name.
- **Schedules, health and jobs survive restarts:** schedule times are the hub's wall clock everywhere, DST
  transitions are handled, findings keep their history across a restart, and unfinished jobs resume.
- **Runs on any host:** Compose no longer insists on NVIDIA or Tailscale (both are override files), the
  installers are more forgiving, and the published image builds on a Python version CI actually tests.

### Upgrading from 0.2.0
- Upgrade the hub and all agents together. The copy protocol now carries symlinks; a new hub serves an older
  agent ordinary files, so mixed versions keep working - but update both soon.
- Docker Compose: the base file no longer reserves NVIDIA GPUs or mounts Tailscale. Add
  `-f docker-compose.nvidia.yml` for GPU readings in the Hosts graph and/or `-f docker-compose.tailscale.yml`
  for Tailscale mode. `:latest` is moved by hand after each release, so `docker compose pull &&
  docker compose up -d` upgrades again.
- A running recipe's runtime fields (ports, command, args, image, env, volumes, docker flags, GPUs, model,
  weights, framework, runtime) are locked now: stop it first. Name, description, tags, colour and the pin
  stay editable, so the dashboard no longer silently diverges from what runs.
- The import check asks for confirmation on more constructs (`cd`, `eval`, awk pipes, `sort -o`, GNU sed's
  `e`, …). Displayed commands mask `KEY=value` secrets; the values still reach the server.
- On macOS a configuration error (weak password, short token) now stops the service instead of restarting
  it in a loop: fix `.env` and rerun `./install-macos.sh`.
- Schedules now use the hub's IANA zone, so DST is handled; the database is upgraded on the first start -
  back it up if you may want to go back. Recipes that select one weights entry are migrated to the new
  multi-weights list automatically.

### Added

**Recipes, hosts and jobs**
- **A recipe can use several weights entries - a model and its drafter as two rows.** Select more than one
  entry in the recipe editor (or a list under `weights:` in a recipe file): the first fills `{weights}`, every
  other is referenced by name as `{weights:Name}` and mounted wherever the engine reads it. Each entry keeps
  its own per-host path, so the recipe stays portable, and a start checks every selected entry (a missing
  drafter is refused with its name). The `nemotron-3.5-super-vl.yaml` example uses it, as do the dflash and
  SGLang examples; the single parent-folder approach (e.g. `qwen38-tensorfold.yaml`) still works. Existing
  recipes are migrated automatically.
- **LM Studio libraries show up in the Weights tab.** Every host also scans LM Studio's model library
  (`~/.lmstudio/models`, or its older `~/.cache/lm-studio/models`) when it exists: GGUFs appear per file
  (one entry per quantization, ready to mount into a llama.cpp recipe), MLX model folders as folders.
  Model-presence checks cover them, too. Downloads always go into the first `DGXM_MODEL_DIR`, never into
  LM Studio's library; a custom LM Studio models dir can be added to `DGXM_MODEL_DIR` as usual.
- **Health findings:** the hub checks every 15 s for problems and names them where you look anyway - a
  chip on the recipe card (with what happened, the log line that shows why, and what usually helps), on the
  host in the Hosts graph, a ⚠/✖ count on the host chip in the top bar, and an entry in the activity log
  (new **Health** filter). Rules: host unreachable, memory almost full (under 8 % / 3 % free), GPU hot
  (85 / 90 °C), KV cache almost full with requests waiting, a failed start with its cause read from the log
  (CUDA out of memory, KV cache too small, killed, port in use, model not found, gated repo, CUDA error,
  unknown argument) and a start that takes far longer than usual. A condition must hold for a while before
  it becomes a finding and must be gone for a minute before it clears, so readings on a threshold do not
  flap. **Mute 24 h** hides one; `GET /api/health` lists them and `/metrics` has `dgxm_health_findings`.
  Findings only read - nothing is started or stopped. `DGXM_HEALTH_TICK` sets the interval.
- **Recipes by engine:** **Group → Engine** (vLLM, SGLang, TensorFold, llama.cpp, MLX, Custom; Docker and
  native of one engine together, with a 🐳 / ⚙ count) and **Host → Engine**; engine and host filter chips
  with counts next to the tags; one badge colour per engine with a 🐳 / ⚙ mark. Removed: the *Framework*
  sort (Group → Engine replaces it); Host, Group and Sort are chips instead of dropdowns (also the Images
  tab's host filter); the host on each card and the
  engine name on its badge are left out under a heading that already says them.
- **Host meters in the Hosts graph:** memory, GPU load, GPU and CPU temperature as one 0-100 bar each
  (% or °C) with the value beside it, instead of one line of text. Temperatures turn yellow from 85 °C and
  red from 90 °C - the health-finding thresholds - with a tick at 85; memory from 75 / 90 % used. Readings
  a host does not have (e.g. temperatures on a Mac) are left out.
  Hub and agent PCs stand side by side when they fit in one line (each link on its own track above the
  cards); with many agents or a narrow window the hub stays on top as before.
- **GGUF weights as a folder:** a llama.cpp recipe whose weights are a folder (as a Hugging Face download
  is) now starts the model file in it - skipping vision projectors (`mmproj`) and using the first part of a
  split model. A folder with several models is refused with their names instead of a failing start.
- **Jobs survive a hub restart:** pull, download, copy and restart jobs are stored, and unfinished ones are
  picked up again after a restart. A transfer the agent lost in its own restart is started again there
  (copies resume from their `.part` files), and a copy across several hosts continues from where it stopped.
- **Digest-pinned images are recognised:** a recipe that runs `repo@sha256:…` shows as present in the
  Images tab and in copy checks instead of "missing" (`docker image ls --digests`).

**Web UI**
- **Install to the home screen:** a web app manifest with name, colours and icons - on a phone the
  dashboard opens standalone.
- **Hub version and connection state:** the sidebar shows the hub's version, and a badge in the top bar
  appears when the hub stops answering (it disappears when it is back).
- **Activity filter at the source:** the **Health** filter is asked of the hub
  (`GET /api/events?source=health`, a new optional parameter) instead of filtering the last N entries, and
  the tab refreshes while it is open.
- **Content-Security-Policy without inline scripts** (the theme boot moved to `theme.js`), `aria-live`
  toasts and labelled dialogs.

### Changed
- **The Recipes tab is now a dashboard: the machine's state first, then what runs, then the library.**
  A host command strip shows GPU/unified memory as a bar segmented per running model with the free GB in
  plain sight, plus GPU load, temperature, power and the next scheduled run. Running models get a wide
  "Now serving" row with the copyable endpoint and live metrics; stopped models become compact cards that
  state their VRAM footprint (from `est_memory_gb`, or the engine's `--gpu-memory-utilization` /
  `--mem-fraction-static` fraction when unset), median boot time and port. The primary button follows the
  memory math: **Start** when the model fits in free memory, **Switch to** when it must free some first.
- **Switching shows the whole deal before it happens.** The switch preview lists what stops and how much
  memory that frees, the boot estimate, before/after memory bars, and — when the new recipe serves the same
  model on the same port — a green "endpoint unchanged" note, so client apps keep their base URL. Stop,
  switch and delete offer **Undo** in the toast (delete re-creates the recipe; its schedules stay deleted,
  as the confirm says).
- **One toolbar instead of the filter rail.** Search, Models/Agents, status chips with counts, group and
  sort selects, a card/list layout toggle and a Filters popover (host, engine, tags) share one line; the
  250 px rail is gone. Named **saved views** remember a whole filter set. The list view is a dense sortable
  table with multi-select and bulk stop/delete. "Sort: custom" enables drag-to-reorder.
- **Click a card for a detail drawer:** full facts, health findings, live metrics, logs, and the recipe's
  **variants** — other engines serving the same model on the same host (TensorFold's `--name` counts as a
  served name too) — with one-click switching between them. Edit opens the full recipe editor as before.
  Card actions collapse to one primary button plus a ⋯ menu; Delete sits away from Edit and stays disabled
  while running.
- **Recent activity sits under the grid** (last four events, two-line clamp, full text on hover), so cause
  and effect stay on one screen. Keyboard: Enter/Space opens the focused card's drawer, Esc closes drawer,
  menu and popover. All existing tabs, dialogs, shortcuts, blur/theme and multi-host behaviour are unchanged.
  The concept, rendered views and a 36-check live verification script live in `ux-redesign/`.
- **Example recipes are one Qwen3.8 family:** `examples/recipes` keeps the recipes that actually run here.
  The same Qwen3.8-27B-NVFP4 on four engines - vLLM with MTP (`qwen38-mtp`, renamed from `qwen38-27b` and
  still the file a fresh install seeds from), vLLM with the DFlash2 drafter
  (`qwen38-dflash`), SGLang with DFlash2 (`qwen38-sglang`) and native TensorFold (`qwen38-tensorfold`) - all
  on port **8101** with the served name `qwen3.8`, so **Switch to** changes the engine under one endpoint;
  plus Qwen3.8-Flash-Next-FP4 (b12x, vLLM and TensorFold) on a DGX Spark, Nemotron-3.5-Super-VL and the
  Hermes agent. No example mounts a fixed `/home/<user>/models/...` any more: the drafter recipes register
  model and drafter as **two weights entries** mounted by name (`{weights:Qwen3.8-27B-NVFP4}`,
  `{weights:Qwen3.8-27B-DFlash2}`), and `qwen38-tensorfold` mounts one registered parent folder with
  `{weights}` - so importing one on another machine needs no edits.
- **The two example tables stop drifting:** `docs/recipes.md` and `examples/recipes/README.md` list the same
  rows, and `tests/test_examples.py` keeps folder and both tables in step - every file listed exactly once in
  each, every example importing without a warning, no server flag or mount set twice, the family sharing one
  port and served name, and no example naming a user's home directory.
- **Example tests import for real:** every published starter script - `examples/recipes` and
  `examples/hermes-agent` - is now run through the restricted import in the tests and validated against
  the API model (`RecipeIn`), including the undefined-`$ARGS` Hermes starter; YAML drafts are validated
  too. Only benign warnings are allowed.
- **Compose runs on any host; NVIDIA and Tailscale are overrides:** the base `docker-compose.yml` no
  longer reserves NVIDIA devices or mounts Tailscale paths (both broke hosts without them). Use
  `docker compose -f docker-compose.yml -f docker-compose.nvidia.yml up -d` for GPU readings in the
  Hosts graph, and `-f docker-compose.tailscale.yml` for Tailscale mode; README and docs explain both.
- **The Hermes example tracks `:latest` explicitly:** `nousresearch/hermes-agent:latest` with a comment
  to pin a tag for reproducibility (Hermes changes fast).
- **Logs are bounded by default:** Docker recipes get `--log-opt max-size=50m --log-opt max-file=3` (a
  recipe's own `--log-opt` wins). A native log is rotated once it passes 50 MB (copytruncate, so the running
  server is not restarted) and the log view tails it by seeking instead of reading the whole file.
- **One GB everywhere:** host memory readings are decimal GB (1e9), the same unit the Weights tab uses.
- **Placeholders are validated:** a typo such as `{modle}` is refused at start and in the preview - with the
  list of unknown names - instead of being passed to the engine. `{weights}` in a command or argument is
  quoted, so a weights path with a space stays one argument.
- **Schedules see DST transitions:** the hub resolves its IANA zone (`TZ`, then the `/etc/localtime`
  symlink, then `/etc/timezone`; fixed-offset fallback for UTC). A repeated autumn wall time fires once
  for daily/weekly schedules (an hourly schedule keeps its rhythm), and a non-existent spring time like
  02:30 runs at the transition (03:00). Documented in the README and the configuration reference.
- **Schedule times are the hub's everywhere:** the one-time editor renders and sends the hub's wall clock
  (with its offset), the schedule list and the timeline axis are labelled hub time - so times no longer
  drift by the browser/hub difference.
- **Documentation catches up with the UI:** the CPU temperature threshold in Several machines is 90 °C
  (not 95 °C), the Quick start no longer claims imported scripts are never executed (the check executes
  nothing; the import runs them restricted), the toolbar docs list the *Edited* sort, the group options
  (host / engine / host → engine / tag) and the full search fields, and the Blur toggle is documented in
  the left sidebar where it lives.
- **CI checks more of what ships:** ShellCheck covers the uninstallers too; pull requests build the
  Docker image without pushing it; the test run reports coverage (uploaded as an artifact, no
  threshold); and the release workflow smoke-tests the image before publishing, like the manual
  Docker-latest workflow already did.

### Fixed
- **The published examples match their guards again:** an examples rewrite had deleted `qwen38-mtp.yaml`
  (the published copy the packaged seed must match byte for byte) and `qwen38-dflash-docker.sh` (the
  starter script the docker-run importer is tested against) and renamed the Flash-Next file in neither
  doc table. Both files are restored, both tables list `qwen38-flash-next-fp4-b12x.yaml`, and the drafter
  guard test accepts a `{weights:Name}` mount as well - the portable form the multi-weights examples use.
- **A weights entry that is the model folder itself no longer starts a doomed container:** drafter
  recipes (`qwen38-dflash`, `qwen38-sglang`, `qwen38-tensorfold`, `nemotron-3.5-super-vl`) mount one
  registered parent folder and read model and drafter from subfolders of it. Picking the model's own
  entry instead - the one "Search hosts" registers - mounted the weights one level too deep, and the
  engine crashed looking for the model inside itself (SGLang: `Repo id must be in the form …`). The
  start is now refused with that diagnosis and the fix (register the parent folder, e.g. `~/models`,
  and pick it), and importing such a file warns which folder to register when the model folder itself
  is already registered.
- **Compact `docker run` flags are imported, and stay masked:** docker accepts attached short options, but
  the importer only read the separated spellings - `-eSECRET=value`, `-p8080:80` and `-v/path:/mount` were
  kept as opaque extra Docker flags, so the recipe's environment, port and volumes fields missed them and
  the secret showed in the command preview and activity log. They now land in their fields (`-e=KEY=value`
  is understood the way docker understands it), and displayed commands mask an attached `-eKEY=value` too.
- **The installers refuse `sudo`:** run under sudo they installed a root-owned virtualenv and a service
  running as root. Both now stop with the same "run this as your normal user" message as the uninstallers.
- **Pinning a recipe or switching its image tag no longer drops its weights:** those two actions sent the
  recipe without `weights_id`, so the registered weights link was silently set to nothing and every later
  start of a `{weights}` recipe was refused (and a sync spread the loss to the copies). The recipe body now
  carries every field; a guard test keeps it complete.
- **Secrets in the activity log:** an environment line written as `KEY=value` appeared in plain text in the
  command preview, the start message and the activity log. Displayed commands now mask the value
  (`KEY=***`); bare `KEY` passthrough lines are unchanged, and the real value still reaches the server.
- **Script import check:** awk command pipes and `getline`, GNU sed's `e` command, `sort -o`, `eval`, `cd`,
  `source` with a path, `date -s` and `function`-style overrides of the import hook ran without the
  "I trust this script" confirmation because the static check did not flag them. They are now blocking
  findings, and backslash continuations are joined before checking (`curl … \` + `| sh` is one line).
- **Copies lost symlinked subdirectories:** a model folder with a linked subfolder (e.g. `tensors ->
  /data/shards`) copied "ok" while the shards never travelled. Linked directories now travel as links and
  are recreated on the target; a real directory with its own content is never replaced by a link. The
  weights scan also finds model folders that are themselves symlinks (once per real folder).
- **Copy links are validated:** link targets travel relative to their own folder and the copying side
  refuses absolute targets and targets outside the copied folder. Re-copies no longer resolve a link's
  destination into its target (which could replace a real shard with a self-link).
- **Copies to older agents:** the new link manifest broke 0.2.0 targets ("checksum does not match").
  Agents now advertise `copy_links` in their info; the hub serves symlinks as ordinary files to agents
  without it (and when the info cannot be read). New hubs and new agents keep the link layout.
- **A stopped Docker daemon no longer looks like "all models stopped":** `docker ps` failures are an error
  now, recipes show offline with the reason, and switch/stop-all refuse to act on an unknown state instead
  of silently doing nothing.
- **"Switch to" and "stop all" finish the job:** when one stop failed, the remaining models kept running
  and the switch never started. The other models are now stopped regardless, and the error carries the
  full balance (stopped / could not stop, with reasons).
- **Live stats out of the box for SGLang and llama.cpp:** the presets now include `--enable-metrics`
  (SGLang) and `--metrics` (llama.cpp, Docker and native); the SGLang example recipe enables metrics too.
- **Health findings survive a restart:** they were kept in memory only, so an update silently lost them (no
  "resolved" entry, and a host that had just gone offline showed nothing for a minute). Active findings are
  stored now, keep their "since", and resolve with an activity entry when the condition is gone. The
  offline-host rule also hands over from a failed start without a gap.
- **The timeline plans switches correctly:** a "switch" keeps the agents of a host running (it always did)
  but the plan showed them stopped, and a switch onto an *agent* recipe - which the manager refuses - was
  drawn as a run. The plan follows the manager now.
- **A deleted recipe leaves nothing behind:** its state, log, previous log, exit code, stop marker and
  pending start measurement were left on disk, so a later recipe with the same container name inherited an
  old crash and old logs.
- **Copy free-space check and long copies:** a file with the right size but a known-wrong checksum is
  replaced, so the check counts room for both; a full disk now reads as "disk full" instead of a bare
  errno. A copy into a folder a running recipe mounts is refused (stop it first), and a transfer that makes
  no progress for 30 minutes gives up instead of polling forever.
- **The TensorFold example keeps the family's endpoint:** it served `qwen3.8-27b` while the rest of the
  Qwen3.8 family serves `qwen3.8`, so "Switch to" changed the model name clients had to send. It now
  serves `qwen3.8`; the example test checks the served name for native recipes as well.
- **Compose upgrades again:** `docker-compose.yml` pinned `v0.2.0` while the README promised `:latest` and
  an upgrade via `docker compose pull`. Compose now follows `:latest`; the release checklist says to move
  it with the *Docker latest* workflow after tagging.
- **pip installs seed and store data properly:** the wheel ships the seed example inside the package
  (`DGXM_SEED` works without the repository), and the default database path is `./data/manager.db`
  relative to the working directory as documented - not inside site-packages.
- **The Linux installer no longer requires Docker:** `install.sh` only warns when `docker info` fails
  (native-only setups work without Docker) and checks `${DGXM_DOCKER:-docker}`, so Podman users are not
  blocked. Both `install.sh` and `run.sh` now refuse Python < 3.10 with a clear message instead of
  failing later in the code; an existing venv on an older Python is recreated.
- **macOS stops on configuration errors instead of looping:** launchd's `KeepAlive` restarted the manager
  every few seconds when it refused a weak password or short token (exit 78). A generated wrapper now
  leaves a `data/.config-fault` marker on exit 78, and `KeepAlive`'s `PathState` holds the job stopped
  while the marker exists - fix `.env` and rerun `./install-macos.sh`. The installer also stops the
  running agent before rebuilding the venv, verifies the start via `/healthz` (like the Linux installer)
  and prints the log on failure; `uninstall-macos.sh` refuses to run under sudo.
- **The Flash-Next example respects Tailscale mode:** `qwen38-flash-next-fp4.yaml` hardcoded
  `--host 0.0.0.0` with `--network host`, so `DGXM_PUBLISH_IP=tailscale` did not limit its model port.
  It now uses `--host {bind_host}` like the other host-network example.
- **The Docker image builds on a tested Python:** the base image was `python:3.15-slim`, outside the CI
  matrix (3.10-3.13); it is now `python:3.13-slim`, with a comment to bump base and matrix together.
- **The Docker image reports its health:** a `HEALTHCHECK` against `/healthz` (30 s interval, 5 s timeout,
  3 retries) lets `docker ps` and Compose show a sick manager. SECURITY.md now also spells out that the
  Compose container runs as root - with the mounted Docker socket that is root on the host anyway.
- **Pre-release tags no longer move the published docs:** `docs.yml` deployed every `v*` tag as `stable`,
  so an RC like `v0.3.0-rc.1` would have replaced the release docs. Tags with a suffix now skip the
  stable deploy, matching the release workflow's image tags.
- **TensorFold live stats:** recipe cards and the Ports & endpoints table showed "waiting…" for TensorFold
  because its `/metrics` uses `tensorfold:` names. Tokens/s in and out, running / waiting requests, KV cache
  and prefix-cache hits are now read from them; generated tokens of requests still running are counted
  live (TensorFold adds them to its total only when a request ends). The KV-cache health finding now works
  for TensorFold too.
- **Weights tab size for symlinked models:** a Hugging Face download can keep its shards in `tensors/`
  and put a symlink of the published name next to them. `os.stat` follows those links, so the tab added
  the bytes of every shard to its own: a 102 GB model was listed as 204 GB. Each file now counts once,
  the way `du` counts it (`du` reports GiB, the tab GB). The list under "Found on your hosts" and the GB
  of a finished download use the same rule.
- **Copies wrote symlinked shards twice:** the share listed the link and its target as two files, and the
  target machine wrote both as real files - about 100 GB of duplicated weights for a model like that, and
  a free-space check that asked for twice what the copy needed. A link inside a share now travels as a
  link: it is not hashed, not transferred and recreated with `symlink` on the target, so the copy has the
  same layout as the source. Shares and older managers still work together: an old source sends links as
  files (as before), an old target downloads them as files.
- **One model, one row in the Weights tab:** `qwen3.8-27b-nvfp4` could be created next to
  `Qwen3.8-27B-NVFP4` (`UNIQUE` on the column is case-sensitive, and the tab sorts case-insensitively, so
  the two sat side by side), and two rows could point at the *same folder* on a host - the tab then offered
  two downloads and two copies of one thing on disk. Names are now unique whatever the case, a folder that
  another entry already has is refused by name, and paths are stored without the trailing slash that made
  `~/models/x` and `~/models/x/` look like two folders. The parent folder that holds model and drafter (the
  example recipes register `Qwen3.8-Models` / `Nemotron-3.5-Models`) stays its own row: that is a different
  folder, not a second spelling of one. Folders are also compared the way they name the same place, so
  `~/models/x`, `/home/u/models/x` and `~/models/./x` are one row now, and doubled slashes are cleaned up
  on upgrade.

**Web UI**
- **Blur is complete:** it covers the log dialog, the activity log, health findings, the detail dialogs and
  the confirmations/toasts, and masks IPv6 as well as IPv4 and host names - so screenshots and screen
  shares stay clean wherever a name appears.
- **A double click no longer creates two schedules or two transfer jobs:** every dialog disables its submit
  button while the request runs.
- **A slow poll no longer overwrites newer data:** an older answer that arrives late is dropped, so statuses
  do not jump back after an action.
- **Live logs reconnect:** a network blip retries three times with a "reconnecting…" state instead of
  ending the stream, and the end label says whether a container or a native process stopped.
- **The recipe list keeps your focus:** the ⏳ counter during a start updates only its own nodes instead of
  re-rendering every card each second (keyboard shortcuts keep working right after a click too).
- **Smaller fixes:** error toasts show the HTTP status instead of an empty box when the response has no
  body; job progress is escaped before it is shortened; the muted bug icon no longer hides *why* a start
  failed; the logs tooltip says "no logs yet (never started / host offline)"; client-side histories are
  bounded; the job poll pauses in a hidden tab; and dialogs ask before discarding unsaved changes.

### Removed
- **Rows/tiles leftovers:** the layout toggle was removed earlier, but its dead rendering code, CSS and
  README paragraph remained. The dead code and the paragraph are gone. (The dashboard at the end of this
  release brings a layout toggle back - cards plus a dense list view with bulk actions.)
- **Example recipes:** `embeddinggemma-2-llamacpp.yaml`, `sglang-flint.sh` and `sglang-flint-docker.sh`. The
  formats they showed stay documented (compact files and starter scripts); `examples/hermes-agent/` keeps the
  `.sh` samples.

## [0.2.0] - 2026-11-02

### Highlights
- **Recipes across the broad inference engines in one place:** vLLM, SGLang, llama.cpp (Docker or native),
  MLX and TensorFold (experimental) presets, plus any image or binary as *Custom*.
- **Recipes from YAML or a shell script, and between managers:** **＋ Add recipe** is a paste box for a
  compact YAML/JSON recipe or a start script / `docker run` (with an example of each). **Recipe file…**
  exports a recipe - editable, so it can be tweaked as text - to import on another host or another manager
  installation; **⇉ Copy to hosts** rolls it out on one dashboard and keeps the copies in sync.
- **Weights management:** the Weights tab is one table (model × host) that searches every host by itself
  and offers what it finds under **Found on your hosts**. **⬇ Download** from Hugging Face once, then
  **⇉ Copy to other hosts** machine to machine (SHA-256 checked, resumable). Recipes use `{weights}` and
  run on any host without edits.
- **Hosts graph with the important metrics:** the hub and every agent PC as a map with memory, GPU load,
  GPU and CPU temperature, running models and agents and connection encryption; **Ports & endpoints**
  shows live speed, requests and KV-cache use per model.
- **Hub and agents:** start the hub, then connect each agent with its token - added on the hub, or by the
  agent asking to join (`DGXM_HUB_URL`) and you approving matching join codes.

### Upgrading from 0.1.0
- Upgrade the hub and all agents together: the new features need new agents.
- The TensorRT-LLM preset is gone: re-save such recipes once with *Custom* (they keep running until then).
- The database is upgraded on the first start; back it up (`DGXM_DB`) if you may want to go back.

### Added
**Recipes**
- **＋ Add recipe by paste:** a YAML/JSON recipe file (the editor's fields; missing settings come from the
  framework preset) or a starter script / `docker run`, checked for risky lines and run in a restricted
  mode that only records the server command. One-click examples of each under the box; importable
  examples in `examples/recipes` (Qwen3.8, Nemotron-3.5-Super-VL, EmbeddingGemma 2, SGLang Flint, Hermes).
- **Recipe file…** in the editor: copy or download a recipe as compact YAML/JSON, edit it there and
  **Apply to editor** without saving.
- **Agents** (e.g. a Hermes gateway) as their own kind of recipe, apart from models, with their own section
  per host, secret checks and a warning about stray second copies.
- **TensorFold** preset (experimental); models shown as rows or tiles.
- **More filters and grouping:** show All / Models / Agents, and group agents by host or tag like models.

**Several machines**
- **Agent self-registration:** an agent with `DGXM_HUB_URL` asks the hub to be added; approve it by
  comparing the join code.
- **Copy to other hosts:** roll one recipe out to several machines; copies stay in sync with the original
  and can be restarted on all machines at once, in the background.
- **Hosts graph:** the Hosts tab opens with a map of your setup - the hub on top, a line to every agent PC,
  and on each machine its memory, GPU and what runs there: models (🧠, with their port) and agents (🤖),
  with a live status dot; stopped recipes are counted. Line colours show the connection: green for
  Tailscale / HTTPS, yellow for plain HTTP, red dotted for an offline machine. Click a machine to edit or
  remove it, or a recipe to open it. The host table moved behind **Host details & actions**.
- **CPU temperature per host** next to the GPU's (graph, hosts table, top-bar tooltip), yellow from 85 °C
  and red from 95 °C. Reads `coretemp`, `k10temp`, … and the ACPI thermal zones the DGX Spark uses; macOS
  shows none.
- **Ports & endpoints metrics:** each running model's output/input speed, requests and KV-cache use.

**Weights and images**
- **Weights tab** and **weights registry:** one entry per model with its path on each host; recipes use
  `{weights}` and work on any host. Changing a recipe's host makes its model folder follow.
- **Found on your hosts:** the tab searches each host's `DGXM_MODEL_DIR` (several allowed) for model
  folders and `.gguf` files by itself and offers paths, new folders and recipes that mount a folder
  directly, one click each.
- **Download from Hugging Face** on hosts (gated models: `HF_TOKEN` in `.env`) and **pull images** on
  several hosts at once.
- **Copy weights host to host:** download once, then machines copy from each other (snowball-style,
  SHA-256 checked, resumable, free disk space checked first).
- **Missing weights per host:** the editor, the copy dialog and the start check say where a model is missing.
- **Images tab** (experimental): which host has which image, and newer tags to switch to.

**Operations and docs**
- **Activity log controls:** show the last 10, 50, 100 or 300 entries and clear the log.
- **Self-monitoring:** `/healthz` and opt-in Prometheus `/metrics` (`DGXM_METRICS=1`).
- **Log retention:** old activity is pruned after `DGXM_RETENTION_DAYS` (default 90).
- **Documentation site** with Quick start, Recipes (supported engines, adding and moving recipes),
  Weights, Several machines (hub and agents, Hosts tab), How it works and a configuration
  reference. The README leads with the main use cases.

### Changed
- **Left sidebar navigation:** Recipes, Schedules, Activity, Hosts, Images and Weights moved into a left
  menu (a drawer on phones); the top bar shows the section, host status, Blur and Theme.
- **One lock per host:** a slow action on one machine no longer blocks the others.
- **Recipe editor:** command preview beside the form.
- **Model cards:** show the model folder, served model name and endpoint copy button.
- **Clearer status:** **Pulling image…** while a missing image is fetched, own labels for stop / restart /
  switch, and a container killed for lack of memory shows **failed** instead of "stopped".
- **First start:** an empty database gets the **qwen3.8** example (`examples/recipes/qwen38-27b.yaml`) and
  its weights entry. Register or download the weights in the Weights tab before starting it.

### Fixed
- Empty recipe label in the command preview of an existing recipe.
- "KV" stats figure wrapping onto its own line; tab bar too wide on phones.
- Jobs panel losing a running copy after a laptop wakes from sleep; it now also shows jobs from other
  browsers and recently finished ones.
- A copied recipe could be hidden by the host filter, search or a collapsed group; the saved host filter
  now shows correctly in the selector.

## [0.1.0] - 2026-10-26

First public release.

### Features
- **Recipes** for model servers - vLLM, SGLang, TensorRT-LLM, llama.cpp, MLX or any image - as Docker
  containers or native processes (e.g. MLX on a Mac), with presets, a live `docker run` preview,
  placeholders (`{model}`, `{port}`, `{host_port}`, `{name}`, `{bind_host}`), tags, colours and pinning.
- **Import** a starter script or `docker run` command into a recipe: a static safety check first, then a
  restricted run that only records the server command.
- **Start, stop, restart, "switch to"** (stop the others on that machine, free memory, start) and duplicate.
- **Live status, logs and stats:** loading/ready/failed, tokens/s with sparkline, running requests,
  KV-cache usage from the server's `/metrics`, typical start time.
- **Schedules** (weekdays/time, cron, one-shot) with a planned-runs timeline, pause all and run now; the
  hub's time zone is shown.
- **Several machines, one dashboard:** a hub plus agents (Linux, macOS, DGX Spark), per-host ports and
  endpoints, host filter and grouping.
- **Tailscale-only mode:** `DGXM_HOST=tailscale` and `DGXM_PUBLISH_IP=tailscale` keep the dashboard,
  the agent API and the model ports inside your tailnet - also for use from a phone.
- Blur toggle for screenshots and screen shares, dark/light/auto themes, keyboard shortcuts.
- Installers for Linux (systemd) and macOS (launchd), Docker Compose, multi-arch image
  `ghcr.io/einfachllm/local-llm-manager` (amd64 + arm64), `pip install .`. All of them read the settings
  from `.env` in the install folder; the installers create it with a random password, check that the
  service started and print its address (also over Tailscale).

### Security
- HTTP Basic auth with a password policy (at least 12 characters, no well-known passwords, not
  containing the user name) and
  lockout after 10 failed logins in 10 minutes; the installers generate a random password and agent token.
- Agents require a token of at least 32 characters.
- Cross-site requests that change something are rejected (CSRF), host names are checked against DNS
  rebinding when no password is set, and security headers prevent framing.
- The database (it stores agent tokens) is readable by its owner only.
- See [SECURITY.md](https://github.com/einfachllm/llmdeck/blob/main/SECURITY.md) for the threat model and how to report vulnerabilities.

[Unreleased]: https://github.com/einfachllm/llmdeck/compare/v0.10.0...HEAD
[0.10.0]: https://github.com/einfachllm/llmdeck/compare/v0.9.2...v0.10.0
[0.9.2]: https://github.com/einfachllm/llmdeck/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/einfachllm/llmdeck/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/einfachllm/llmdeck/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/einfachllm/llmdeck/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/einfachllm/llmdeck/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/einfachllm/llmdeck/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/einfachllm/llmdeck/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/einfachllm/llmdeck/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/einfachllm/llmdeck/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/einfachllm/llmdeck/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/einfachllm/llmdeck/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/einfachllm/llmdeck/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/einfachllm/llmdeck/releases/tag/v0.1.0
