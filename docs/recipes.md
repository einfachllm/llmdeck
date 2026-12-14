# Recipes

Recipes save how to start a model server (vLLM, SGLang, llama.cpp, MLX, TensorFold or any image / native binary) as a Docker container or a native process. You can also import an existing start script, `docker run` command or compact JSON/YAML recipe file, and export any recipe the same way.

## Supported engines

Every recipe names a `framework:`. The preset fills in the image, start command, container port and health
check, so a recipe only writes down what differs from it.

| `framework:` | Engine | Runs as | Default image / command | Good for |
|---|---|---|---|---|
| `vllm` | vLLM | Docker | `nvcr.io/nvidia/vllm:25.11-py3`, `vllm serve` | NVIDIA GPUs, DGX Spark, high throughput |
| `sglang` | SGLang | Docker | `lmsysorg/sglang:spark`, `python3 -m sglang.launch_server` | NVIDIA GPUs, models that ship SGLang support first |
| `llamacpp` | llama.cpp server | Docker | `ghcr.io/ggml-org/llama.cpp:server-cuda` | `.gguf` files, smaller GPUs |
| `llamacpp-native` | llama.cpp server | native process | `llama-server` | `.gguf` on a Mac or without Docker |
| `mlx` | MLX | native process | `mlx_lm.server` | Macs with Apple silicon |
| `tensorfold` | TensorFold *(experimental)* | native process, or Docker when the recipe also sets `runtime: docker` with its own `image:` and `command:` | `tensorfold serve` | trying TensorFold; a starter image that ships the engine |
| `custom` / `process-custom` | anything else | Docker / native process | your image or binary | other servers, agents such as a Hermes gateway |

vLLM, SGLang, llama.cpp and MLX all serve an OpenAI-compatible API at `http://<host>:<port>/v1`, so your
apps don't care which engine runs behind the endpoint. Live stats (tokens/s, requests, KV cache) come from
the server's `/metrics`: on by default in vLLM and TensorFold, and the SGLang and llama.cpp presets turn
them on (`--enable-metrics` / `--metrics`) - keep the flag when you edit the arguments.

## Add a recipe: paste YAML or a shell script

There is no form to fill in. Click **＋ Add recipe** (shortcut `i`) and paste one of:

=== "YAML recipe"

    Only what differs from the engine's defaults - the framework preset fills in the rest:

    ```yaml
    name: qwen3-8b
    framework: vllm          # vllm, sglang, llamacpp, mlx, tensorfold, custom, …
    model: Qwen/Qwen3-8B     # a Hugging Face id - or  weights: <row in the Weights tab>
    port: 8101
    args: --max-model-len 32768 --gpu-memory-utilization 0.8
    ```

=== "Shell script / docker run"

    The start script you already use - a plain `docker run …`, or a script that computes values first:

    ```bash
    #!/usr/bin/env bash
    # Flint served by SGLang      <- the first comment line becomes the description
    docker run -d --gpus all -p 30000:30000 \
      -v ~/.cache/huggingface:/root/.cache/huggingface \
      lmsysorg/sglang:spark \
      python3 -m sglang.launch_server --model-path RecursiveSI/flint --port 30000
    ```

    A single command like this one is read as it is. A longer script runs with bash in a restricted mode
    in which only a fake `docker` (that records the command) and read-only text tools really run; nothing
    checks it first, so paste only scripts you trust. Nothing is started.

![Add a recipe: paste YAML or a shell script](screenshots/add-recipe-light.png)

Under the box, **YAML recipe** and **shell script** insert an example of each to edit. After **Import**
the editor opens with every field filled and the exact `docker run` command beside it; check name, port
and paths, then **Save**. For a variant of a recipe that already works, use **⧉ Duplicate** in its
card's **⋯** menu (or in the detail drawer).

![Recipe editor with the command preview](screenshots/recipe-editor-light.png)

## Move recipes between machines and managers

A recipe is not tied to the machine it was written on:

