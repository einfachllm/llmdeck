# Live playground

The **Live** tab runs a small, throwaway benchmark against a model you already serve: paste prompts,
watch their token speed as they stream in, and compare them side by side. It is meant for trying a
model or an engine setting quickly — not for logging your agents' traffic.

![Live playground with eight prompts and their token speed](screenshots/live-playground-dark.png)

## Run a capture

1. Start a model on the **Recipes** tab (the **Live** tab lists only running models).
2. Open **Live** and select the model. The endpoint it serves is shown below the selector.
3. Type **one prompt**. Every agent runs this same prompt — that makes tok/s directly comparable.
   **Load examples** fills in a starter prompt.
4. Choose how many **agents** to open (1–16) and how many to **run at once** (1–8), then press
   **▶ Run agents**. For example, 8 agents with 4 running at once: four answer immediately, the
   other four wait for a free slot. With "run at once" set to 1 the agents answer one after another.

Every agent is one OpenAI-compatible streaming chat completion. While the
answers stream in, each card shows its prompt, its latest tokens/second, the tokens generated so far
and the elapsed time. A failed request shows its error on the card instead of stopping the others.

The summary shows combined tokens/second, total tokens, elapsed time, the average per prompt and a
sparkline of the combined rate. **■ Stop** cancels an in-flight run.

!!! note "Prompts stay private"
    Prompts and answers are not written to the database, the activity log or the manager's logs.
    They are sent only to the selected model endpoint. The hub derives that endpoint from the
    recipe you selected, so the feature cannot be used to probe arbitrary addresses on your network.

## How the speed is measured

Completion tokens are counted from the streamed response chunks (or the server's `usage` total when
it reports one) and divided by the sampling interval. The number on a card is a recent rate, not a
lifetime average — it responds quickly to load, like the `/metrics` sparkline on a model card. A
prompt that fails has no token speed.

Concurrency is capped at eight requests per run so a large agent count cannot flood the model server;
the **run at once** setting picks any value from 1 to 8 for each run. Speed readings are smoothed
with a short moving average and the sparkline is a curve, so the chart moves gently instead of
jumping between samples.
