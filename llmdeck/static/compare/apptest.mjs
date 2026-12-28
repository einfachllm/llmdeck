// Tests a finished page by using it: each test gets a fresh copy, runs inside it
// and can be watched. Who built the page does not matter.
import { openFrame } from "./frame.mjs";

const LIMIT_MS = 10_000; // for each test
const WIDTH = 1280;

// Ahead of the page, so that it sees the page's first error. It runs the tests it is
// sent. The page could fool it; it is there to find mistakes, not cheating.
const HARNESS = `<script>(() => {
  const errors = [];
  addEventListener("error", (event) => errors.push(event.message || "An element could not be loaded"));
  addEventListener("unhandledrejection", (event) => errors.push(String(event.reason?.message ?? event.reason)));
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const $ = (id) => {
    const element = typeof id === "string" ? document.getElementById(id) : id;
    if (!element) throw new Error(typeof id === "string" ? 'There is no element with id "' + id + '"' : "A part to click is missing");
    return element;
  };
  const click = async (id, ms = 250) => {
    $(id).click();
    await wait(ms);
  };
  const type = async (id, text) => {
    const field = $(id);
    // The way a script gets past frameworks that watch the value themselves.
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, text);
    for (const name of ["input", "change"]) field.dispatchEvent(new Event(name, { bubbles: true }));
    await wait(100);
  };
  const press = async (id, key) => {
    const field = $(id);
    const event = (name) => new KeyboardEvent(name, { key, code: key, keyCode: key === "Enter" ? 13 : 0, bubbles: true, cancelable: true });
    // Real keys also send the form, unless the page prevents it.
    if (field.dispatchEvent(event("keydown")) && key === "Enter" && field.form) field.form.requestSubmit();
    field.dispatchEvent(event("keyup"));
    await wait(250);
  };
  const add = async (values) => {
    for (const [id, text] of Object.entries(values)) await type(id, text);
    await click("add");
  };
  const shows = (id, expected) => {
    const text = $(id).textContent.trim();
    return text === expected ? undefined : '"' + id + '" shows ' + (text ? '"' + text.slice(0, 40) + '"' : "nothing") + " instead of " + (expected ? '"' + expected + '"' : "nothing");
  };
  addEventListener("load", () => parent.postMessage({ loaded: true }, "*"));
  addEventListener("message", async ({ data, source }) => {
    if (source !== parent || typeof data?.test !== "string") return;
    let problem;
    try {
      problem = await new Function("return (" + data.test + ")")()({ $, click, type, press, add, shows, wait, errors });
    } catch (error) {
      problem = String(error?.message ?? error);
    }
    parent.postMessage({ tested: data.id, problem: problem ? String(problem).slice(0, 200) : null }, "*");
  });
  document.currentScript.remove();
})()</script>`;

/** Shows the page `html` in `box`, laid out `width` wide and scaled to fit. */
export function openPage(box, html, width = WIDTH) {
  const { frame, write } = openFrame("App");
  const scale = Math.min(box.clientWidth / width, width < WIDTH ? box.clientHeight / 700 : Infinity) || 1;
  Object.assign(frame.style, {
    width: `${width}px`,
    height: `${Math.ceil(box.clientHeight / scale) || 800}px`,
    transform: `scale(${scale})`,
    left: `${Math.max(0, (box.clientWidth - width * scale) / 2)}px`,
  });
  box.replaceChildren(frame);
  write(HARNESS + html);
  write(null);
  return frame;
}

let count = 0;
function runTest(frame, test) {
  return new Promise((done) => {
    const id = ++count;
    const finish = (problem) => {
      clearTimeout(timer);
      removeEventListener("message", listen);
      done(problem);
    };
    const listen = ({ source, data }) => {
      if (source !== frame.contentWindow) return;
      if (data?.loaded) source.postMessage({ id, test: String(test) }, "*");
      else if (data?.tested === id) finish(data.problem);
    };
    const timer = setTimeout(() => finish(`No result after ${LIMIT_MS / 1000} s`), LIMIT_MS);
    addEventListener("message", listen);
  });
}

/**
 * Tests the page `html`: `{ passed, total, failures, outcomes }`. An outcome is
 * `{ title, state, problem }` with the state waiting, running, passed or failed;
 * `onOutcome` gets the list whenever one changes. The tests can be watched in `box`,
 * which afterwards holds the page, ready to use. `alive` says whether to go on.
 */
export async function checkPage(html, tests, { box, onOutcome = () => {}, alive = () => true } = {}) {
  const outcomes = tests.map(([title]) => ({ title, state: "waiting", problem: null }));
  const hidden = box ? null : Object.assign(document.createElement("div"), { className: "proving" });
  if (hidden) document.body.append(hidden);
  const place = box ?? hidden;
  try {
    for (const [i, [, run, width]] of tests.entries()) {
      if (!alive()) break;
      outcomes[i].state = "running";
      onOutcome(outcomes);
      const problem = await runTest(openPage(place, html, width), run);
      Object.assign(outcomes[i], { state: problem === null ? "passed" : "failed", problem });
      onOutcome(outcomes);
    }
    if (box && alive()) openPage(box, html);
  } finally {
    hidden?.remove();
  }
  const failed = outcomes.filter(({ state }) => state === "failed");
  return {
    passed: outcomes.filter(({ state }) => state === "passed").length,
    total: tests.length,
    failures: failed.map(({ title, problem }) => `${title}: ${problem}`),
    outcomes,
  };
}
