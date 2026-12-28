// Runs of a coding agent. It works in a sandbox on the machine of LLMDeck, and what happens there comes back
// as events: see coding_agents.py.
import { hasContent } from "./page.mjs";

/** Tells every agent the same about where its page goes. */
export const PAGE_RULE = "\n\nSave the result as one file named index.html in the current folder. Do not ask questions, and do not start a server.";

/** Reads the string values of a JSON object while it is still arriving: calls
 * `onText(key, text, begins)` with each new part of a value. */
export function valueReader(onText) {
  const inside = []; // "{" or "[" for each open container
  let key = "";
  let value = false; // whether the next string is a value
  let string = null; // the raw text of the open string that is not passed on yet
  let begins = false;
  return (json) => {
    const pass = (text) => {
      if (!value) key += text;
      else if (text) onText(key, text, begins);
      if (text) begins = false;
    };
    let plain = "";
    for (const char of json) {
      if (string === null) {
        if (char === '"') {
          string = "";
          begins = true;
          if (!value) key = "";
        } else if (char === "{" || char === "[") {
          inside.push(char);
          value = char === "[";
        } else if (char === "}" || char === "]") {
          inside.pop();
        } else if (char === ":") value = true;
        else if (char === ",") value = inside.at(-1) === "[";
      } else if (string) {
        string += char; // an escape, complete after one character or, with u, five
        if (string[1] === "u" ? string.length === 6 : string.length === 2) {
          try {
            plain += JSON.parse(`"${string}"`);
          } catch {
            // Not valid JSON: the agent will complain, there is nothing to show.
          }
          string = "";
        }
      } else if (char === "\\") string = char;
      else if (char === '"') {
        pass(plain);
        plain = "";
        string = null;
      } else plain += char;
    }
    pass(plain);
  };
}

const HTML = /^\s*<(?:!doctype html|html[\s>])/i;

/** Turns the model's streamed answer to one call into events for the page. Takes the
 * raw text of the stream. Every agent's answers come here as the engine sent them, also Claude Code's. */
export function callReader(emit) {
  const tools = new Map(); // index: what is known of the tool call
  const open = (name) => {
    const tool = { path: "", head: "", drafting: null };
    const read = valueReader((key, text, begins) => {
      emit({ kind: "content", text: begins ? `\n${text}` : text });
      if (/^(file_?)?path$/i.test(key)) tool.path = begins ? text : tool.path + text;
      if (key !== "content" || !/write/i.test(name)) return;
      if (tool.drafting) return emit({ draft: text });
      // Some agents send the path after the content: then the content has to tell.
      if (tool.drafting === null) {
        tool.head += text;
        const named = /(^|[\\/])index\.html$/i.test(tool.path);
        if (!named && !tool.path && tool.head.trimStart().length < 15) return;
        tool.drafting = named || (!tool.path && HTML.test(tool.head));
        if (tool.drafting) emit({ draft: tool.head, begin: true });
      }
    });
    emit({ kind: "content", text: `\n\n→ ${name}` });
    return { read };
  };
  const event = (data) => {
    let chunk;
    if (data.trim() === "[DONE]") {
      if (usage) emit({ usage }); // some servers send a running count: only the last one is the call's
      return;
    }
    try {
      chunk = JSON.parse(data);
    } catch {
      return; // an error that the agent reports
    }
    const delta = chunk.choices?.[0]?.delta;
    const reasoning = delta?.reasoning_content || delta?.reasoning;
    if (typeof reasoning === "string" && reasoning) emit({ kind: "reasoning", text: reasoning });
    if (typeof delta?.content === "string" && delta.content) emit({ kind: "content", text: delta.content });
    for (const { index = 0, function: call } of delta?.tool_calls ?? []) {
      if (call?.name && !tools.has(index)) tools.set(index, open(call.name));
      if (call?.arguments) tools.get(index)?.read(call.arguments);
    }
    if (chunk.usage) usage = { tokensIn: chunk.usage.prompt_tokens ?? 0, tokensOut: chunk.usage.completion_tokens ?? 0 };
  };
  let usage = null;
  let buffer = "";
  return {
    read(text) {
      const lines = (buffer + text).split(/\r?\n/);
      buffer = lines.pop();
      for (const line of lines) if (line.startsWith("data:")) event(line.slice(5));
    },
  };
}

/**
 * Runs an agent and calls `onEvent` for each event, until it is done:
 *   { call: true }    the agent asks the model
 *   { kind: "reasoning" | "content", text }  what the model writes, tool calls included
 *   { draft, begin }  the next part of a page that is being written; `begin` starts a new one
 *   { page }          the whole page, as the file now is
 *   { usage: { tokensIn, tokensOut } }       of one call to the model
 */
export async function runAgent({ recipe, agent, prompt, options, signal, onVersion = () => {}, onEvent }) {
  const response = await fetch(`/api/compare/${recipe}/agent`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agent, prompt, options }),
    signal,
  });
  if (!response.ok) {
    const { detail } = await response.json().catch(() => ({}));
    throw new Error(typeof detail === "string" ? detail : `LLMDeck answered ${response.status}.`);
  }
  onVersion(Number(response.headers.get("X-Recipe-Version")) || null);
  const calls = new Map(); // id: reader of the answer
  const take = ({ call, main, id, sse, page }) => {
    if (call !== undefined) {
      // Small questions on the side, such as for a title, only count.
      calls.set(call, callReader((event) => (main || event.usage) && onEvent(event)));
      onEvent({ call: true });
    } else if (sse !== undefined) calls.get(id)?.read(sse);
    else if (page !== undefined) onEvent({ page });
  };
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error("The connection ended before the agent was done.");
    const lines = (buffer + value).split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (!line) continue; // a sign of life
      const event = JSON.parse(line);
      if (event.error) throw new Error(event.error);
      if (event.done) return;
      take(event);
    }
  }
}

// An agent rewrites its page, so a run keeps every version of it: `{ html, done }`.

/** Adds a `draft` or `page` event to a run's versions. */
export function addVersion(versions, { draft, begin, page }) {
  if (draft !== undefined) {
    if (begin || !versions.length) versions.push({ html: "", done: false });
    versions.at(-1).html += draft;
    return;
  }
  // The file mostly is what was just drafted; a next draft may have begun since.
  const same = versions.slice(-2).find(({ html }) => html === page);
  if (same) same.done = true;
  else versions.push({ html: page, done: true });
}

/** The version to show: `{ version, html, done }`, or null while there is nothing to
 * see. A new draft takes over once it shows something. */
export function pageOf(versions) {
  const version = versions.findLast(({ html }) => hasContent(html));
  return version ? { version, ...version } : null;
}

/** The page as the agent last saved it, or null if it only began to write one. */
export const savedPage = (versions) => versions.findLast(({ done }) => done)?.html ?? null;