| You want to… | Do this |
|---|---|
| Run it on **another host of the same dashboard** | Change its **Host** field. With `{weights}` the model folder follows: each host mounts its own path from the [Weights](weights.md) tab. |
| Run it on **several hosts at once** and keep them equal | **⇉ Copy to hosts** in the card's **⋯** menu copies it to the hosts you tick; later changes to the original are offered to all copies, which can be restarted together. See [Several machines](several-machines.md#the-same-recipe-on-several-machines). |
| Take it to **another installation** (a colleague's hub, a test instance) or into Git | In the editor, **Recipe file…** shows the recipe as compact YAML or JSON - **Copy** or **Download** it, and paste it into **＋ Add recipe** on the other manager. |
| Tweak a recipe as text | Edit the YAML in **Recipe file…** and press **Apply to editor**; nothing is saved until you click **Save**. |

The recipe file contains everything the container needs - image, model, ports, arguments, environment
names, volumes and extra Docker flags - but **no secret values**: a bare `HF_TOKEN` line is filled from
the `.env` of the machine that runs it. Use `weights:` instead of fixed paths, and the same file works on
every machine that has the model.

## The Recipes page

The Recipes page reads like a magazine. At the top is a cover: the model that is running, with its
address, live tok/s and Stop / Restart / Logs, or, when nothing runs, the smallest model that fits now
("Start here"). Beside it a short list of sections jumps down the page:

- **One section per model**: every recipe that serves the same weights, whatever the engine or drafter,
  side by side and smallest first, each with a memory bar and one word on its state (**Ready**,
  **⬇ Needs weights**, **Too big**, **Running**). Sections are ordered by their smallest setup.
- **Other models** (one recipe each) and **Examples** you have not added yet.

Agents are not on this page: choose **Agents** above the list to see them as cards.

Searching, filtering or grouping switches to the plain card grid; **View options** also has the card
and list layouts.

## Importable example recipes

**They are already in the app.** A fresh install starts with every example model in its library. The ones
you don't have (yet) appear on the Recipes page as dashed **Example** cards, with **▶ Start** (adds the
recipe and starts it) and **＋ Add**. Press
**Start** on a model whose weights are not on that machine yet and LLMDeck offers to get them: download
from Hugging Face (you enter the model id once; it is remembered), copy from another machine that has them,
or point to the folder. With *Start the model when the weights are there* ticked, it starts by itself once
the files have arrived.

