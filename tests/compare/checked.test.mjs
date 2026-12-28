import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { Worker } from "node:worker_threads";
import { inflateRawSync } from "node:zlib";
import { check, findCode, same, WORKER } from "../../llmdeck/static/compare/check.mjs";
import { checkedTasks } from "../../llmdeck/static/compare/checked.mjs";
import { solutions } from "./solutions.mjs";

/** The browser's worker, without the browser. */
async function openHere() {
  let reply;
  const context = createContext({ postMessage: (message) => (reply = structuredClone(message)) });
  runInContext(WORKER, context);
  return {
    async ask(message) {
      context.onmessage({ data: structuredClone(message) });
      return reply;
    },
    close() {},
  };
}
/** The same in a thread of its own, for code that may never end. */
async function openThread() {
  const start = `const { parentPort } = require("node:worker_threads");
    globalThis.postMessage = (message) => parentPort.postMessage(message);
    parentPort.on("message", (data) => onmessage({ data }));
    (0, eval)(${JSON.stringify(WORKER)});`;
  const worker = new Worker(start, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 512 } });
  let answer = () => {};
  worker.on("message", (reply) => answer(reply));
  worker.on("error", (error) => answer({ error: error.message }));
  return {
    ask: (message) =>
      new Promise((done) => {
        const timer = setTimeout(() => done({ late: true }), 5000);
        answer = (reply) => {
          clearTimeout(timer);
          done(reply);
        };
        worker.postMessage(message);
      }),
    close: () => worker.terminate(),
  };
}
const answer = (code) => `Here it is:\n\n\`\`\`javascript\n${code}\n\`\`\`\nDone.`;
const byName = (name) => checkedTasks.find(([, , fn]) => fn === name);

test("there are 12 different checked tasks", () => {
  for (const part of [0, 1, 2]) assert.equal(new Set(checkedTasks.map((task) => task[part])).size, 12);
});

for (const task of checkedTasks)
  test(`${task[0]}: a correct solution passes, a useless one does not`, async () => {
    const good = await check(answer(solutions[task[2]]), task, openHere);
    assert.deepEqual(good.failures, []);
    assert.equal(good.passed, good.total);
    assert.ok(good.total >= 9);
    const bad = await check(answer(`function ${task[2]}() { return null; }`), task, openHere);
    assert.equal(bad.passed, 0);
  });

// Typical slips, each made in a correct solution: the tests have to notice.
const slips = {
  evaluateSheet: [["if (active.has(name)) fail(\"#CYCLE!\");", "if (active.has(name)) return 0;"], ["Math.floor((n - 1) / 26)", "Math.floor(n / 26)"]],
  fullMatch: [["!== no", "!== false"], ["b === undefined ? +a", "b === undefined ? Infinity"]],
  diff: [["if (item[0] === \"+\")", "if (item[0] === \"-\")"], ["return [...sorted, ...plus]", "return [...a.map((l) => [\"-\", l]), ...b.map((l) => [\"+\", l])]"]],
  solveSudoku: [["found.length > 1 ? \"multiple\" : ", ""]],
  nextRuns: [["time > start", "time >= start"], ["either ?", "true ?"], ["either ?", "false ?"], ["if (dow.has(7)) dow.add(0);", ""], ["b ??= step ? high : a", "b ??= a"]],
  query: [["hits.length || !left", "true"], ["a === null ? -1 : b === null ? 1", "a === null ? 1 : b === null ? -1"], ["x === null || y === null ? null : true", "true"], ["if (distinct)", "if (false)"]],
  exactDecimal: [["return [-n, d]", "return [n, d]"], ["seen.get(rest)) + \"(\"", "0) + \"(\""]],
  assign: [["if (j1 < 0) return null;", "if (j1 < 0) return [];"], ["v[j] -= delta", "v[j] -= 0"]],
  runLisp: [["child(f.env,", "child(env,"], ["run(rest[0], env) !== false ?", "run(rest[0], env) ?"]],
  inflate: [["s === 16 ? lengths.at(-1) : 0", "0"], ["at = Math.ceil(at / 8) * 8;", ""]],
  outline: [["if (now[k] !== was)", "if (now[k] && !was)"]],
  countMoves: [["else if (t === ep)", "else if (false)"], ["for (const q of \"qrbn\")", "for (const q of \"q\")"], ["for (const s of [from, to])", "for (const s of [from])"], ["&& !attacked(s + 1, !w)", ""], ["&& !board[s - 3]", ""]],
};
test("the tests notice typical slips", async () => {
  const waiting = Object.entries(slips).flatMap(([name, changes]) => changes.map((change) => [name, ...change]));
  const unnoticed = [];
  const work = async () => {
    for (let next; (next = waiting.pop()); ) {
      const [name, right, wrong] = next;
      assert.ok(solutions[name].includes(right), `${name}: ${right}`);
      const { passed, total } = await check(answer(solutions[name].replace(right, () => wrong)), byName(name), openThread);
      if (passed === total) unnoticed.push(`${name}: ${right} -> ${wrong}`);
    }
  };
  await Promise.all(Array.from({ length: 8 }, work));
  assert.deepEqual(unnoticed, []);
});

