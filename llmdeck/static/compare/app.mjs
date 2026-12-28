import { addVersion, PAGE_RULE, pageOf, runAgent, savedPage } from "./agent.mjs";
import { appTasks, pageTests } from "./apps.mjs";
import { checkPage } from "./apptest.mjs";
import { check } from "./check.mjs";
import { openFrame } from "./frame.mjs";
import { showHistory, saveComparison } from "./history.mjs";
import { CODE, checkedTasks } from "./checked.mjs";
import { bucketSize, buckets, estimateTokens, measure, newPieces, together } from "./measure.mjs";
import { findPage, hasContent } from "./page.mjs";
import { drawResults, drawSetup } from "./parts.mjs";
import { record } from "./recorder.mjs";
import { agentsState, installAgents, listRecipes, load, reasoningFields, stream, warmUp } from "./stream.mjs";
import { DRAWING, pageTasks, RULES, tasks } from "./tasks.mjs";
import { phases, timeAxis } from "./timeline.mjs";

const $ = (selector, within = document) => within.querySelector(selector);
const stage = $("#stage");
const promptBox = $("#prompt");
const dialog = $("#settings");
const MAX_BARS = 42; // what fits the chart's width
const ROW_CHARS = 74; // what fits a line of the side-by-side layout

// ---- Settings: they stay in the browser.
const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem("llm.compare")) ?? {};
  } catch {
    return {};
  }
})();
const settings = {
  prompt: appTasks[0][1],
  hidePrompt: false,
  temperature: "0",
  maxTokens: "",
  layout: "dashboard", // or "bands" or "columns"
  view: "page", // or "text"
  headline: "",
  streams: "1", // for each model
  order: "turns", // or "together"
  format: "wide", // or "tall"
  videoSpeed: "1",
  ...saved,
  ends: [0, 1, 2].map((i) => ({ recipe: "", agent: "", label: "", note: "", credit: "", reasoning: "", ...saved.ends?.[i] })),
};
function save() {
  try {
    localStorage.setItem("llm.compare", JSON.stringify(settings));
  } catch {
    // Storage may be off; the values still hold for this page.
  }
}
let recipes = []; // the models LLMDeck knows
let engines = {}; // framework: name
let role = "member"; // of who is logged in
let sandbox = { docker: false, installed: false, installing: false, agents: [] }; // of the coding agents
const agentOf = (id) => sandbox.agents.find((agent) => agent.id === id);
const recipeOf = (id) => recipes.find((recipe) => String(recipe.id) === String(id));
const targets = () =>
  settings.ends.flatMap((end) => {
    // Agents are compared on the same model: without a recipe, one uses the first model.
    const recipe = recipeOf(end.recipe) ?? (end.agent ? recipeOf(settings.ends[0].recipe) : undefined);
    return recipe ? [{ ...end, recipe: recipe.id, ...recipeNames(recipe) }] : [];
  });
/** With an agent on screen the time decides: its tok/s would count its tools as well. */
const timed = () => runs.some((run) => run.target.agent);
const recipeNames = ({ name, framework }) => ({ model: name, engine: engines[framework] ?? framework });

/** How many streams each of `count` models gets. Four in all: a browser keeps at
 * most six connections to one host, and Live page needs some of them. */
const streamsEach = (count) => (inParts(count) || targets().some(({ agent }) => agent) ? 1 : Math.min(Number(settings.streams), count > 1 ? 2 : 4));
/** The dashboard has room for three models and is always used for them. */
const inParts = (count) => count > 2 || settings.layout === "dashboard";
const levelOf = ({ reasoning }) => ({ "": "server default", none: "off" })[reasoning] ?? reasoning;
/** The settings the models run with, as shown on screen. */
function describeTerms() {
  const levels = targets().map(levelOf);
  const count = levels.length;
  const { temperature, maxTokens } = settings;
  const streams = streamsEach(count);
  return [
    count > 1 && `Same prompt${settings.order === "together" ? "" : ", one after another"}`,
    `temperature ${temperature.trim() || "server default"}`,
    `reasoning ${[...new Set(levels)].join(" vs ")}`,
    `max tokens ${maxTokens.trim() || "server default"}`,
    streams > 1 && `${streams} streams${count > 1 ? " each" : ""}`,
  ]
    .filter(Boolean)
    .join("  ·  ");
}

// ---- State. A run: { target, model, status, pieces, now, result, error, verdict }
// An agent's run also has { log, versions, calls, steps, tokens, estimated }: see work().
// `loadMs` is how long LLMDeck took to load the model, `version` that of its recipe.
let runs = []; // the streams of one model share its target and stand together
let terms = ""; // of the runs on screen
let countdown = null; // seconds until a recorded run starts
let enlarged = null; // the run whose window fills the stage
let current = null; // the promise of the latest run
let abort = null;
let ended = -Infinity; // when the last run finished
// The dashboard goes through three parts: "setup", "build" and "results".
let part = "setup";
let asked = ""; // the prompt of the runs on screen
let proof = null; // and how their answers are tested, see proofOf
let proving = null; // the runs whose tests are being watched
let round = 0;
let loading = null; // the name of the model that is being loaded
const running = () => runs.some(({ status }) => ["queued", "loading", "running"].includes(status));
const idle = (target) => ({ target, model: target.model, status: "idle", pieces: [], now: 0, result: {} });

const lineup = () => {
  const all = targets();
  return all.flatMap((target) => Array.from({ length: streamsEach(all.length) }, () => idle(target)));
};

function reset() {
  if (running() || proving) return;
  runs = lineup();
  part = "setup";
  proof = null;
  render();
}

/** How answers to `prompt` are tested, or null: `titles` of the tests, and either the
 * checked `task` or the tests of a `page`. */
function proofOf(prompt) {
  const task = checkedTasks.find(([, text]) => text === prompt);
  // An agent leaves files, not one answer with the function in it.
  if (task && targets().some(({ agent }) => agent)) return null;
  if (task) return { titles: task[3]().map(([title]) => title), task };
  const app = appTasks.find(([, text]) => text === prompt);
  const page = app?.[2] ?? (settings.view === "page" && inParts(targets().length) ? pageTests : null);
  return page && { titles: page.map(([title]) => title), page };
}

