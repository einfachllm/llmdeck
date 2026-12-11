# Live playground

The **Live** tab runs a small, throwaway benchmark against a model you already serve: paste prompts,
watch their token speed as they stream in, and compare them side by side. It is meant for trying a
model or an engine setting quickly — not for logging your agents' traffic.

![Live playground with eight prompts and their token speed](screenshots/live-playground-light.png)

## Run a capture

1. Start a model on the **Recipes** tab (the **Live** tab lists only running models).
2. Open **Live** and select the model. The endpoint it serves is shown below the selector.
3. Type **one prompt**. Every agent runs this same prompt — that makes tok/s directly comparable.
   **Load examples** fills in a starter prompt.
4. Choose how many **agents** to open (1–128), an optional **Reasoning** effort (`Default`,
   `Off (no thinking)`, `Low`, `Medium`, `High`), and the **API** mode:
   - **Auto (chat → responses)** *(default)*: tries `/v1/chat/completions` first and falls back to
     `/v1/responses` automatically for engines that only serve the Responses API.
   - **Responses (`/v1/responses`)**: uses the OpenAI Responses API directly.
   - **Chat (`/v1/chat/completions`)**: uses Chat Completions only.
5. Press **▶ Run agents** — all agents start at once and run the same prompt.

Reasoning models stream their thinking in `reasoning_content` (or Responses reasoning deltas) and the
answer in `content`. The **💭 Thinking** button shows or hides the thinking text on each card; tok/s
always counts both, so the speed stays honest. Thinking is hidden by default.

## Multi-turn chaining (`/v1/responses`)

Turn on **🔗 Chain turns** to test stateful multi-turn sessions (and KV-cache / prefix reuse) with
engines that implement `/v1/responses`. Turning it on switches the API mode to **Responses**: after each
run, the hub remembers every agent's `response_id` and sends it as `previous_response_id` on the next
run. Each card's footer shows the active `response_id` and any `cached` prompt tokens reported by the
engine. Click **↺ Reset session** (or select a different model) to clear the stored response IDs and
start fresh.

Every agent runs one streaming request. Cards are arranged in a 4-column grid on wide screens (2 columns
below 1200 px). While answers stream in, each card shows its prompt, its latest tokens/second, the tokens
generated so far, cached tokens (when reported) and the elapsed time. A failed request shows its error on
the card instead of stopping the others.

The summary shows combined tokens/second, total tokens, elapsed time, average TTFT, prefill tok/s,
per-agent speed and a sparkline of the combined rate. **■ Stop** cancels an in-flight run.

## TTFT and prefill

Each card also reports **TTFT** (time to first token — from sending the request to the first output
token) and the number of **prefill** (input) tokens the engine reports in its `usage` data. The
summary averages TTFT across agents and derives prefill tok/s from prompt tokens divided by TTFT.
If the engine does not report `prompt_tokens` in `usage`, the prompt size is estimated and the value
is marked with `~` so you can tell it apart from an exact count.

!!! note "Prompts stay private"
    Prompts and answers are not written to the database, the activity log or the manager's logs.
    They are sent only to the selected model endpoint. The hub derives that endpoint from the
    recipe you selected, so the feature cannot be used to probe arbitrary addresses on your network.

## How the speed is measured

While a response is streaming, tokens are estimated from the streamed chunks (~5–6 characters per token)
and smoothed with a short moving average so the chart moves gently. When an agent finishes, its final
tok/s uses the engine's reported `usage` completion token count when available (falling back to the
streamed estimate), divided by the active generation window from the first to the last token. That
includes thinking and answer tokens. The pause after the last token (before `usage` / `[DONE]`) is not
counted, so a card does not fall to a bogus 0.6 tok/s at the end. A prompt that fails has no token speed.

Every agent (up to 128) starts at once; there is no throttle setting. The sparkline is a smoothed curve
of the combined rate, and a finished agent's tok/s is its average over the whole generation, so short
answers get a real number instead of 0.0.
