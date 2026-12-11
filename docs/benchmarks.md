# Benchmarks and recipe history

Tune a recipe, measure it, keep the result. Every saved benchmark records **which version of the recipe**
it ran with, so weeks later you can still answer "did `--max-model-len 65536` make it faster or slower?"

Open the **Benchmarks** tab.

![Benchmarks tab with saved results, side-by-side comparison and recipe version history](screenshots/benchmarks-light.png)

## Recipe versions

The hub keeps a version of a recipe's settings every time you save a change that affects how the model
runs: image, command, flags, environment, mounts, ports, GPUs, host, weights. Renaming a recipe, editing
its description, tags, color or pin is not a version. Saving without a change makes no version.

Under **Recipe history** pick a recipe to see its versions, newest first, with the settings each one
changed. **Changes** shows the difference to the version before, line by line for flags and mounts.
Add a note to a version (for example *"baseline"*) with **+ note**.

**Restore** puts an older version's settings back **as a new version**, so nothing is lost. Admins only, and
only while the model is stopped (a running model keeps the settings it started with). Recipes that existed
before this feature get version 1 when the hub starts.

## Run a benchmark

1. Start the model on **Recipes**.
2. On **Benchmarks** choose it, enter **one prompt** (every agent runs it), how many **agents** run at the
   same time and the **max tokens**, and add a note about what you changed.
3. **▶ Run benchmark.** The hub sends one short warm-up request that is thrown away (the first request
   after a start often pays for caches and would unfairly slow a fresh start), then runs all agents at once
   and saves the result.

Each result keeps:

| Metric | Meaning |
|---|---|
| Throughput | all generated tokens divided by the wall-clock time of the run |
| Per agent | average tok/s of one agent |
| TTFT avg / p50 / p95 | time to first token |
| Prefill speed | prompt tokens per second before the first token (estimated when the engine reports no usage, marked `~`) |
| Failed agents | requests that errored |
| Prompt, agents, max tokens, host, recipe version | what was measured, so a later run can repeat it exactly |

The prompt is **saved** with the result (unlike the Live tab, which stores nothing). Members can run
benchmarks; only admins can delete results. One benchmark runs per host at a time, because two would
measure each other.

## Compare two changes

Tick two results: the first is **A** (the baseline), the second **B**. **⇄ Compare A and B** shows each
metric with the change in percent and which side is better (a lower TTFT is better, higher throughput is
better; changes under 2 % are called noise). Below it, **What changed in the recipe** shows the settings
that differ between the two versions the runs used.

The hub warns when the comparison is not like for like: a different prompt, agent count, max tokens or host.
Use the same prompt and agents for every run you want to compare. Compare also works across recipes
(for example the same model on vLLM and SGLang).

## API

| Endpoint | |
|---|---|
| `GET /api/recipes/{id}/versions` | all versions, with `changed` fields |
| `GET /api/recipes/{id}/versions/{n}/diff/{m}` | changed settings between two versions |
| `POST /api/recipes/{id}/versions/{n}/restore` | restore (admin) |
| `POST /api/recipes/{id}/benchmarks` | `{prompt, agents, max_tokens, note, warmup}`: runs and saves |
| `GET /api/benchmarks?recipe_id=` / `GET /api/benchmarks/{id}` | saved results |
| `GET /api/benchmarks/compare?a=&b=` | metric deltas, warnings and settings changes |

Deleting a recipe also deletes its versions and benchmark results.