/** Tests the finished answer. The tests of a page can be watched in `box`. */
async function judge(run, { titles, task, page }, box) {
  const outcomes = (state) => titles.map((title) => ({ title, state, problem: null }));
  run.verdict = { pending: true, outcomes: outcomes(task ? "running" : "waiting") };
  render();
  const content = run.result.content ?? "";
  const html = page && (run.versions ? savedPage(run.versions) : findPage(content, true)?.html);
  try {
    if (page && !html) throw new Error(run.versions ? "The agent has not saved a page." : "The answer has no web page.");
    run.verdict = task
      ? await check(content, task)
      : await checkPage(html, page, {
          box,
          alive: () => runs.includes(run),
          onOutcome(outcomes) {
            run.verdict = { pending: true, outcomes };
            render();
          },
        });
  } catch (error) {
    const failed = outcomes("failed");
    failed[0].problem = error.message;
    run.verdict = { passed: 0, total: titles.length, failures: [error.message], outcomes: failed };
  }
  if (run.result.cutOff && run.verdict.failures.length) run.verdict.failures.unshift("The answer was cut off by the token limit. Raise Max tokens in the settings.");
  render();
}

/** Runs the agent of a run on its task. Its clock starts when it first asks the model and stops with the last
 * thing that came of it: how long its program takes to start and to end says nothing about its work, and in the
 * sandbox some wait there for servers they cannot reach. */
async function work(run, { prompt, options, signal }) {
  Object.assign(run, { began: null, log: [], versions: [], calls: 0, steps: [], tokens: 0 });
  let waiting = true; // for the first text of a call
  let counted = 0; // tokens of the calls that are complete
  let open = 0; // an estimate for those that are running
  let last = 0;
  try {
    await runAgent({
      recipe: run.target.recipe,
      agent: run.target.agent,
      prompt: settings.view === "page" || proof?.page ? prompt + PAGE_RULE : prompt,
      options,
      signal,
      onVersion: (version) => (run.version = version),
      onEvent(event) {
        run.began ??= performance.now();
        const at = (last = performance.now() - run.began);
        if (event.call) {
          run.calls++;
          waiting = true;
        } else if (event.usage) {
          counted += event.usage.tokensOut;
          open = 0;
        } else if (event.text) {
          const tokens = estimateTokens(event.text);
          open += tokens;
          run.pieces.push({ at, ...event, tokens });
          // Between two calls the agent works on its own, such as running a command.
          if (waiting) run.steps.push({ at, kind: "waiting" });
          waiting = false;
          run.steps.push({ at, kind: event.kind });
          const latest = run.log.at(-1);
          if (latest?.kind === event.kind) latest.text += event.text;
          else run.log.push({ ...event });
        } else addVersion(run.versions, event);
        run.tokens = counted + open;
        run.estimated = open > 0;
      },
    });
  } finally {
    run.now = last;
  }
}

/** What else would be stopped to load the models, and whether that is fine. */
async function mayLoad() {
  if (settings.order !== "turns") return true;
  await refresh();
  const chosen = targets().map(({ recipe }) => recipeOf(recipe));
  const hosts = new Set(chosen.filter(({ status }) => status !== "ready").map((recipe) => recipe.host_id));
  const others = recipes.filter((recipe) => ["ready", "running", "starting", "loading"].includes(recipe.status) && hosts.has(recipe.host_id) && !chosen.includes(recipe));
  return !others.length || confirm(`Loading these models stops ${others.map(({ name }) => name).join(" and ")}. Go on?`);
}

/** Resolves when every answer is complete and checked. */
const start = () => (running() ? current : (current = go()));
async function go() {
  await compare();
  // What was stopped by hand is not a result.
  if (!abort?.signal.aborted && runs.some(({ status }) => status === "finished")) await keep();
}
async function compare() {
  const prompt = promptBox.value.trim();
  if (!prompt) return;
  if (!targets().length) return dialog.open || dialog.showModal();
  const tests = proofOf(prompt);
  const parted = inParts(targets().length);
  const mine = lineup().map((run) => ({ ...run, status: "queued" }));
  const { order } = settings;
  const number = (value) => (value.trim() === "" ? undefined : Number(value));
  const options = { temperature: number(settings.temperature), max_tokens: number(settings.maxTokens) }; // the same for all, also after a pause
  const judging = [];
  runs = mine;
  asked = prompt;
  proof = tests;
  proving = null;
  part = "build";
  round++;
  terms = describeTerms();
  const { signal } = (abort = new AbortController());
  const fail = (run, error) => {
    run.status = signal.aborted ? "stopped" : "failed";
    if (signal.aborted) return;
    run.error = error instanceof TypeError ? "The connection to LLMDeck broke." : error.message;
  };
  render();
  /** Loads the model of `some` and warms it up. */
  const prepare = async (some) => {
    const [run] = some;
    const { recipe } = run.target;
    loading = nameOf(run);
    render();
    try {
      const from = performance.now();
      if (order === "turns") await load(recipe, signal);
      const took = performance.now() - from;
      if (took > 1500) for (const own of some) own.loadMs = took; // less is only the question whether it is ready
      await warmUp(recipe, signal);
    } catch (error) {
      for (const own of some) fail(own, error);
    } finally {
      loading = null;
    }
  };
  const elapsed = (run) => performance.now() - run.began;
  const ask = async (run) => {
    if (run.status !== "running") return;
    try {
      const body = { ...options, ...reasoningFields(run.target.reasoning) };
      if (run.target.agent) await work(run, { prompt, options: body, signal });
      else await stream({
        recipe: run.target.recipe,
        signal,
        body: { messages: [{ role: "user", content: prompt }], ...body },
        onSend() {
          run.began = performance.now();
        },
        onVersion: (version) => (run.version = version),
        onUpdate(next) {
          run.pieces.push(...newPieces(run.pieces.length ? run.result : undefined, next, elapsed(run)));
          run.result = next;
        },
      });
      run.status = "finished";
    } catch (error) {
      fail(run, error);
    }
    // A finished run ends at its last text: closing the stream is not decoding.
    if (!run.target.agent) run.now = run.status === "finished" && run.pieces.length ? run.pieces.at(-1).at : elapsed(run);
    if (tests && !parted && run.status === "finished") judging.push(judge(run, tests));
  };
  // A tick without new text still moves the clock, so a stall shows.
  const timer = setInterval(() => {
    for (const run of mine) if (run.status === "running" && run.began) run.now = elapsed(run);
    render();
  }, 100);
  /** Runs what has its turn at the same moment. */
  const take = async (some) => {
    for (const run of some) run.status = "loading";
    // Loading and warming up are over before any clock starts.
    for (const group of groups()) if (some.includes(group[0]) && !signal.aborted) await prepare(group);
    const ready = some.filter(({ status }) => status === "loading");
    if (signal.aborted) return;
    for (const run of ready) Object.assign(run, { status: "running", began: performance.now() });
    await Promise.all(ready.map(ask));
  };
  if (order === "together") await take(mine);
  else for (const some of groups()) if (!signal.aborted) await take(some);
  if (signal.aborted) for (const run of mine) if (["queued", "loading"].includes(run.status)) run.status = "stopped";
  clearInterval(timer);
  ended = performance.now();
  render();
  await Promise.all(judging);
  if (!parted || !tests || signal.aborted || !mine.some(({ status }) => status === "finished")) return;
  await new Promise((done) => setTimeout(done, DONE_MS));
  if (runs !== mine) return;
  proving = mine;
  part = "results";
  render();
  const boxes = $("#results").querySelectorAll(".apps .cell");
  await Promise.all(mine.map((run, i) => run.status === "finished" && judge(run, tests, boxes[i])));
  if (proving === mine) proving = null;
  render();
}
const DONE_MS = 2000; // how long the finished build stays before the results