test("examples from the prompts hold", async () => {
  const run = async (name, ...args) => {
    const sandbox = await openHere();
    await sandbox.ask({ code: solutions[name], name });
    return (await sandbox.ask({ calls: [args] })).results[0];
  };
  assert.equal(await run("exactDecimal", "0.1(6)"), "0.1(6)");
  assert.deepEqual(await run("evaluateSheet", { A1: "=-2^2" }), { A1: -4 });
});

test("the packed data is what zlib makes of it", async () => {
  const [, , name, makeTests] = byName("inflate");
  assert.equal(name, "inflate");
  for (const [title, [[[bytes], expected]]] of makeTests()) assert.equal(expected([...inflateRawSync(Uint8Array.from(bytes))]), null, title);
});

test("the code is found in different kinds of answers", () => {
  const code = "function go() {}\n";
  assert.equal(findCode("```js\n" + code + "```", "go"), code);
  assert.equal(findCode("```js\nlet a;\n```\ntext\n```\nexport default " + code + "```\n```js\ngo();\n```", "go"), code);
  assert.equal(findCode(code, "go"), code);
  assert.equal(findCode("```js\nfunction go() {", "go"), "function go() {"); // cut off
  assert.equal(findCode("<think>```js\nconst go = 1;\n```</think>\n```js\n" + code + "```", "go"), code);
  assert.equal(findCode("I would write go() like this.", "go"), null);
  assert.equal(findCode("```js\nfunction gone() {}\n```", "go"), null);
});

test("an answer that cannot be run says why", async () => {
  const task = byName("diff");
  const failure = async (content, open = openHere) => (await check(content, task, open)).failures[0];
  assert.match(await failure("No idea."), /no code that defines diff/);
  assert.match(await failure("```js\nfunction diff(a, b) {"), /does not run/);
  assert.match(await failure(answer("function diff() { throw new Error('oops'); }")), /Nothing to do: oops/);
  const stuck = async () => ({ ask: async ({ code }) => (code ? { results: [] } : { late: true }), close() {} });
  assert.match(await failure(answer("function diff() { for (;;); }"), stuck), /no result after 10 s/);
});

test("results are compared by value", () => {
  assert.ok(same([1, { a: null }], [1, { a: null }]));
  assert.ok(same(0.1 + 0.2, 0.3));
  assert.ok(same(-0, 0));
  assert.ok(!same(197281, 197280));
  assert.ok(!same([1], { 0: 1 }));
  assert.ok(!same("1", 1));
  assert.ok(!same({ a: undefined }, { b: undefined }));
});
