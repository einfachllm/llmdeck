# Compare models

**Compare** puts up to three of your recipes on the same task and shows them side by side: the page or
text each one writes, how fast it was, and whether the result works. LLMDeck loads the models itself, one
after another, so it also works on a machine with room for only one model at a time.

Open **Compare** in the navigation. It fills the whole window, because it is also made for recording;
**← LLMDeck** goes back.

## Run a comparison

1. In **Settings**, pick a task and a recipe for each model.
2. **Run.** LLMDeck switches to the first model, waits until it is ready, sends a short warm-up request
   that is thrown away and then the task. Then the next model has its turn.
3. After the last one the tests run in front of you, and a table shows what passed.

The dashboard layout has three parts, which the switch at the top changes between: **Setup** (the task, its
tests and who takes part), **Build** (the answers as they grow, with a timeline) and **Results**.

!!! warning "Loading a model stops the others on its machine"
    This is the same as **Switch to** on the Recipes page. If a model that is not part of the comparison is
    running there, Compare asks first. It never stops a model that is answering requests through the
    [gateway](gateway.md) at that moment. The last model stays loaded.

**Run the models: All at once** starts all of them at the same moment instead. They have to be running
already, and models that share one machine slow each other down.

## Tasks

| Group | What it asks for | Tested |
|---|---|---|
| Engineering | an explanation or some code, for speed | no |
| Live page | a web page or drawing, shown while it is being written | four general tests |
| Apps with tests | a small app that has to work | its own tests, by using the app |
| Checked with tests | one hard JavaScript function | against cases the prompt does not show |

You can also write your own prompt. With **Show: Live page**, ask for one HTML file with inline CSS and
JavaScript. Leave enough **Max tokens** for it: about 8,000, or 12,000 with reasoning.

A page a model writes runs in a sandbox without network access and cannot reach the dashboard. The tests
run inside that page, so they find mistakes, but a page made to cheat could fool them. If its code never
ends, Chrome and Edge keep the dashboard responsive; other browsers may stall until you close the tab.

## Coding agents

Instead of a model alone, a coding agent can do the task: **Claude Code**, **OpenCode**, **Kilo Code**, **Pi**
or **oh-my-pi**. Pick one under **Coding agent** in Settings. For a second and third agent the recipe can stay
empty: they then use the first model, so that only the agents differ. An agent and a model alone can be
compared too.

An admin installs them once, with the **Install** button that appears there. It builds a Docker image on the
machine of the hub (about 1.2 GB to download, 5 GB on disk) with fixed versions of the agents, which are kept
with every result. The agents need no account; none of your own plugins, rules or logins are used.

**What an agent can reach.** Agents run commands without asking, so each run gets a container of its own, which
is deleted afterwards. It has no network, no folder of the host, no Docker socket and none of the hub's
environment, runs as an unprivileged user on a read-only image, and is limited to 4 GB of memory, 4 CPUs and 30
minutes ([`DGXM_AGENT_TIMEOUT`](configuration.md)). LLMDeck hands its requests to the engine of the chosen
recipe and to nothing else. So an agent cannot install packages or look anything up. A container shares the
kernel with its machine: like every container it is no protection against a hole in the kernel itself.

**The model has to be able to call tools**, and the engine has to be started for it: vLLM needs
`--enable-auto-tool-choice` and the `--tool-call-parser` of the model, older versions of llama.cpp need `--jinja`. Agents also need
room: their instructions alone take from about 1,500 tokens (Pi) to about 20,000 (Claude Code), so a context of
64k or more is a good choice. The agents are told how much fits.

**Claude Code** speaks another API than the engines, so LLMDeck translates. Anthropic does not support Claude Code
with other models than Claude; it works with the version LLMDeck installs.

With **Show: Live page** the agent is asked to save one `index.html`, which you see growing and which is tested
at the end. All agents get the same prompt, temperature, **Max tokens** (for each call) and reasoning. The big
number is the **total time**, from the agent's first request to the last thing that came of it; how long its
program takes to start is not part of it. **tokens** adds up all its calls, **model calls** counts them. In the
timeline an agent is also waiting while it runs a command. The tasks *Checked with tests* are not checked for
agents.

## What the numbers mean

| | |
|---|---|
| **tok/s** | average from the first to the last token, thinking included, without the wait before |
| **TTFT** | time from sending the prompt to the first token |
| **time** | from sending the prompt to the last token |
| **Loading** | how long LLMDeck needed until the model was ready. It is part of no other figure |

The counts are the engine's own; figures marked ≈ are estimated from the text. The requests are listed in
the **Usage** tab as client `compare`.

## Past results

Every comparison that was not stopped is kept in LLMDeck with the figures, the tests and the
[version of each recipe](benchmarks.md#recipe-versions) that ran: see **Past results**. The models'
answers are not kept. Admins can delete entries.

## Record a video

The **red button** records a whole run: allow this tab in the browser's question, and it shows the setup,
starts the run, leaves out the time the models take to load, holds the result and saves the video to your
downloads. In Settings you choose the format (16:9, or 4:5 for phones) and a faster middle part
(2×, 4× or 8×, needs a browser with an H.264 encoder such as Chrome).

Browsers record only pages opened with `https` or on the computer itself. If LLMDeck runs on another
machine, open it through an SSH tunnel and use `http://localhost:8090`:

```bash
ssh -L 8090:localhost:8090 <machine>
```

## API

| Endpoint | |
|---|---|
| `POST /api/compare/{recipe_id}/load` | switch to the recipe unless it is ready; answers when it is |
| `POST /api/compare/{recipe_id}/chat` | a chat completion of exactly this recipe |
| `POST /api/compare/{recipe_id}/agent` | a coding agent does a task with this recipe; streams JSON lines |
| `GET /api/compare/agents` | the coding agents, and whether they are installed |
| `POST /api/compare/agents/install` | install them (admin) |
| `GET /api/comparisons` / `POST /api/comparisons` | kept comparisons, newest first / keep one |
| `DELETE /api/comparisons/{id}` | delete one (admin) |