/** Saves what came of the comparison in LLMDeck. */
async function keep() {
  const number = (value) => (value.trim() === "" ? null : Number(value));
  const seconds = (ms) => (ms == null ? null : Math.round(ms) / 1000);
  const entries = groups().map((group) => {
    const [run] = group;
    const speed = group.length > 1 ? together(group) : measure(run.pieces, run.now, run.result);
    const began = group.some(({ pieces }) => pieces.length);
    const { agent } = run.target;
    return {
      recipe_id: Number(run.target.recipe),
      version: run.version ?? null,
      name: nameOf(run).slice(0, 200),
      note: noteOf(run).slice(0, 200),
      reasoning: run.target.reasoning,
      agent,
      agent_version: agentOf(agent)?.version ?? "",
      calls: agent ? (run.calls ?? 0) : null,
      status: run.status,
      error: (run.error ?? "").slice(0, 500),
      tps: agent ? null : speed.average,
      ttft: began && !agent ? seconds(group.length > 1 ? slowestStart(group) : speed.waitingMs) : null,
      elapsed: began ? seconds(group.length > 1 ? speed.now : run.now) : null,
      load_seconds: seconds(run.loadMs),
      tokens: began ? (agent ? run.tokens : speed.tokens) : null,
      estimated: agent ? Boolean(run.estimated) : speed.estimated,
      tests: (run.verdict?.outcomes ?? []).map(({ title, state, problem }) => ({ title, passed: state === "passed", problem: (problem ?? "").slice(0, 500) })),
    };
  });
  try {
    await saveComparison({ task: taskOf(asked)?.[0] ?? "", prompt: asked, temperature: number(settings.temperature), max_tokens: number(settings.maxTokens), order: settings.order, entries });
  } catch (error) {
    alert(`The comparison could not be saved: ${error.message}`);
  }
}
/** The known task with this prompt. */
const taskOf = (prompt) => [...tasks, ...pageTasks, ...appTasks, ...checkedTasks].find(([, text]) => text === prompt);

/** A task's prompt without the rules that all tasks of its kind share. */
const brief = (prompt) => [RULES, DRAWING, CODE].reduce((text, rules) => text.replace(rules, ""), prompt);
const noteOf = (run) => run.target.note.trim() || (run.target.agent ? run.model : run.target.engine);
const entryOf = (run) => ({ name: nameOf(run), note: noteOf(run) });

/** Shows the setup or the results instead of the build. */
function showPart(shown, speeds) {
  $("#setup").hidden = shown !== "setup";
  $("#results").hidden = shown !== "results";
  stage.hidden = shown !== "build";
  $("#timeline").hidden = shown !== "build" || !inParts(runs.length);
  if (shown === "setup") {
    const prompt = runs.some(({ status }) => status !== "idle") ? asked : promptBox.value.trim();
    const known = taskOf(prompt);
    drawSetup($("#setup"), {
      name: known?.[0] ?? "",
      text: settings.hidePrompt ? "" : brief(prompt),
      tests: proofOf(prompt)?.titles ?? [],
      conditions: [
        ["Temperature", settings.temperature.trim() || "server default"],
        ["Max tokens", settings.maxTokens.trim() || "server default"],
        ...(runs.length > 1 ? [["Order", settings.order === "together" ? "all at once" : "one after another, LLMDeck loads each"]] : []),
        ...(proofOf(prompt)?.page ? [["Page width", "1280 px, and 390 px as on a phone"]] : []),
      ],
      entries: runs.map((run) => ({
        ...entryOf(run),
        details: [
          ...(timed() ? [["Coding agent", agentName(run) ? `${agentName(run)} ${agentOf(run.target.agent)?.version ?? ""}` : "none"]] : []),
          ["Recipe", run.model],
          ["Reasoning", levelOf(run.target)],
        ],
      })),
    });
  } else if (shown === "results")
    drawResults($("#results"), {
      key: round,
      tests: proof.titles,
      entries: runs.map((run, i) => ({
        ...entryOf(run),
        page: Boolean(proof.page),
        outcomes: run.verdict?.outcomes,
        figures: [
          ["Time", run.status === "finished" ? time(run.now) : run.status],
          ...(timed()
            ? [["Model calls", String(run.calls ?? 1)]]
            : [
                ["tok/s", about(speeds[i], one(speeds[i].average))],
                ["TTFT", run.pieces.length ? time(speeds[i].waitingMs) : "—"],
              ]),
          ["Tokens", run.target.agent ? about(run, String(run.tokens ?? 0)) : about(speeds[i], String(speeds[i].tokens))],
          ...(runs.some(({ loadMs }) => loadMs) ? [["Loading, not counted", time(run.loadMs)]] : []),
        ],
      })),
    });
}

