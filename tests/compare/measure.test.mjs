import assert from "node:assert/strict";
import { test } from "node:test";
import { bucketSize, buckets, estimateTokens, measure, newPieces, together } from "../../llmdeck/static/compare/measure.mjs";
import { mp4 } from "../../llmdeck/static/compare/mp4.mjs";
import { splice, stopwatch } from "../../llmdeck/static/compare/pace.mjs";
import { load, reasoningFields, stream } from "../../llmdeck/static/compare/stream.mjs";
import { findPage, hasContent } from "../../llmdeck/static/compare/page.mjs";
import { pageTasks, tasks } from "../../llmdeck/static/compare/tasks.mjs";

const near = (actual, expected, slack = 0.01) =>
  assert.ok(Math.abs(actual - expected) <= slack, `${actual} is not ${expected}`);
// One piece of one token every `gap` ms.
const steady = (count, gap, start = 500, kind = "content") =>
  Array.from({ length: count }, (_, i) => ({ at: start + i * gap, kind, text: "abcd", tokens: 1 }));

test("a cumulative update yields only the text it added", () => {
  assert.deepEqual(
    newPieces({ reasoning: "hm", content: "" }, { reasoning: "hmm", content: "Hi" }, 7),
    [
      { at: 7, kind: "reasoning", text: "m", tokens: 1 },
      { at: 7, kind: "content", text: "Hi", tokens: 1 },
    ],
  );
  assert.deepEqual(newPieces({ reasoning: "", content: "Hi" }, { reasoning: "", content: "Hi" }, 8), []);
});

test("a steady stream reads the same live, on average and at its peak", () => {
  const speed = measure(steady(101, 20), 2500);
  near(speed.average, 50);
  near(speed.live, 50, 1);
  near(speed.peak.rate, 50, 1);
  assert.equal(speed.tokens, 101);
  assert.equal(speed.estimated, true);
});

test("the reported usage replaces the estimate everywhere", () => {
  const speed = measure(steady(101, 20), 2500, { tokensOut: 202 });
  assert.equal(speed.tokens, 202);
  assert.equal(speed.estimated, false);
  near(speed.average, 100);
  near(speed.live, 100, 2);
});

test("reasoning that was billed but not streamed does not inflate the speed", () => {
  const usage = { tokensOut: 1101, reasoningTokens: 1000 };
  const hidden = measure(steady(101, 20), 2500, usage);
  assert.equal(hidden.tokens, 1101);
  near(hidden.average, 50);
  const shown = measure(steady(101, 20, 500, "reasoning"), 2500, usage);
  near(shown.average, (1101 * 100) / 101 / 2);
});

test("a stall drains the live speed and leaves the average alone", () => {
  const speed = measure(steady(101, 20), 2500 + 1300);
  assert.equal(speed.live, 0);
  near(speed.average, 50);
});

test("an answer in one piece has no measurable speed", () => {
  const speed = measure([{ at: 900, kind: "content", text: "all at once", tokens: 3 }], 905, { tokensOut: 3 });
  assert.equal(speed.average, null);
  assert.equal(speed.live, null);
  assert.equal(speed.peak, null);
  assert.equal(speed.tokens, 3);
});

test("the phases split waiting, thinking and answering", () => {
  const pieces = [...steady(10, 100, 500, "reasoning"), ...steady(10, 100, 1500)];
  const { waitingMs, thinkingMs, answeringMs } = measure(pieces, 2600);
  assert.deepEqual([waitingMs, thinkingMs, answeringMs], [500, 1000, 1100]);
  assert.equal(measure([], 300).waitingMs, 300);
});

test("bars hold each slice's mean speed and what it was", () => {
  const pieces = [...steady(5, 100, 0, "reasoning"), ...steady(5, 100, 500)];
  assert.deepEqual(buckets(pieces, 1000, 1, 500), [
    { rate: 10, kind: "reasoning" },
    { rate: 10, kind: "content" },
  ]);
  assert.deepEqual(buckets([], 0, 1, 500), []);
  assert.equal(bucketSize(9000, 42), 250);
  assert.equal(bucketSize(60000, 42), 2000);
});

test("there are 20 different tasks", () => {
  assert.equal(new Set(tasks.map(([name]) => name)).size, 20);
  assert.equal(new Set(tasks.map(([, text]) => text)).size, 20);
});

test("a reasoning level is sent only when one is chosen", () => {
  assert.deepEqual(reasoningFields(""), {});
  assert.deepEqual(reasoningFields("none"), { reasoning_effort: "none", chat_template_kwargs: { thinking: false, enable_thinking: false } });
  assert.equal(reasoningFields("high").chat_template_kwargs.thinking, true);
  assert.equal(reasoningFields("xhigh").reasoning_effort, "xhigh");
  // For models that know only a switch.
  assert.deepEqual(reasoningFields("on"), { chat_template_kwargs: { thinking: true, enable_thinking: true } });
});