You can also paste them into the manager instead of typing fields: click **＋ Add recipe**, paste a whole file from [`examples/recipes`](https://github.com/einfachllm/llmdeck/tree/main/examples/recipes), review the draft (name, port, paths) and create.

Two formats are accepted:

- **`.yaml` / `.json` - compact recipe files.** The manager's own fields: image, model, ports, `args`, `env`, `volumes`, `docker_args`, command, health path, tags. Missing settings come from the framework preset, so only what differs is written down. `weights:` names a registered Weights-tab entry (its per-host path fills `{weights}`), or a list of entries for a model and its drafter (the first fills `{weights}`, the rest `{weights:Name}`); omit `model:` for the usual `/model` mount, or set it to another path. `host_port:` is the port on the host (`port:` is shorthand for it). `args`, `env`, `volumes` and `docker_args` can be multi-line strings or lists.
- **`.sh` - starter scripts / `docker run` commands.** The manager checks the script, runs it with bash in a restricted mode and turns the captured `docker run` into the same fields.

The current examples:

| File | Engine | What it is |
|---|---|---|
| [`qwen38-mtp.yaml`](https://github.com/einfachllm/llmdeck/blob/main/examples/recipes/qwen38-mtp.yaml) | vLLM | Qwen3.8-27B-NVFP4 with the model's own MTP drafts - the small compact recipe. |
| [`qwen38-dflash.yaml`](https://github.com/einfachllm/llmdeck/blob/main/examples/recipes/qwen38-dflash.yaml) | vLLM | Qwen3.8-27B-NVFP4 with the DFlash2 drafter: speculative decoding, model and drafter from one registered folder. |
| [`qwen38-dflash-docker.sh`](https://github.com/einfachllm/llmdeck/blob/main/examples/recipes/qwen38-dflash-docker.sh) | vLLM | The same recipe as a **starter script**: a plain `docker run`, and the fields the manager reads out of it. |
| [`qwen38-sglang.yaml`](https://github.com/einfachllm/llmdeck/blob/main/examples/recipes/qwen38-sglang.yaml) | SGLang | The same model and drafter on SGLang's official image, **same port** - **Switch to** swaps the engine. |
| [`qwen38-tensorfold.yaml`](https://github.com/einfachllm/llmdeck/blob/main/examples/recipes/qwen38-tensorfold.yaml) | TensorFold | The same model and drafter in TensorFold's CUDA image on a DGX Spark: 262k window, 2 streams, fp8 KV, DFlash2. |
| [`qwen38-flash-next-fp4-b12x.yaml`](https://github.com/einfachllm/llmdeck/blob/main/examples/recipes/qwen38-flash-next-fp4-b12x.yaml) | vLLM | Qwen3.8-Flash-Next-FP4 on an NVIDIA DGX Spark (GB10, SM121): b12x image, tuned flags, caches, tool calling. |
| [`qwen38-flash-next-tensorfold.yaml`](https://github.com/einfachllm/llmdeck/blob/main/examples/recipes/qwen38-flash-next-tensorfold.yaml) | TensorFold | The same Flash-Next weights on TensorFold's Zig engine in MiaAI-Lab's starter image: 262k window, 5 streams, fp8 KV, MTP drafts, image and video in. |
| [`qwen38-flash-next-tortoise.yaml`](https://github.com/einfachllm/llmdeck/blob/main/examples/recipes/qwen38-flash-next-tortoise.yaml) | Custom (native) | Qwen3.8-Flash-Next-NVFP4 served natively by Tortoise (`tortoise`) on DGX Spark (GB10): MTP-3 + suffix drafting, fp8 dense/lm-head, 64k context, 4 slots. |
| [`nemotron-3.5-super-vl.yaml`](https://github.com/einfachllm/llmdeck/blob/main/examples/recipes/nemotron-3.5-super-vl.yaml) | vLLM | Nemotron-3.5-Super-VL with a draft model for speculative decoding; model and drafter as two registered entries, each mounted with `{weights:Name}`. |
| [`inkling-2-mini.yaml`](https://github.com/einfachllm/llmdeck/blob/main/examples/recipes/inkling-2-mini.yaml) | vLLM | Thinking Machines Inkling 2 Mini (26B MoE, multimodal) on a DGX Spark: vLLM nightly, DSpark speculative decoding, reasoning + tool parser, 262k window. |
| [`qwen4-35b-a3b-sglang.yaml`](https://github.com/einfachllm/llmdeck/blob/main/examples/recipes/qwen4-35b-a3b-sglang.yaml) | SGLang | Qwen4-35B-A3B-NVFP4 with the DFlash2 drafter: fp8 indexer, flashinfer linear-attention backends, DFLASH speculative decoding, reasoning + tool parsers. |
| [`qwen4-35b-a3b-tortoise.yaml`](https://github.com/einfachllm/llmdeck/blob/main/examples/recipes/qwen4-35b-a3b-tortoise.yaml) | Custom (native) | Qwen4-35B-A3B-NVFP4 served natively by Tortoise (`qwen4-engine`) on DGX Spark (GB10): 262k context, 4 continuous-batching slots, OpenAI Responses API. |
| [`hermes-agent-docker.yaml`](https://github.com/einfachllm/llmdeck/blob/main/examples/recipes/hermes-agent-docker.yaml) | - | A Hermes Agent gateway as an agent recipe: its own port and data volume, no model or GPU. |

The four Qwen3.8-27B recipes (`qwen38-mtp`, `qwen38-dflash`, `qwen38-sglang`, `qwen38-tensorfold`) are the
same model on three engines (vLLM twice - with MTP and with the DFlash2 drafter): they share port **8101**
and the served name `qwen3.8`, so one endpoint
`http://<host>:8101/v1` keeps working while you switch (`qwen38-dflash-docker.sh` is the second one again,
as a starter script). The vLLM and SGLang recipes mount one registered folder - the folder holding model
and drafter; the TensorFold recipe registers the model and drafter as two entries and mounts each with
`{weights:Name}`. Both keep the two together on every host. The two `qwen38-flash-next-*` recipes are one
model on two engines as well: same weights entry, different image and port.

## Before you start

- **Weights:** compact recipes name a registered entry (`weights:`). Create it in the **Weights** tab with the folder on each host that runs the recipe, or change the name in the file. A main model and its drafter can be **two entries** (`weights:` as a list): the first fills `{weights}`, the others `{weights:Name}`, each mounted where the engine reads it (see `nemotron-3.5-super-vl.yaml`). Alternatively they share one **parent** folder registered once, mounted, with `model:` pointed at the subfolder (see `qwen38-dflash.yaml`) - but registering the model folder itself instead of the parent mounts the weights one level too deep, so the engine looks for the model inside itself and fails; the start is refused with the fix. Starter scripts mount a concrete folder; download the model there, or point the volume at your copy. The **Weights** tab finds model folders under `DGXM_MODEL_DIR` by itself and offers them under "Found on your hosts".
- **Ports:** the port in `host_port:` / `port:` / `--port` becomes the recipe's port. Keep it the **same across models** you want to switch between, and give each `--served-model-name` a stable short name - then **Switch to** changes the model and your agents keep the same endpoint `http://<host>:<port>/v1`.
- **Placeholders:** in a command or its arguments the manager replaces `{model}`, `{port}`, `{host_port}`,
  `{name}`, `{bind_host}` (the listen address) and `{weights}` (the first selected entry's path on that
  host); further selected entries are `{weights:Name}`. Anything else in braces - a typo like `{modle}` -
  is refused when you start or preview the recipe, with the list of names it does not know. A
  `{weights:Name}` that is not among the selected entries is refused when you **start**; the preview
  leaves it as the literal placeholder (like a `{weights}` whose entry has no path on that host). In a
  command or argument a `{weights}` path is quoted, so a folder with a space stays one argument.
- **Secrets:** files list only bare names (e.g. `HF_TOKEN`); put the values in the manager's `.env` (see [Configuration](configuration.md)).
- **vLLM images:** the preset command starts with `vllm serve`. For `vllm/vllm-openai` (whose entrypoint already runs `vllm serve`), the manager drops the duplicate; images with a plain `vllm` entrypoint keep `serve`. The preview shows the actual command.
- **Logs:** Docker recipes get `--log-opt max-size=50m --log-opt max-file=3` by default, so container
  logs stay bounded; set your own `--log-opt` in *Extra Docker flags* to override. A native process
  keeps the previous run's log as `<name>.log.1` in `DGXM_PROC_DIR`.
- **Editing a running model:** its runtime settings - ports, command, arguments, image, environment,
  volumes, extra Docker flags, GPUs, model, weights entry, framework and runtime - are locked until you
  stop it (the running container would keep the old ones, so the dashboard would show something that is
  not running). Name, description, tags, colour and the pin stay editable; **Stop**, change, **Start**.
  Moving a recipe to another host or renaming its container also needs a stop first.
- Recipes are a starting point: the flags are tuned for the machine they ran on. Check `--gpu-memory-utilization`, `--max-model-len` and `--max-num-seqs` against your GPU's memory.

## The Recipes dashboard

The Recipes tab is a dashboard built around the machine's state:

- **Host strip** on top: one card per machine with a memory bar (one coloured segment per running model,
  plus GB free), GPU load and temperatures, what runs there, and the next scheduled run.
- **Model library:** every recipe as a compact card, running ones first. A running model's card shows
  the endpoint (one click to copy), live tokens/s, requests and KV-cache use, and Stop / Restart / Logs.
  A stopped one's card shows the estimated VRAM footprint, the
  typical boot time (median of recent starts) and a fit line: *fits now* with the free memory, or what a
  **⇄ Switch to** would stop and free. One primary button per card (Start or Switch to); everything else
  lives behind **⋯** (Logs, Edit, Duplicate, Copy to hosts, Pin, Delete).

Clicking a card opens a **detail drawer**: status and health findings, endpoint, facts, **variants** -
other recipes that serve the same model name on the same host, each one switch away - live metrics, logs
and all actions. **Edit** opens the full recipe editor.

### Toolbar, views and bulk actions

The toolbar above the list:

- **Search** (`/`) across name, model, description, host, image, container name, framework and tag.
- **Status chips** (Any / Running / Stopped) and a Models / Agents toggle.
- **⚲ Filters** opens a popover with host, engine (vLLM, SGLang, llama.cpp, MLX, TensorFold, Custom –
  derived automatically from your recipes) and tag filters.
- **Group** by host, by engine (Docker and native recipes of one engine together), by host → engine,
  or by each recipe's first tag. Click a group heading to collapse it (Shift-click collapses all).
- **Sort** by name, status, port, last-edited (*Edited*), VRAM or boot time - or *custom*: drag cards
  into your own order.
- **Layout:** cards, or a dense **list view** with sortable columns. There, tick rows (or select all)
  for **bulk stop / delete**.
- **☆ Save view** keeps the current search, filters and layout as a named chip you can return to.

Pinned recipes (★) appear in a dedicated “Pinned (always on top)” section at the top. Blur and theme
toggles live in the left sidebar.

### Switch preview and Undo

**⇄ Switch to** opens a preview instead of a bare confirmation: which models stop and how much memory
that frees, a before/after memory comparison with the estimated headroom, the typical boot time, and
whether your apps keep their endpoint (same port and served name) or need a new base URL. After a stop,
delete or switch, a toast offers **Undo** for a few seconds - it starts the model again, re-creates the
deleted recipe (its schedules are gone for good), or switches back.

## More example recipes

More of your own? Drop new `.yaml` / `.json` files in `examples/recipes` and add a row to its table - or export one from the editor with **Recipe file…**.