// ---- Rendering
const one = (value) => (value == null ? "—" : value.toFixed(1));
const time = (value) => (value == null ? "—" : value < 1000 ? `${Math.round(value)} ms` : `${one(value / 1000)} s`);
/** A total time for the big number: `[figure, unit]`. */
const clock = (ms) => {
  if (ms < 99_950) return [one(ms / 1000), "s"];
  const seconds = Math.round(ms / 1000);
  return [`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`, "min"];
};
const agentName = (run) => agentOf(run.target.agent)?.name ?? run.target.agent;
const nameOf = (run) => run.target.label.trim() || agentName(run) || run.model;
const node = (tag, className, text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
};
const put = (element, text) => {
  if (element.textContent !== text) element.textContent = text;
};

/** Shrinks a long name until it fits beside or above the speed. */
function fit(name) {
  const key = `${name.textContent}|${name.clientWidth}|${stage.className}`;
  if (name.dataset.key === key) return;
  name.dataset.key = key;
  name.style.setProperty("--fit", 1);
  const ratio = name.clientWidth / name.scrollWidth;
  if (ratio < 1) name.style.setProperty("--fit", Math.max(0.4, ratio * 0.98));
}

function flowing(run) {
  if (run.log) return run.log.map(({ kind, text }) => node("span", kind === "reasoning" ? "think" : "", text));
  const { reasoning, content } = run.result;
  return [reasoning && node("span", "think", content ? `${reasoning}\n\n` : reasoning), content && node("span", "", content)].filter(Boolean);
}

/** The side-by-side layout: one line per slice of time, so its length is the speed. */
function lines(run, slice, box) {
  const rows = [];
  for (const { at, kind, text } of run.pieces) {
    const row = (rows[Math.floor(at / slice)] ??= { reasoning: "", content: "" });
    row[kind] += text;
  }
  const fits = Math.max(1, Math.floor(box.clientHeight / (3.3 * parseFloat(getComputedStyle(document.documentElement).fontSize))));
  const from = Math.max(Math.floor((run.pieces[0]?.at ?? 0) / slice), rows.length - fits);
  return Array.from({ length: Math.max(0, rows.length - from) }, (_, i) => {
    const line = node("div", "row");
    for (const [kind, text] of Object.entries(rows[from + i] ?? {}))
      if (text) line.append(node("span", kind === "reasoning" ? "think" : "", text.replace(/\s+/g, " ")));
    return line;
  });
}

/** Passes what is new of the run's page on to its frame. Whether to show it. */
function feedPage(run) {
  const over = run.status !== "running";
  const found = run.versions ? pageOf(run.versions) : findPage(run.result.content ?? "", over);
  if (!found) return false;
  // Every version of an agent's page starts afresh.
  if (run.page && run.page.version !== found.version) run.page = null;
  const page = (run.page ??= { html: "", ended: false, shown: false, write: null, version: found.version });
  const more = found.html.slice(page.html.length);
  if (more) {
    page.html += more;
    page.write?.(more);
  }
  if (!page.ended && (found.done || over)) {
    page.ended = true;
    page.write?.(null);
  }
  page.shown ||= hasContent(found.html);
  return page.shown;
}

/** Puts the run's page into `box`, laid out for a desktop and scaled to fit. */
function showPage(box, run) {
  if (box.firstChild !== run.page.frame || !run.page.frame) {
    const { frame, write } = openFrame(`Page by ${nameOf(run)}`);
    Object.assign(run.page, { frame, write });
    box.replaceChildren(frame);
    write(run.page.html);
    if (run.page.ended) write(null);
  }
  const width = (runs.length > 1 && run !== enlarged) || settings.format === "tall" ? 1280 : 1760;
  const scale = box.clientWidth / width;
  const { style } = box.firstChild;
  style.width = `${width}px`;
  style.height = `${Math.ceil(box.clientHeight / scale)}px`;
  style.transform = `scale(${scale})`;
}

const PHASES = { waiting: "Waiting", reasoning: "Thinking", content: "Writing" };

/** Draws a bar for each run, all on one axis. */
function showTimeline(root) {
  const axis = timeAxis(Math.max(0, ...runs.map((run) => run.now)), running());
  const share = (ms) => `${(ms / axis.end) * 100}%`;
  const rows = runs.map((run) => {
    const track = node("div", `track ${run.status}`);
    track.append(
      ...phases(run.steps ?? run.pieces, run.now).map(({ kind, from, to }) => {
        const bar = node("i", kind);
        bar.style.width = share(to - from);
        return bar;
      }),
    );
    const row = node("div", "row");
    row.append(node("span", "who", nameOf(run)), track, node("span", "took", run.now ? time(run.now) : "—"));
    return row;
  });
  const marks = node("div", "marks");
  for (let at = 0; at <= axis.end; at += axis.step) {
    const mark = node("span", "", `${at / 1000} s`);
    mark.style.left = share(at);
    marks.append(mark);
  }
  const legend = node("p", "legend");
  legend.append(...Object.entries(PHASES).map(([kind, name]) => node("span", kind, name)), node("span", "done", "Done"));
  root.replaceChildren(node("h3", "", "Timeline"), ...rows, marks, legend);
}

/** What a run is doing, in a word: `[text, class]`. */
function stateOf(run) {
  if (run.verdict) return run.verdict.pending ? ["Testing", ""] : [`${run.verdict.passed} of ${run.verdict.total} passed`, solved(run) ? "good" : ""];
  if (run.status === "running" && !run.began) return ["Starting", ""];
  if (run.status === "running") return [PHASES[(run.steps ?? run.pieces).at(-1)?.kind ?? "waiting"], ""];
  return { idle: ["Ready", "calm"], queued: ["Queued", "calm"], loading: ["Loading", ""], finished: ["Done", "good"], stopped: ["Stopped", "calm"], failed: ["Failed", "bad"] }[run.status];
}

/** The runs of each model. */
function groups() {
  const all = new Map();
  for (const run of runs) all.set(run.target, [...(all.get(run.target) ?? []), run]);
  return [...all.values()];
}

/** Gives `parent` exactly `count` children made from a template. */
function fill(parent, count, template) {
  while (parent.children.length > count) parent.lastElementChild.remove();
  while (parent.children.length < count) parent.append($(template).content.cloneNode(true));
  return [...parent.children];
}