test("streams side by side add up, on one clock", () => {
  const run = (began, tokensOut) => ({ pieces: steady(101, 20), now: 2500, began, result: { tokensOut } });
  const both = together([run(1000, 101), run(1000, 202)]);
  near(both.average, 150, 2);
  assert.equal(both.tokens, 303);
  assert.equal(both.estimated, false);
  // One after the other they are no faster than one alone.
  const apart = together([run(1000, 101), run(3020, 101)]);
  near(apart.average, 50, 1);
  assert.equal(apart.now, 4520);
  assert.equal(together([run(0, 101), { pieces: [], now: 0, result: {} }]).estimated, true);
});

test("a video is fast in the middle and slow for the last 3 seconds of it", () => {
  const every = (step, from, to, name) =>
    Array.from({ length: (to - from) / step }, (_, i) => ({ real: from + i * step, key: i % 5 === 0, name }));
  const main = [...every(100, 0, 5000, "main"), ...every(800, 5000, 21000, "main"), ...every(100, 21000, 24000, "main")];
  const { frames, end } = splice({ main, dense: every(100, 16000, 21000, "dense"), from: 5000, to: 21000, speed: 8, end: 24000 });
  // 5 s, then 13 s at 8 times the speed, then 3 s and 3 s.
  near(end, 5 + 13 / 8 + 6);
  assert.equal(frames.filter(({ name }) => name === "dense").length, 30);
  assert.ok(frames.every((frame, i) => !i || frame.at > frames[i - 1].at));
  assert.equal(frames.find(({ name }) => name === "dense").key, true);
  near(frames.find(({ real }) => real === 18000).at, 5 + 13 / 8);
  // Without a fast part nothing changes; too short a one plays slowly as a whole.
  near(splice({ main, dense: [], end: 24000 }).end, 24);
  near(splice({ main, dense: every(100, 5000, 7000, "dense"), from: 5000, to: 7000, speed: 8, end: 9000 }).end, 9);
});

test("a video file lists its frames where they are", async () => {
  const frames = [0, 0.5, 0.6].map((at, i) => ({ at, key: i === 0, data: new Uint8Array(3 + i).fill(65 + i) }));
  const file = Buffer.from(await new Blob(mp4({ width: 1080, height: 1350, config: new Uint8Array([1, 2]), frames, end: 1 })).arrayBuffer());
  const types = [];
  for (let at = 0; at < file.length; at += file.readUInt32BE(at)) types.push(file.toString("latin1", at + 4, at + 8));
  assert.deepEqual(types, ["ftyp", "moov", "mdat"]);
  const field = (type, skip) => file.readUInt32BE(file.indexOf(type) + 4 + skip);
  assert.equal(file.toString("latin1", field("stco", 8)), "AAABBBBCCCCC");
  assert.deepEqual([field("stts", 4), field("stts", 12), field("stts", 20), field("stts", 28)], [3, 45000, 9000, 36000]);
  assert.equal(field("mvhd", 16), 90000);
});

test("indentation is not counted as speed", () => {
  assert.equal(estimateTokens("                return node"), 2);
  assert.equal(estimateTokens("\n"), 1);
  assert.equal(estimateTokens("implementation"), 3);
});

test("a server's running count weighs each piece; a total at the end does not", () => {
  const before = { reasoning: "", content: "a", tokensOut: 1 };
  const [piece] = newPieces(before, { reasoning: "", content: "a = [[1]]", tokensOut: 7 }, 9);
  assert.equal(piece.tokens, 6);
  assert.equal(newPieces(undefined, before, 1)[0].tokens, 1);
  const [last] = newPieces({ reasoning: "", content: "a" }, { reasoning: "", content: "a b", tokensOut: 500 }, 9);
  assert.equal(last.tokens, 1);
});

test("a short answer has a peak too, and never below its average", () => {
  // 46 tokens in 1.0 s, as a real server sent them.
  const speed = measure(steady(46, 22, 591), 1581);
  near(speed.average, 45.45);
  assert.ok(speed.peak.rate >= speed.average);
  near(speed.peak.rate, 45.45, 2);
});

const run = async (t, chunks, status = 200) => {
  let request;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    request = { url, ...options };
    return new Response(new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
        controller.close();
      },
    }), { status, headers: { "X-Recipe-Version": "3" } });
  });
  const updates = [];
  let version;
  const result = await stream({ recipe: 7, body: {}, onVersion: (value) => (version = value), onUpdate: (next) => updates.push(next) });
  return { result, updates, request, version };
};

