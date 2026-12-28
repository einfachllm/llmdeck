// The comparisons LLMDeck has kept.
const node = (tag, className, ...content) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.append(...content);
  return element;
};
const seconds = (value) => (value == null ? "—" : `${value.toFixed(value < 10 ? 2 : 1)} s`);

async function ask(url, options) {
  const response = await fetch(url, options);
  if (response.ok) return response.status === 204 ? null : response.json();
  const { detail } = await response.json().catch(() => ({}));
  throw new Error(typeof detail === "string" ? detail : `LLMDeck answered ${response.status}.`);
}

export const saveComparison = (body) =>
  ask("/api/comparisons", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const HEAD = ["Name", "Agent", "Recipe", "Host", "tok/s", "TTFT", "Time", "Tokens", "Calls", "Loading", "Tests"];
const AGENTS = { claude: "Claude Code", opencode: "OpenCode", kilo: "Kilo Code", pi: "Pi", omp: "oh-my-pi" }; // also of past results, whatever is installed
function rowOf(entry) {
  const passed = entry.tests.filter((test) => test.passed).length;
  const tests = node("td", "", entry.status !== "finished" ? entry.status : entry.tests.length ? `${passed} of ${entry.tests.length}` : "—");
  tests.title = entry.error || entry.tests.filter((test) => !test.passed).map(({ title, problem }) => `${title}: ${problem}`).join("\n");
  const cells = [
    entry.name,
    entry.agent ? `${AGENTS[entry.agent] ?? entry.agent} ${entry.agent_version}` : "—",
    `${entry.recipe_name}${entry.version ? ` v${entry.version}` : ""}`,
    entry.host_name,
    entry.tps == null ? "—" : `${entry.estimated ? "≈ " : ""}${entry.tps.toFixed(1)}`,
    seconds(entry.ttft),
    seconds(entry.elapsed),
    entry.tokens ?? "—",
    entry.calls ?? "—",
    seconds(entry.load_seconds),
  ];
  return node("tr", "", ...cells.map((text) => node("td", "", String(text))), tests);
}

/** Fills the dialog with the kept comparisons, newest first, and opens it. */
export async function showHistory(dialog) {
  const list = dialog.querySelector(".list");
  list.replaceChildren(node("p", "", "Loading…"));
  if (!dialog.open) dialog.showModal();
  try {
    const [all, me] = await Promise.all([ask("/api/comparisons"), ask("/api/auth/me")]);
    const mayDelete = me.role === "admin";
    list.replaceChildren(
      ...all.map((comparison) => {
        const { id, task, prompt, created_at: at, entries } = comparison;
        const title = node("h3", "", task || prompt.slice(0, 80));
        title.title = prompt;
        const top = node("header", "", title, node("span", "", new Date(at).toLocaleString()));
        if (mayDelete) {
          const button = node("button", "", "Delete");
          button.type = "button";
          button.addEventListener("click", async () => {
            if (!confirm("Delete this comparison?")) return;
            try {
              await ask(`/api/comparisons/${id}`, { method: "DELETE" });
              await showHistory(dialog);
            } catch ({ message }) {
              alert(message);
            }
          });
          top.append(button);
        }
        return node("article", "", top, node("table", "", node("tr", "", ...HEAD.map((text) => node("th", "", text))), ...entries.map(rowOf)));
      }),
      ...(all.length ? [] : [node("p", "", "Nothing yet. Every finished comparison is kept here.")]),
    );
  } catch ({ message }) {
    list.replaceChildren(node("p", "", message));
  }
}