/** Shows a run's answer in `box`, as its page or as the text `body` makes of it. */
function showAnswer(box, run, body = flowing) {
  const live = run?.status === "running";
  const frame = $(".page", box);
  const paged = settings.view === "page" && run !== undefined && feedPage(run);
  frame.hidden = !paged;
  if (!paged && !run?.page) {
    frame.replaceChildren();
  }
  const text = $(".text", box);
  // The code strip has done its work once the page is complete.
  text.hidden = paged && !live && !run.error;
  if (paged) showPage(frame, run); // measures the room the strip leaves
  const follow = live || text.scrollHeight - text.scrollTop - text.clientHeight < 40;
  text.setAttribute("aria-label", `Answer: ${run ? nameOf(run) : ""}`);
  const parts = run ? body(run, text) : [];
  if (live && parts.length) parts.at(-1).classList.add("cursor");
  if (run?.error) parts.push(node("p", "error", run.error));
  for (const failure of run?.verdict?.failures ?? []) parts.push(node("p", "error", `✗ ${failure}`));
  text.replaceChildren(...parts);
  if (follow) text.scrollTop = text.scrollHeight;
}

const solved = ({ verdict }) => verdict?.total > 0 && verdict.passed === verdict.total;
const testsOf = (run) => `${solved(run) ? "✓" : "✗"} ${run.verdict.passed} of ${run.verdict.total}`;
const mark = (ok) => (ok ? "pass" : "fail");
const about = (speed, text) => (speed?.estimated && text !== "—" ? `≈ ${text}` : text);
const slowestStart = (group) => Math.max(...group.map((run) => measure(run.pieces, run.now, run.result).waitingMs));
/** The mean speed of a model's streams, each on its own. */
const perStream = (group) => {
  const rates = group.map((run) => measure(run.pieces, run.now, run.result).average).filter((rate) => rate != null);
  return rates.length ? rates.reduce((sum, rate) => sum + rate, 0) / rates.length : null;
};

/** What stands below the name: `[label, figure, class]`. */
function factsOf(group, speed) {
  const [run] = group;
  const began = run && !["idle", "queued", "loading"].includes(run.status);
  const live = group.some(({ status }) => status === "running");
  if (group.length > 1) {
    const facts = [
      ["per stream", began ? about(speed, one(perStream(group))) : "—"],
      ["slowest TTFT", began && group.every(({ pieces }) => pieces.length) ? time(slowestStart(group)) : "—"],
      ["tokens", began ? about(speed, String(speed.tokens)) : "—"],
      ["time", began ? time(speed.now) : "—"],
    ];
    const judged = group.filter(({ verdict }) => verdict);
    if (judged.some(({ verdict }) => verdict.pending)) facts.push(["tests", "running"]);
    else if (judged.length) facts.push(["solved", `${judged.filter(solved).length} of ${group.length}`, mark(group.every(solved))]);
    return facts;
  }
  if (run?.target.agent) {
    const facts = [
      ["tokens", began ? about(run, String(run.tokens ?? 0)) : "—"],
      ["model calls", began ? String(run.calls ?? 0) : "—"],
    ];
    if (settings.view === "page" && began && !live) {
      const saved = savedPage(run.versions ?? []) !== null;
      facts.push(["page", saved ? "✓" : "✗", mark(saved)]);
    }
    if (run.verdict) facts.push(run.verdict.pending ? ["tests", "running"] : ["tests", testsOf(run), mark(solved(run))]);
    if (run.status === "stopped" || run.status === "failed") facts.push(["", run.status]);
    return facts;
  }
  const facts = [
    ["TTFT", run?.pieces.length ? time(speed.waitingMs) : "—"],
    ["peak", began ? about(speed, one(speed.peak?.rate)) : "—"],
    ["tokens", began ? about(speed, String(speed.tokens)) : "—"],
    timed() ? ["tok/s", began ? about(speed, one(speed.average)) : "—"] : ["time", began ? time(run.now) : "—"],
  ];
  if (live && settings.format !== "tall") facts.push(["now", about(speed, one(speed.live))]);
  if (run?.verdict?.pending) facts.push(["tests", "running"]);
  else if (run?.verdict) facts.push(["tests", testsOf(run), mark(solved(run))]);
  if (run?.status === "stopped" || run?.status === "failed") facts.push(["", run.status]);
  return facts;
}