test("a stream survives being cut at every byte", async (t) => {
  const text = 'data: {"choices":[{"delta":{"reasoning_content":"Ü"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"hi 🌍"},"finish_reason":"stop"}]}\n\n' +
    'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}\n\ndata: [DONE]\n\n';
  const { result, updates, request, version } = await run(t, [...new TextEncoder().encode(text)].map((byte) => Uint8Array.of(byte)));
  assert.equal(result.reasoning, "Ü");
  assert.equal(result.content, "hi 🌍");
  assert.equal(result.tokensOut, 4);
  assert.equal(updates.length, 3);
  assert.equal(version, 3);
  assert.equal(request.url, "/api/compare/7/chat");
  assert.equal(JSON.parse(request.body).stream_options.include_usage, true);
});

test("a broken or refused stream is an error, not a short answer", async (t) => {
  await assert.rejects(run(t, ['data: {"choices":[{"delta":{"content":"hal"}}]}\n\n']), /ended before/);
  await assert.rejects(run(t, ['{"error":{"message":"no such model"}}'], 404), /404.*no such model/);
});

test("a server that refuses the running count is asked again without it", async (t) => {
  const asked = [];
  let sends = 0;
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    asked.push(JSON.parse(body).stream_options);
    if (asked.length === 1) return new Response('{"error":{"message":"unknown field"}}', { status: 400 });
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
  });
  const result = await stream({ recipe: 7, body: {}, onSend: () => sends++, onUpdate() {} });
  assert.equal(result.content, "ok");
  assert.deepEqual(asked, [{ include_usage: true, continuous_usage_stats: true }, { include_usage: true }]);
  assert.equal(sends, 2);
});

test("a page is found in an answer and only ever grows", () => {
  const html = "<!DOCTYPE html>\n<html><body>\n<p>`a`</p>\n</body></html>";
  for (const answer of [`Sure, <html> it is:\n\n\`\`\`html\n${html}\n\`\`\`\nEnjoy!`, `Here:\n${html}\nEnjoy!`, `\`\`\`\n${html}\n\`\`\``]) {
    let before = "";
    for (let i = 0; i <= answer.length; i++) {
      const found = findPage(answer.slice(0, i), false);
      if (!found) continue;
      assert.ok(found.html.startsWith(before), `${before} -> ${found.html}`);
      before = found.html;
    }
    assert.equal(before.trim(), html);
    assert.equal(findPage(answer, true).done, true);
  }
  assert.equal(findPage("Use <svg> or ```js\nlet a```", true), null);
  assert.equal(findPage("<svg viewBox='0 0 1 1'><g/></svg>\nDone", false).html, "<svg viewBox='0 0 1 1'><g/></svg>");
  assert.equal(findPage("```svg\n<svg></svg>\n```", false).html.trim(), "<svg></svg>");
  // Cut off by the token limit.
  assert.deepEqual(findPage("```html\n<p>half", true), { html: "<p>half", done: true });
});

test("a page counts as visible once there is something in it", () => {
  const head = "<!doctype html><html lang='en'><head><title>T</title><style>p{color:red}</style></head>";
  for (const html of ["", "<!doct", head, `${head}<body class='a'>`, `${head}<body><!-- hero --><style>h1{`, `${head}<body><h1 cla`]) assert.equal(hasContent(html), false, html);
  for (const html of [`${head}<body><h1>`, "<svg viewBox='0 0 9 9'>", "Hi"]) assert.equal(hasContent(html), true, html);
  assert.equal(new Set(pageTasks.map(([, text]) => text)).size, 8);
});

test("a held stopwatch stands still and goes on without a gap", () => {
  let time = 100;
  const watch = stopwatch(() => time);
  time = 300;
  watch.hold(true);
  watch.hold(true);
  time = 5000;
  assert.equal(watch.now(), 200);
  assert.ok(watch.held());
  watch.hold(false);
  time = 5050;
  watch.hold(false);
  assert.equal(watch.now(), 250);
});

test("loading asks again while a big model is still loading, and says why it failed", async (t) => {
  const answers = [[504, { error: { message: "still loading", code: "model_loading" } }], [200, { seconds: 1 }], [503, { error: { message: "did not start (failed)", code: "model_start_failed" } }]];
  t.mock.method(globalThis, "fetch", async () => {
    const [status, body] = answers.shift();
    return new Response(JSON.stringify(body), { status });
  });
  await load(7);
  assert.equal(answers.length, 1);
  await assert.rejects(load(7), /503.*did not start/);
});
