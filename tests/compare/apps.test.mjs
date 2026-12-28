import assert from "node:assert/strict";
import { test } from "node:test";
import { appTasks, pageTests } from "../../llmdeck/static/compare/apps.mjs";
import { findPage, hasContent } from "../../llmdeck/static/compare/page.mjs";
import { appSlips, appSolutions } from "./app-solutions.mjs";

// The tests themselves need a browser.

test("every app task has tests that can travel as text", () => {
  for (const [name, prompt, tests] of [...appTasks, ["any page", "", pageTests]]) {
    assert.equal(new Set(tests.map(([title]) => title)).size, tests.length, name);
    for (const [title, run] of tests) assert.equal(typeof new Function(`return (${run})`)(), "function", `${name}: ${title}`);
    if (prompt) assert.match(prompt, /Return one HTML file/);
  }
});

test("a prompt names every id its tests use", () => {
  for (const [name, prompt, tests] of appTasks) {
    const used = tests.flatMap(([, run]) => [...String(run).matchAll(/(?:\$|click|type|press|shows)\("([a-z]+)"/g)].map((match) => match[1]));
    for (const id of used) assert.ok(prompt.includes(`"${id}"`), `${name}: ${id}`);
  }
});

test("every app task has a sample answer, and its slips change it", () => {
  for (const [name] of appTasks) {
    const found = findPage(`\`\`\`html\n${appSolutions[name]}\n\`\`\``, true);
    assert.ok(found.done && hasContent(found.html), name);
    for (const [right] of appSlips[name]) assert.ok(appSolutions[name].includes(right), `${name}: ${right}`);
  }
});