const BESIDE = ["peak", "now", "tests", ""]; // facts a dashboard has no tile for
function render() {
  const asPage = settings.view === "page";
  const tall = settings.format === "tall";
  document.documentElement.classList.toggle("tall", tall);
  const models = groups();
  if (!runs.includes(enlarged)) enlarged = null;
  const multi = models.some((group) => group.length > 1);
  // Two pages need the height, so in a wide frame they stand side by side.
  const parted = models.length > 0 && !multi && (proving !== null || inParts(models.length));
  const shown = parted ? part : "build";
  const layout = parted ? "dashboard" : models.length < 2 ? "single" : tall ? "bands" : asPage ? "columns" : settings.layout;
  const asLines = layout === "columns" && !asPage && !multi;
  document.documentElement.classList.toggle("parted", parted);
  stage.className = [layout, asPage && "pages", multi && "multi"].filter(Boolean).join(" ");
  const speeds = models.map((group) => (group.length > 1 ? together(group) : measure(group[0].pieces, group[0].now, group[0].result)));
  const longest = Math.max(1, ...runs.map((run) => run.now));
  for (const id of ["#brand", "#pick", "#parts", "#soon"]) $(id).hidden = !parted;
  promptBox.hidden = parted;
  for (const button of $("#parts").children) {
    button.setAttribute("aria-pressed", button.value === shown);
    button.disabled = proving !== null || (button.value === "results" && !runs.some(({ verdict }) => verdict));
  }
  put($("#soon"), parted && countdown !== null ? `Starts in ${countdown}` : "");
  $("#open").disabled = proving !== null;
  $("#pick").disabled = running() || proving !== null;
  const bucket = bucketSize(longest, MAX_BARS);
  const bars = multi || parted ? [] : models.map(([run], i) => buckets(run.pieces, run.now, speeds[i].scale, bucket));
  // Both models share one height scale and one line length.
  const top = Math.max(1, ...bars.flat().map((bar) => bar.rate));
  const chars = Math.max(0, ...speeds.map((speed) => (speed.peak?.rate ?? speed.live ?? 0) / (speed.perChar || 1)));
  const slice = [250, 200, 150, 100, 50, 25].find((ms) => (chars * ms * 1.2) / 1000 <= ROW_CHARS) ?? 10;

  showPart(shown, speeds);
  if (parted && shown === "build") showTimeline($("#timeline"));
  if (shown === "build") fill(stage, Math.max(1, models.length), "#lane").forEach((lane, i) => {
    const group = models[i] ?? [];
    const [run] = group;
    const speed = speeds[i];
    // The average from the first token on, live as well: it settles instead of
    // jumping, and the number at the end is the one that was on screen.
    const value = speed?.average;
    const [figure, unit] = timed() ? clock(run?.now ?? 0) : [one(value), "tok/s"];
    const resting = timed() ? !run?.now : value == null; // nothing measured: idle, waiting or failed
    lane.classList.toggle("running", group.some(({ status }) => status === "running"));
    lane.classList.toggle("rest", resting && !countdown);
    lane.classList.toggle("count", countdown !== null);
    put($(".name", lane), run ? nameOf(run) : "No model yet");
    put($(".where", lane), run ? noteOf(run) : "Choose a recipe in the settings");
    put($(".recipe", lane), run ? run.target.credit.trim() : "");
    put($(".num", lane), countdown !== null ? String(countdown) : resting ? "0.0" : figure);
    put($(".per", lane), unit);
    put($(".unit small", lane), resting ? "" : timed() ? "total time" : about(speed, group.length > 1 ? `${group.length} streams` : "average"));
    fit($(".name", lane));
    $(".facts", lane).replaceChildren(
      ...(parted ? [timed() ? ["total time", resting ? "—" : `${figure} ${unit}`] : ["tok/s", resting ? "—" : about(speed, one(value))], ...factsOf(group, speed).filter(([label]) => !BESIDE.includes(label))] : factsOf(group, speed)).map(([label, figure, kind]) => {
        const pair = node("div");
        pair.append(node("dt", "", label), node("dd", kind, figure));
        return pair;
      }),
    );

    // One stream has the lane to itself; several get a window each.
    const several = group.length > 1;
    const body = $(".body", lane);
    const windows = $(".windows", lane);
    windows.hidden = !several;
    $(".chart", lane).hidden = several || parted;
    const state = $(".head .state", lane);
    state.hidden = !parted;
    if (parted) {
      const [text, kind] = stateOf(run);
      put(state, text);
      state.className = `state ${kind}`;
    }
    const tiles = fill(windows, several ? group.length : 0, "#window");
    if (several) {
      $(":scope > .page", body).hidden = $(":scope > .text", body).hidden = true;
      $(":scope > .page", body).replaceChildren();
      tiles.forEach((tile, n) => {
        const own = group[n];
        const pace = measure(own.pieces, own.now, own.result);
        const big = own === enlarged;
        tile.run = own;
        tile.classList.toggle("big", big);
        put($(".title", tile), `${big ? `${nameOf(own)}, stream` : "Stream"} ${n + 1}`);
        put($(".zoom", tile), big ? "Close" : "Enlarge");
        put($(".rate", tile), pace.average == null ? "" : `${about(pace, one(pace.average))} tok/s`);
        const state = $(".state", tile);
        const judged = own.verdict && !own.verdict.pending;
        put(state, judged ? `tests ${testsOf(own)}` : own.verdict ? "tests running" : own.status === "failed" || own.status === "stopped" ? own.status : "");
        state.className = `state ${judged ? mark(solved(own)) : ""}`;
        showAnswer(tile, own);
      });
      return;
    }
    showAnswer(body, run, asLines ? (own, box) => lines(own, slice, box) : flowing);
    if (parted) return;

    const chart = $(".bars", lane);
    chart.setAttribute("aria-label", run?.pieces.length ? `Speed over time: average ${one(speed.average)}, peak ${one(speed.peak?.rate)} tokens per second` : "Speed over time");
    chart.replaceChildren(
      ...(bars[i] ?? []).map((bar) => {
        const element = node("i", bar.kind === "reasoning" ? "think" : "");
        element.style.height = `${(bar.rate / top) * 100}%`;
        return element;
      }),
    );
    const thinking = run?.pieces.some((piece) => piece.kind === "reasoning") ? ", grey is thinking" : "";
    const seconds = (asLines ? slice : bucket) / 1000;
    put(
      $("figcaption", lane),
      run?.pieces.length ? `${asLines ? "One line of text" : "One bar"} is ${seconds} s${thinking}` : "",
    );
  });
  if (runs.every((run) => run.status === "idle")) terms = runs.length ? describeTerms() : "";
  put($("#terms"), parted ? "" : terms); // the setup shows them
  put($("#headline"), settings.headline.trim());
  $("#headline").hidden = !settings.headline.trim();
  $("#turn").hidden = loading === null;
  if (loading) put($("#turn p"), settings.order === "turns" ? `LLMDeck is loading ${loading}. This is not part of any figure.` : `Warming up ${loading}.`);
  put($("#run"), running() ? "Stop" : "Run");
  $("#copy").hidden = !runs.length || !runs.every((run) => run.status === "finished" && !run.verdict?.pending);
}

/** One line per model and one with the settings, to paste into a post. */
function summary() {
  const results = groups().map((group) => {
    const [run] = group;
    const several = group.length > 1;
    const speed = several ? together(group) : measure(run.pieces, run.now, run.result);
    const credit = run.target.credit.trim();
    const { agent } = run.target;
    const note = [agent && `${agentOf(agent)?.version ?? ""} with ${run.model}`.trim(), run.target.note.trim(), credit && `recipe ${credit}`].filter(Boolean).join(", ");
    const figures = several
      ? [
          `${about(speed, one(speed.average))} tok/s with ${group.length} streams`,
          `${about(speed, one(perStream(group)))} per stream`,
          `slowest TTFT ${time(slowestStart(group))}`,
        ]
      : [`${about(speed, one(speed.average))} tok/s`, `peak ${about(speed, one(speed.peak?.rate))}`, `TTFT ${time(speed.waitingMs)}`];
    figures.push(`${about(speed, String(speed.tokens))} tokens`);
    if (timed()) figures.unshift(clock(run.now).join(" "));
    if (agent) figures.splice(1, Infinity, `${about(run, String(run.tokens ?? 0))} tokens`, `${run.calls} model calls`);
    if (run.verdict)
      figures.push(several ? `${group.filter(solved).length} of ${group.length} solved the task` : `${run.verdict.passed} of ${run.verdict.total} tests passed`);
    return `${nameOf(run)}${note ? ` (${note})` : ""}: ${figures.join(", ")}`;
  });
  return [...results, terms.replaceAll("  ·  ", ", ")].join("\n");
}

