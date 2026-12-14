# Importable recipes

These recipes are built into LLMDeck: a fresh install has every example model in its library, and the
others appear on the Recipes page as **Example** cards that add (and start) them in one click. You can also paste them in yourself: click **＋ Add recipe**, paste
a whole file from this folder, review the draft (name, port, paths) and create.

Two formats are accepted:

- **`.yaml` / `.json` - compact recipe files.** The manager's own fields: image, model, ports, `args`,
  `env`, `volumes`, `docker_args`, command, health path, tags. Missing settings come from the framework
  preset, so only what differs is written down. `weights:` names a registered Weights-tab entry (its
  per-host path fills `{weights}`), or a list of entries for a model and its drafter (the first fills
  `{weights}`, the rest `{weights:Name}`); omit `model:` for the usual `/model` mount, or set it to another path.
  `host_port:` is the port on the host (`port:` is shorthand for it). `args`, `env`, `volumes` and `docker_args` can be multi-line
  strings or lists. Everything a complicated start script needs - bind mounts, environment, extra Docker
  flags, entrypoint, server arguments - has a field, so importing the file gives the same container again.
- **`.sh` - starter scripts / `docker run` commands.** The manager checks the script, runs it with bash in
  a restricted mode (only a fake `docker` and read-only text tools really run) and turns the captured
  `docker run` into the same fields. Use this for scripts that compute values or have preflight checks.

The first comment line of a script becomes the recipe's description. In the recipe editor,
**Recipe file…** exports the current recipe in the compact format, ready for another manager or for this
folder.

| File | Engine | What it is |
|---|---|---|
| [`qwen38-mtp.yaml`](qwen38-mtp.yaml) | vLLM | Qwen3.8-27B-NVFP4 with the model's own MTP drafts - the small compact recipe. |
| [`qwen38-dflash.yaml`](qwen38-dflash.yaml) | vLLM | Qwen3.8-27B-NVFP4 with the DFlash2 drafter: speculative decoding, model and drafter as two registered entries (`{weights:Name}`). |
| [`qwen38-dflash-docker.sh`](qwen38-dflash-docker.sh) | vLLM | The same recipe as a **starter script**: a plain `docker run`, and the fields the manager reads out of it. |
| [`qwen38-sglang.yaml`](qwen38-sglang.yaml) | SGLang | The same model and drafter on SGLang's official image, **same port** - **Switch to** swaps the engine. |
| [`qwen38-tensorfold.yaml`](qwen38-tensorfold.yaml) | TensorFold | The same model and drafter in TensorFold's CUDA image on a DGX Spark: 262k window, 2 streams, fp8 KV, DFlash2. |
| [`qwen38-flash-next-fp4-b12x.yaml`](qwen38-flash-next-fp4-b12x.yaml) | vLLM | Qwen3.8-Flash-Next-FP4 on an NVIDIA DGX Spark (GB10, SM121): b12x image, tuned flags, caches, tool calling. |
| [`qwen38-flash-next-tensorfold.yaml`](qwen38-flash-next-tensorfold.yaml) | TensorFold | The same Flash-Next weights on TensorFold's Zig engine in MiaAI-Lab's starter image: 262k window, 5 streams, fp8 KV, MTP drafts, image and video in. |
| [`qwen38-flash-next-tortoise.yaml`](qwen38-flash-next-tortoise.yaml) | Custom (native) | Qwen3.8-Flash-Next-NVFP4 served natively by Tortoise (`tortoise`) on DGX Spark (GB10): MTP-3 + suffix drafting, fp8 dense/lm-head, 64k context, 4 slots. |
| [`nemotron-3.5-super-vl.yaml`](nemotron-3.5-super-vl.yaml) | vLLM | Nemotron-3.5-Super-VL with a draft model for speculative decoding; model and drafter as two registered entries, each mounted with `{weights:Name}`. |
| [`inkling-2-mini.yaml`](inkling-2-mini.yaml) | vLLM | Thinking Machines Inkling 2 Mini (26B MoE, multimodal) on a DGX Spark: vLLM nightly, DSpark speculative decoding, reasoning + tool parser, 262k window. |
| [`qwen4-35b-a3b-sglang.yaml`](qwen4-35b-a3b-sglang.yaml) | SGLang | Qwen4-35B-A3B-NVFP4 with the DFlash2 drafter: fp8 indexer, flashinfer linear-attention backends, DFLASH speculative decoding, reasoning + tool parsers. |
| [`qwen4-35b-a3b-tortoise.yaml`](qwen4-35b-a3b-tortoise.yaml) | Custom (native) | Qwen4-35B-A3B-NVFP4 served natively by Tortoise (`qwen4-engine`) on DGX Spark (GB10): 262k context, 4 continuous-batching slots, OpenAI Responses API. |
| [`hermes-agent-docker.yaml`](hermes-agent-docker.yaml) | - | A Hermes Agent gateway as an agent recipe: its own port and data volume, no model or GPU. |

