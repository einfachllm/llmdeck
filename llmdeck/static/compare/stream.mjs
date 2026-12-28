// Talking to the models, by way of LLMDeck: it knows where each recipe runs.

async function failure(response) {
  let detail = `LLMDeck answered ${response.status}.`;
  try {
    const { error, message, detail: more } = await response.json();
    const text = error?.message ?? error ?? message ?? more;
    if (text) detail = `${detail} ${typeof text === "string" ? text : JSON.stringify(text)}`.trim();
  } catch {
    // No JSON body: the status is all there is.
  }
  return new Error(detail);
}

/** Request fields for a reasoning level: "" (the server's default), "none", "on"
 * (for models without levels) or a level such as "low" or "xhigh". Servers read the level from `reasoning_effort`; many chat
 * templates know only a switch, under one of two names. */
export function reasoningFields(level) {
  if (!level) return {};
  const on = level !== "none";
  return { ...(level === "on" ? {} : { reasoning_effort: level }), chat_template_kwargs: { thinking: on, enable_thinking: on } };
}

const post = (url, body, signal) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });

/** The recipes that are models, with their status. */
export async function listRecipes() {
  const response = await fetch("/api/recipes");
  if (!response.ok) throw await failure(response);
  return (await response.json()).filter(({ kind }) => kind !== "agent");
}

/** Whether coding agents can run, and which there are. */
export async function agentsState() {
  const response = await fetch("/api/compare/agents");
  if (!response.ok) throw await failure(response);
  return response.json();
}

/** Starts to install them; agentsState() tells how it goes. */
export async function installAgents() {
  const response = await post("/api/compare/agents/install", {});
  if (!response.ok) throw await failure(response);
}

/** Resolves once the recipe is ready to answer; LLMDeck stops what else runs on its
 * host for that. */
export async function load(recipe, signal) {
  for (;;) {
    const response = await post(`/api/compare/${recipe}/load`, {}, signal);
    if (response.ok) return;
    // Big models can take longer than LLMDeck lets one request wait.
    const { error } = await response.clone().json().catch(() => ({}));
    if (error?.code !== "model_loading") throw await failure(response);
  }
}

/** A short answer that is thrown away: the first one after a start is slower than all
 * that follow. */
export async function warmUp(recipe, signal) {
  const response = await post(`/api/compare/${recipe}/chat`, { messages: [{ role: "user", content: "Hi" }], max_tokens: 16 }, signal);
  await response.text(); // what is wrong with it, the real request will say
}

/**
 * Streams one completion. `onUpdate` gets the whole result so far on each event:
 * `{ content, reasoning, tokensIn, tokensOut, reasoningTokens, cutOff }`. `onSend` is
 * called as the request goes out, and again if it has to be repeated; `onVersion` gets
 * the version of the recipe that answers.
 */
export async function stream({ recipe, body, signal, onSend = () => {}, onVersion = () => {}, onUpdate }) {
  const send = (options) => {
    onSend();
    return post(`/api/compare/${recipe}/chat`, { ...body, stream: true, stream_options: { include_usage: true, ...options } }, signal);
  };
  // vLLM and others then send the exact token count with every piece, not only
  // at the end. A server that refuses the unknown option is asked without it.
  let response = await send({ continuous_usage_stats: true });
  if (response.status === 400 || response.status === 422) response = await send();
  if (!response.ok) throw await failure(response);
  onVersion(Number(response.headers.get("X-Recipe-Version")) || null);
  const result = { content: "", reasoning: "" };
  let finished = false;
  const event = (data) => {
    if (data.trim() === "[DONE]") return void (finished = true);
    if (!data.trim()) return;
    const chunk = JSON.parse(data);
    if (chunk.error) throw new Error(chunk.error.message ?? String(chunk.error));
    const choice = chunk.choices?.[0];
    const text = (value) => (typeof value === "string" ? value : "");
    result.content += text(choice?.delta?.content);
    result.reasoning += text(choice?.delta?.reasoning_content) || text(choice?.delta?.reasoning);
    if (choice?.finish_reason != null) finished = true;
    if (choice?.finish_reason === "length") result.cutOff = true; // by the token limit
    result.tokensIn = chunk.usage?.prompt_tokens ?? result.tokensIn;
    result.tokensOut = chunk.usage?.completion_tokens ?? result.tokensOut;
    result.reasoningTokens = chunk.usage?.completion_tokens_details?.reasoning_tokens ?? result.reasoningTokens;
    onUpdate({ ...result });
  };
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let data = [];
  const line = (text) => {
    if (text === "") {
      const whole = data.join("\n");
      data = [];
      event(whole);
    } else if (text.startsWith("data:")) data.push(text.slice(5).replace(/^ /, ""));
  };
  for (;;) {
    const { value, done } = await reader.read();
    buffer += value ?? "";
    // A trailing CR may be half of a CRLF: keep it for the next read.
    const lines = buffer.split(/\r\n|\n|\r(?!$)/);
    buffer = lines.pop();
    lines.forEach(line);
    if (done) break;
  }
  if (buffer) line(buffer.replace(/\r$/, ""));
  line("");
  if (!finished) throw new Error("The connection ended before the answer was complete.");
  return result;
}