// ---- Controls
function enlarge(run) {
  enlarged = run;
  render();
  // The keys then go to the page, so a game in it can be played at once.
  $(".window.big .page:not([hidden]) iframe")?.focus();
}
addEventListener("message", ({ data, source }) => {
  if (data === "llmdeck: escape" && source && source === $(".window.big iframe")?.contentWindow) enlarge(null);
});
// A click anywhere in a small window enlarges it. A large one is there to be used,
// so only its top line closes it.
stage.addEventListener("click", ({ target }) => {
  const tile = target.closest(".window");
  if (!tile || ["idle", "queued", "loading"].includes(tile.run.status)) return;
  if (tile.run === enlarged) return target.closest(".top") && enlarge(null);
  if (getSelection().isCollapsed) enlarge(tile.run);
});
addEventListener("keydown", (event) => {
  if (!enlarged || dialog.open || event.target.closest?.("input, select, textarea")) return;
  const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
  if (event.key === "Escape") enlarge(null);
  else if (step) enlarge(runs.at((runs.indexOf(enlarged) + step) % runs.length));
});
promptBox.addEventListener("blur", () => (promptBox.scrollTop = 0));
const taskList = $("#task");
const promptEdit = $("#edit"); // the same prompt in the settings, for when it is hidden
const [engineering, visual, apps, checked] = taskList.querySelectorAll("optgroup");
for (const [group, list] of [[engineering, tasks], [visual, pageTasks], [apps, appTasks], [checked, checkedTasks]])
  group.append(...list.map(([name, text], i) => new Option(`${i + 1}. ${name}`, text)));
const pick = $("#pick"); // the same list on the dashboard
function setPrompt(text) {
  settings.prompt = text;
  for (const box of [promptBox, promptEdit]) if (box.value !== text) box.value = text;
  taskList.value = [...tasks, ...pageTasks, ...appTasks, ...checkedTasks].some((task) => task[1] === text) ? text : "";
  pick.value = taskList.value;
  save();
}
pick.append(...[...taskList.children].map((child) => child.cloneNode(true)));
setPrompt(settings.prompt);
for (const box of [promptBox, promptEdit, taskList]) box.addEventListener("input", () => {
    setPrompt(box.value);
    render();
  });
// A task is picked for what it shows, so the view follows it.
taskList.addEventListener("input", () => {
  if (!taskList.value) return;
  const view = $("[name=view]");
  view.value = [visual, apps].includes(taskList.selectedOptions[0].parentElement) ? "page" : "text";
  view.dispatchEvent(new Event("input"));
});
pick.addEventListener("input", () => {
  if (pick.value) {
    taskList.value = pick.value;
    taskList.dispatchEvent(new Event("input"));
    reset();
  } else {
    pick.value = taskList.value;
    dialog.showModal(); // where a prompt of one's own is written
    promptEdit.focus();
  }
});
const hide = $("#hide");
hide.checked = settings.hidePrompt;
document.body.classList.toggle("promptless", hide.checked);
hide.addEventListener("input", () => {
  settings.hidePrompt = hide.checked;
  document.body.classList.toggle("promptless", hide.checked);
  save();
  render();
});
promptBox.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  $("#bar").requestSubmit();
});
$("#bar").addEventListener("submit", (event) => {
  event.preventDefault();
  if (running()) abort.abort();
  // A click meant for Stop can land just after the end: it must not start over.
  else if (performance.now() - ended > 600) void mayLoad().then((may) => may && start()).catch(({ message }) => alert(message));
});
// ---- Recording: one click films a whole run and saves it.
const SETUP_S = 8; // how long the setup is shown, where there is one
const HOLD_MS = 3000; // how long the result stays at the end
const START_MS = 3000; // how much of the answer's start is never sped up
const MAX_START_MS = 10_000; // the same for a model that is slow to start
const SIZES = { wide: { width: 1920, height: 1080 }, tall: { width: 1080, height: 1350 } };
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
let recording = null;
const recButton = $("#rec");
const paceSign = $("#pace");

const shownPages = new WeakSet(); // windows of pages that have scrolled through
addEventListener("message", ({ data, source }) => data === "llmdeck: shown" && source && shownPages.add(source));
const pagesShown = () => [...document.querySelectorAll(".page:not([hidden]) iframe")].filter((frame) => frame.checkVisibility()).every((frame) => shownPages.has(frame.contentWindow));

/** Films a run from a countdown to its result. Leaves early if `mine` is stopped. */
async function film(mine) {
  const over = () => recording !== mine;
  if (!running()) {
    reset(); // the first picture must not show the last run
    for (countdown = inParts(runs.length) ? SETUP_S : 3; countdown > 0 && !over(); countdown--) {
      render();
      await wait(1000);
    }
    countdown = null;
    render();
    if (over()) return;
    void start();
  }
  // The start is in real time, until it has shown how the text comes in.
  let from = performance.now();
  let text = Infinity; // when the first text arrived
  while (running() && !over() && !(performance.now() - text >= START_MS) && performance.now() - from < MAX_START_MS) {
    if (loading !== null) from = performance.now();
    mine.hold(loading !== null);
    await wait(100);
    if (text === Infinity && runs.some((run) => run.pieces.length)) text = performance.now();
  }
  if (over()) return;
  if (running()) mine.pace(Number(settings.videoSpeed)); // the recorder keeps its last seconds slow
  while (running() && !over()) {
    mine.hold(loading !== null); // nobody wants to watch a model being loaded
    await wait(100);
  }
  mine.hold(false);
  if (over()) return;
  await wait(100); // the last figures get into the picture
  mine.pace(1);
  await Promise.race([current, mine.finished]); // the tests, in real time
  if (over()) return;
  await wait(100);
  // A finished page scrolls through once; a page that never says so must not
  // keep the recording going.
  for (let waited = 0; !pagesShown() && waited < 60_000 && !over(); waited += 200) await wait(200);
  // A window someone opens to show it keeps the recording going until it is closed.
  for (let held = 0; held < HOLD_MS && !over(); held = enlarged ? 0 : held + 100) await wait(100);
  mine.stop();
}