The four Qwen3.8-27B recipes (`qwen38-mtp`, `qwen38-dflash`, `qwen38-sglang`, `qwen38-tensorfold`) are
the same model on four engines: they share port **8101** and the served name `qwen3.8`, so one endpoint
`http://<host>:8101/v1` keeps working while you switch (`qwen38-dflash-docker.sh` is the second one again,
as a starter script). The drafter recipes (`qwen38-dflash`, `qwen38-sglang`, `qwen38-tensorfold`) register
the model (`Qwen3.8-27B-NVFP4`) and drafter (`Qwen3.8-27B-DFlash2`) as two entries and mount each with
`{weights:Name}`, so both travel together on every host. The two `qwen38-flash-next-*` recipes are one
model on two engines as well - they share the weights entry and port **8081**.

## Before you start

- **Running LLMDeck in Docker:** run `docker compose` as your normal user (not `sudo`) so `~` resolves to
  your home directory. `~/models` is mounted read-write; if your weights live outside `~/models`, mount
  that directory at the **same path** in `docker-compose.yml` and set `DGXM_MODEL_DIR` in `.env`. Native
  (`runtime: process`) recipes like `qwen4-35b-a3b-tortoise.yaml` cannot run inside the Docker container.
- **Weights:** compact recipes name a registered entry (`weights:`), e.g. `Qwen3.8-Flash-Next-FP4-Local`.
  Create it in the **Weights** tab with the folder on each host that runs the recipe, or change the name in
  the file. A main model and its drafter can be **two entries** (`weights:` as a list): the first fills
  `{weights}`, the others `{weights:Name}`, each mounted where the engine reads it - this is what
  `nemotron-3.5-super-vl.yaml`, `qwen38-dflash.yaml` and `qwen38-sglang.yaml` do, and "Search hosts"
  registers the two folders for you. Alternatively they can share one **parent** folder registered once,
  mounted, with `model:` pointed at the subfolder. Such a parent is **typed in** - "Search hosts" lists the
  model folders inside `DGXM_MODEL_DIR`, not their parent - and **one folder is one row**: keep each family
  in a folder of its own (`~/models/qwen38`), or register the flat `~/models` once and let every recipe that
  needs a subfolder of it use that single entry. Starter scripts mount a concrete folder; download the model
  there, or point the volume at your copy.
  With the single-parent approach, pick the **parent**, not the model's own entry: with
  `Qwen3.8-27B-NVFP4` (as "Search hosts" registers it) the mount sits one level too deep and the engine
  looks for `/models/Qwen3.8-27B-NVFP4` inside itself - SGLang then fails with `Repo id must be in the
  form …`, vLLM with `Repo id must use alphanumeric chars …`. The import warns about exactly this, and a
  start is refused with the fix instead of crashing the container.
- **Ports:** the port in `host_port:` / `port:` / `--port` becomes the recipe's port. Keep it the **same across models**
  you want to switch between, and give each `--served-model-name` a stable short name - then **Switch to**
  changes the model and your agents keep the same endpoint `http://<host>:<port>/v1`.
- **Secrets:** files list only bare names (e.g. `HF_TOKEN`); put the values in the manager's `.env` (see
  [docs/configuration.md](../../docs/configuration.md)).
- **vLLM images:** the preset command starts with `vllm serve`. For `vllm/vllm-openai` (whose entrypoint
  already runs `vllm serve`), the manager drops the duplicate; images with a plain `vllm` entrypoint keep
  `serve`. The preview shows the actual command.
- Recipes are a starting point: the flags are tuned for the machine they ran on. Check
  `--gpu-memory-utilization`, `--max-model-len` and `--max-num-seqs` against your GPU's memory.

More of your own? Drop new `.yaml` / `.json` files here and add a row to the table - or export one from
the editor with **Recipe file…**.
