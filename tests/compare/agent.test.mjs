import assert from "node:assert/strict";
import { test } from "node:test";
import { addVersion, callReader, pageOf, runAgent, savedPage, valueReader } from "../../llmdeck/static/compare/agent.mjs";

test("string values are read from JSON cut anywhere", () => {
  const input = { path: "index.html", content: 'a "b"\n\\ü😀 {[,:', n: 1, edits: [{ old: "x", new: "" }, "loose"] };
  const json = JSON.stringify(input).replace("ü", "\\u00fc");
  for (const size of [1, 2, 3, 7, 1000]) {
    const values = [];
    const read = valueReader((key, text, begins) => (begins ? values.push([key, text]) : (values.at(-1)[1] += text)));
    for (let i = 0; i < json.length; i += size) read(json.slice(i, i + size));
    assert.deepEqual(values.slice(0, 3), [["path", input.path], ["content", input.content], ["old", "x"]]);
    assert.equal(values.at(-1)[1], "loose");
  }
});

const chunk = (delta, usage) => `data: ${JSON.stringify({ choices: [{ delta }], usage })}\n\n`;
const toolCall = (name, args) =>
  chunk({ tool_calls: [{ index: 0, function: { name, arguments: "" } }] }) +
  JSON.stringify(args).match(/[^]{1,5}/g).map((part) => chunk({ tool_calls: [{ index: 0, function: { arguments: part } }] })).join("");
const usage = { prompt_tokens: 5, completion_tokens: 7 };
function eventsOf(stream) {
  const events = [];
  const reader = callReader((event) => events.push(event));
  for (const part of stream.match(/[^]{1,11}/g)) reader.read(part);
  return { events, draft: events.filter(({ draft }) => draft).map(({ draft }) => draft).join("") };
}

test("a page is seen while the agent writes it, whichever argument comes first", () => {
  const html = "<!doctype html><p>Hi</p>";
  for (const args of [{ path: "index.html", content: html }, { content: html, filePath: "/tmp/app/index.html" }, { file_path: "/work/app/index.html", content: html }]) {
    const { events, draft } = eventsOf(toolCall("Write", args) + chunk({}, usage) + "data: [DONE]\n\n");
    assert.equal(draft, html);
    assert.equal(events.filter(({ begin }) => begin).length, 1);
    assert.deepEqual(events.at(-1), { usage: { tokensIn: 5, tokensOut: 7 } });
  }
  assert.equal(eventsOf(toolCall("write", { path: "notes.html.md", content: html })).draft, "");
  assert.equal(eventsOf(toolCall("read", { path: "index.html", content: html })).draft, "");
});

test("a run shows the latest version of its page that has something to see", () => {
  const versions = [];
  assert.equal(pageOf(versions), null);
  addVersion(versions, { draft: "<p>one", begin: true });
  assert.equal(pageOf(versions).html, "<p>one");
  addVersion(versions, { draft: " two</p>" });
  assert.equal(savedPage(versions), null);
  // The next draft begins before the first file is seen.
  addVersion(versions, { draft: "<style>p{}", begin: true });
  addVersion(versions, { page: "<p>one two</p>" });
  assert.equal(versions.length, 2);
  assert.equal(savedPage(versions), "<p>one two</p>");
  assert.equal(pageOf(versions).html, "<p>one two</p>", "a blank draft does not hide the page");
  addVersion(versions, { page: "<p>edited</p>" });
  assert.equal(pageOf(versions).html, "<p>edited</p>");
});

test("a run is read line by line, and questions on the side only count", async (t) => {
  const answer = (id) => ({ id, sse: chunk({ content: `text ${id}` }) + chunk({}, usage) + "data: [DONE]\n\n" });
  const lines = [{ call: 1, main: false }, answer(1), { call: 2, main: true }, answer(2), { page: "<p>x</p>" }];
  const respond = (last) => {
    t.mock.method(globalThis, "fetch", async () => new Response(`\n${[...lines, last].map((line) => `${JSON.stringify(line)}\n`).join("\n")}`, { headers: { "X-Recipe-Version": "3" } }));
  };
  const run = async () => {
    const events = [];
    let version;
    await runAgent({ recipe: 1, agent: "pi", prompt: "go", options: {}, onVersion: (is) => (version = is), onEvent: (event) => events.push(event) });
    return { events, version };
  };
  respond({ done: true });
  const { events, version } = await run();
  assert.equal(version, 3);
  assert.equal(events.filter(({ call }) => call).length, 2);
  assert.equal(events.filter((event) => event.usage).length, 2);
  assert.deepEqual(events.flatMap(({ text }) => text ?? []), ["text 2"]);
  assert.deepEqual(events.at(-1), { page: "<p>x</p>" });
  respond({ error: "The engine answered 400." });
  await assert.rejects(run, /engine answered 400/);
});
