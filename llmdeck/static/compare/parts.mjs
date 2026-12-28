// The first and the last part of a comparison: what will be built and how it is
// tested, and what came of it. Both get plain data, so it does not matter whether
// a model or a coding agent did the build in between.

const node = (tag, className, ...content) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.append(...content.filter(Boolean)); // leaves out empty texts too
  return element;
};

const panel = (className, title, ...content) => node("section", `panel ${className}`, node("h3", "", title), ...content);
/** A table from rows of texts; the first row is its head if `headed`. */
const table = (rows, headed) =>
  node("table", "", ...rows.map((row, i) => node("tr", "", ...row.map((text) => node(headed && !i ? "th" : "td", "", text)))));

/**
 * The setup: `name` and `text` of the task, the titles of its `tests`, the
 * `conditions` as `[label, value]`, and who takes part as `entries` of `{ name,
 * note, details }`, with the same `[label, value]` details for everyone.
 */
export function drawSetup(root, { name, text, tests, conditions = [], entries }) {
  const key = JSON.stringify([name, text, tests, conditions, entries]);
  if (root.dataset.key === key) return;
  root.dataset.key = key;
  root.style.setProperty("--rows", Math.max(8, tests.length));
  const labels = (entries[0]?.details ?? []).map(([label]) => label);
  root.replaceChildren(
    panel("task", name || "Task", text && node("p", text.length > 700 ? "long" : "", text), conditions.length && table(conditions)),
    panel(
      "tests",
      tests.length ? `${tests.length} tests` : "Tests",
      tests.length ? table(tests.map((title, i) => [String(i + 1), title])) : node("p", "", "This task has no tests."),
    ),
    panel(
      "entries",
      entries.length > 1 ? "Taking part" : "Model",
      table([["Name", "Variant", ...labels], ...entries.map((entry) => [entry.name, entry.note || "—", ...(entry.details ?? []).map(([, value]) => value)])], true),
    ),
  );
}

const SIGNS = { waiting: "·", running: "…", passed: "✓", failed: "✕" };

/**
 * The results: a card with the app for each of the `entries`, and below a table with
 * a column for each. An entry is `{ name, note, figures: [[label, value]], outcomes,
 * page }`; `page` says whether there is an app to show. A new `key` starts afresh;
 * with the same one only the texts change, so the apps in it keep running. Returns
 * the box for each entry's app.
 */
export function drawResults(root, { key, tests, entries }) {
  const shape = `${key}|${tests.length}|${entries.length}`;
  const apps = entries.some(({ page }) => page);
  if (root.dataset.key !== shape) {
    root.dataset.key = shape;
    root.style.setProperty("--columns", entries.length);
    root.style.setProperty("--rows", Math.max(7, tests.length + 2));
    const line = (className, head) => node("div", `line ${className}`, node("div", "title", head), ...entries.map(() => node("div", "cell")));
    root.replaceChildren(
      node(
        "div",
        "apps",
        ...entries.map(() => node("section", "panel", node("div", "top", node("h3"), node("span", "state")), apps ? node("div", "cell page") : null)),
      ),
      node(
        "section",
        "panel table",
        line("names", "Test"),
        ...tests.map((title) => line("test", title)),
        ...(entries[0]?.figures ?? []).map(([label]) => line("figure", label)),
      ),
    );
    root.classList.toggle("bare", !apps);
  }
  const cells = (selector) => [...root.querySelectorAll(selector)].map((line) => [...line.children].slice(1));
  const cards = [...root.querySelectorAll(".apps .panel")];
  const [names] = cells(".names");
  const checks = cells(".test");
  const figures = cells(".figure");
  entries.forEach(({ name, note, outcomes = [], figures: values }, i) => {
    const passed = outcomes.filter(({ state }) => state === "passed").length;
    const state = cards[i].querySelector(".state");
    cards[i].querySelector("h3").textContent = name;
    cards[i].querySelector("h3").title = note;
    state.textContent = outcomes.length ? `${passed} of ${tests.length} passed` : "Not tested";
    state.className = `state ${outcomes.length ? (passed === tests.length ? "good" : "") : "calm"}`;
    names[i].textContent = name;
    checks.forEach((line, n) => {
      const { state, problem } = outcomes[n] ?? {};
      line[i].className = `cell ${state ?? ""}`;
      line[i].title = problem ?? "";
      line[i].replaceChildren(node("i", "", SIGNS[state] ?? "—"), node("span", "", problem));
    });
    figures.forEach((line, n) => (line[i].textContent = values[n][1]));
  });
  return [...root.querySelectorAll(".apps .cell")];
}