recButton.addEventListener("click", async () => {
  if (recording) return recording.stop();
  if (!promptBox.value.trim() || !targets().length) return dialog.showModal();
  if (!navigator.mediaDevices?.getDisplayMedia)
    return alert("The browser only records pages opened by https or on this computer itself (http://localhost). Open LLMDeck that way, for example with an SSH tunnel: ssh -L 8090:localhost:8090 <machine>");
  if (!(await mayLoad())) return;
  recButton.disabled = true; // while the browser asks
  let mine;
  try {
    mine = recording = await record({
      ground: getComputedStyle(document.body).backgroundColor,
      size: SIZES[settings.format],
      crop: () => document.body.getBoundingClientRect(),
      sign: paceSign,
      paced: settings.videoSpeed !== "1",
    });
  } catch (error) {
    // NotAllowedError: the person closed the browser's question.
    if (error.name !== "NotAllowedError") alert(`This browser cannot record the tab: ${error.message}`);
    return;
  } finally {
    recButton.disabled = false;
  }
  const idleTitle = recButton.title;
  const show = (on) => {
    document.body.classList.toggle("recording", on);
    // It only keeps the place; the recorder draws the sign into the video.
    put(paceSign, `Video at ${settings.videoSpeed}× speed`);
    paceSign.hidden = !on || settings.videoSpeed === "1";
    recButton.setAttribute("aria-pressed", on);
    recButton.title = on ? "Stop now and save the video" : idleTitle;
  };
  show(true);
  void film(mine);
  try {
    const { blob, extension } = await mine.finished;
    const link = node("a");
    link.href = URL.createObjectURL(blob);
    link.download = `llmdeck-compare-${new Date().toLocaleString("sv").replace(/\D+/g, "-")}.${extension}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  } catch (error) {
    alert(`The video could not be saved: ${error.message}`);
  } finally {
    recording = null;
    show(false);
  }
});
addEventListener("beforeunload", (event) => (recording || running()) && event.preventDefault());
$("#record").addEventListener("click", () => void document.documentElement.requestFullscreen());
/** The clipboard is only there on https and localhost; the old way works everywhere. */
async function copy(text) {
  if (navigator.clipboard) return navigator.clipboard.writeText(text);
  const area = Object.assign(node("textarea"), { value: text });
  document.body.append(area);
  area.select();
  document.execCommand("copy");
  area.remove();
}
$("#copy").addEventListener("click", async (event) => {
  await copy(summary());
  event.target.textContent = "Copied";
  setTimeout(() => (event.target.textContent = "Copy results"), 1500);
});
for (const button of $("#parts").children)
  button.addEventListener("click", () => {
    part = button.value;
    render();
  });
$("#open").addEventListener("click", () => dialog.showModal());
$("#history").addEventListener("click", () => showHistory($("#past")));

/** Shows whether the coding agents can be used, and offers to install them. */
function drawSandbox() {
  const { docker, installed, installing, progress, error } = sandbox;
  const wanted = settings.ends.some(({ agent }) => agent);
  $("#agents").hidden = installed || (!wanted && !installing && !error);
  const admin = role === "admin";
  $("#install").hidden = !docker || installing || !admin;
  put(
    $("#agents span"),
    !docker
      ? "Coding agents run in a sandbox made with Docker, and Docker does not answer on the machine of LLMDeck."
      : installing
        ? `Installing the coding agents. This takes a few minutes. ${progress.slice(0, 90)}`
        : error
          ? `The coding agents could not be installed. ${error}`
          : `The coding agents are not installed yet${admin ? ": a download of about 1.2 GB, which takes about 5 GB of disk space" : ". Ask an admin to do it here"}.`,
  );
}
async function watchInstall() {
  do {
    await wait(2000);
    sandbox = await agentsState().catch(() => sandbox);
    drawSandbox();
  } while (sandbox.installing);
}
$("#install").addEventListener("click", async () => {
  try {
    await installAgents();
    sandbox = { ...sandbox, installing: true, progress: "", error: "" };
    drawSandbox();
    void watchInstall();
  } catch ({ message }) {
    alert(message);
  }
});

/** Asks LLMDeck for its recipes again, for their status. */
async function refresh() {
  recipes = await listRecipes();
}
function drawEnds() {
  $(".ends").replaceChildren(
    ...settings.ends.map((end, i) => {
      const fields = $("#end").content.cloneNode(true);
      $("legend", fields).textContent = ["Model", "Second model (optional)", "Third model (optional)"][i];
      $("[name=recipe]", fields).append(...recipes.map(({ id, name, status }) => new Option(status === "ready" ? `${name} (running)` : name, id)));
      $("[name=agent]", fields).append(...sandbox.agents.map(({ id, name, version }) => new Option(`${name} ${version}`, id)));
      const none = $("[name=recipe] option", fields);
      const hint = () => (none.textContent = i && end.agent ? "Same as the first model" : "None");
      hint();
      for (const input of fields.querySelectorAll("input, select")) {
        input.value = end[input.name];
        input.addEventListener("input", () => {
          end[input.name] = input.value;
          hint();
          drawSandbox();
          save();
          reset();
        });
      }
      return fields;
    }),
  );
}
const headlineEdit = $("#headlineEdit");
headlineEdit.value = settings.headline;
headlineEdit.addEventListener("input", () => {
  settings.headline = headlineEdit.value;
  save();
  render();
});
// Pages and the tall format each have one fixed layout besides the dashboard.
const fixLayout = () => {
  const fixed = settings.view === "page" || settings.format === "tall";
  $("[name=layout] [value=bands]").textContent = fixed ? "Standard" : "Stacked";
  $("[name=layout] [value=columns]").hidden = $("[name=layout] [value=columns]").disabled = fixed;
};
fixLayout();
for (const input of dialog.querySelectorAll(".grid input, .grid select")) {
  input.value = settings[input.name];
  input.addEventListener("input", () => {
    settings[input.name] = input.value;
    fixLayout();
    save();
    if (input.name === "streams" || (input.name === "layout" && settings.streams !== "1")) reset();
    render();
  });
}
addEventListener("resize", render);
document.fonts.ready.then(render);
try {
  const [, meta, me] = await Promise.all([refresh(), ...["/api/meta", "/api/auth/me"].map((url) => fetch(url).then((response) => response.json()))]);
  role = me.role;
  sandbox = await agentsState();
  engines = Object.fromEntries(Object.entries(meta.frameworks).map(([id, { label }]) => [id, label]));
} catch (error) {
  alert(`The recipes could not be loaded: ${error.message}`);
}
drawEnds();
drawSandbox();
if (sandbox.installing) void watchInstall();
reset();
if (!runs.length) dialog.showModal();
