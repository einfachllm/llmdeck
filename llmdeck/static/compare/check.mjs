// Runs the code in an answer against a task's tests, away from everything else.
const LIMIT_MS = 10_000; // for each test

/** The code in `content` that defines `name`, or null. */
export function findCode(content, name) {
  const answer = content.replace(/^[\s\S]*<\/think>/, "");
  const blocks = [...answer.matchAll(/^[ \t]*```[^\n]*\n([\s\S]*?)(?:^[ \t]*```|(?![\s\S]))/gm)].map((match) => match[1]);
  const defines = new RegExp(`\\b(?:function|const|let|var)\\s+${name}\\b`);
  const code = (blocks.length ? blocks : [answer]).filter((block) => defines.test(block)).at(-1);
  // The code runs as a function's body, where `export` is not allowed.
  return code?.replace(/^[ \t]*export\s+(?:default\s+)?/gm, "") ?? null;
}

/** What runs beside the model's code: first it gets the code, then one test at a time. */
export const WORKER = `let solve;
onmessage = ({ data }) => {
  try {
    if (data.code !== undefined) {
      const module = { exports: {} };
      solve = new Function("module", "exports", data.code + "\\n;return " + data.name)(module, module.exports);
      if (typeof solve !== "function") throw new Error(data.name + " is not a function");
      postMessage({ results: [] });
    } else postMessage({ results: data.calls.map((args) => solve(...args)) });
  } catch (error) {
    postMessage({ error: String(error?.message ?? error) });
  }
};`;

// The frame has no origin and no network, and its worker inherits that. The code
// runs in the worker, so an endless loop does not stop the page.
const FRAME = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:"><script>
  let worker;
  onmessage = ({ data }) => {
    if (!worker) {
      worker = new Worker(URL.createObjectURL(new Blob([data.worker], { type: "text/javascript" })));
      worker.onmessage = (event) => parent.postMessage(event.data, "*");
      worker.onerror = (event) => parent.postMessage({ error: event.message || "The code could not be started." }, "*");
    }
    worker.postMessage(data);
  };
</script>`;

/** Opens the sandbox: `ask` sends a message and resolves to the reply. */
export async function openSandbox() {
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.setAttribute("sandbox", "allow-scripts");
  frame.srcdoc = FRAME;
  let answer = () => {};
  const listen = (event) => event.source === frame.contentWindow && answer(event.data);
  addEventListener("message", listen);
  const loaded = new Promise((done) => frame.addEventListener("load", done, { once: true }));
  document.body.append(frame);
  await loaded;
  return {
    ask: (message) =>
      new Promise((done) => {
        const timer = setTimeout(() => done({ late: true }), LIMIT_MS);
        answer = (reply) => {
          clearTimeout(timer);
          done(reply);
        };
        frame.contentWindow.postMessage({ ...message, worker: WORKER }, "*");
      }),
    close() {
      removeEventListener("message", listen);
      frame.remove(); // ends the worker too, even in an endless loop
    },
  };
}

/** Equal by value. Fractions may differ by rounding. */
export function same(a, b) {
  if (Object.is(a, b) || a === b) return true;
  if (typeof a === "number" && typeof b === "number")
    return !(Number.isInteger(a) && Number.isInteger(b)) && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  if (typeof a !== "object" || typeof b !== "object" || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const names = Object.keys(a);
  return names.length === Object.keys(b).length && names.every((name) => Object.hasOwn(b, name) && same(a[name], b[name]));
}

const show = (value, most = 90) => {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > most ? `${text.slice(0, most)}…` : text;
};

/** What is wrong with a result, or null. `expected` is a value, or a function that
 * returns a complaint. */
function complaint(result, expected, args, name) {
  const call = () => `${name}(${args.map((arg) => show(arg, 60)).join(", ")})`;
  if (typeof expected !== "function") return same(result, expected) ? null : `${call()} gave ${show(result)} instead of ${show(expected)}`;
  let problem;
  try {
    problem = expected(result, ...args);
  } catch {
    problem = `gave ${show(result)}, which has the wrong form`; // the check tripped over it
  }
  return problem ? `${call()} ${problem}` : null;
}

/** Checks an answer: `{ passed, total, failures, outcomes }`, each failure one line of
 * text, and an outcome `{ title, state, problem }` for each test. */
export async function check(content, [, , name, makeTests], open = openSandbox) {
  const tests = makeTests();
  const total = tests.length;
  const code = findCode(content, name);
  const outcomes = tests.map(([title]) => ({ title, state: "failed", problem: null }));
  const none = (problem) => {
    outcomes[0].problem = problem;
    return { passed: 0, total, failures: [problem], outcomes };
  };
  if (code === null) return none(`The answer has no code that defines ${name}.`);
  const sandbox = await open();
  const failures = [];
  let passed = 0;
  try {
    const { error, late } = await sandbox.ask({ code, name });
    if (error || late) return none(`The code does not run: ${error ?? "it never ends"}`);
    for (const [i, [title, calls]] of tests.entries()) {
      const reply = await sandbox.ask({ calls: calls.map(([args]) => args) });
      if (reply.late) {
        failures.push(`${title}: no result after ${LIMIT_MS / 1000} s; the tests after it did not run`);
        outcomes[i].problem = `No result after ${LIMIT_MS / 1000} s`;
        break;
      }
      const problem =
        reply.error ?? calls.map(([args, expected], n) => complaint(reply.results[n], expected, args, name)).find((text) => text !== null);
      Object.assign(outcomes[i], { state: problem === undefined ? "passed" : "failed", problem: problem ?? null });
      if (problem === undefined) passed++;
      else failures.push(`${title}: ${problem}`);
    }
  } finally {
    sandbox.close();
  }
  return { passed, total, failures, outcomes };
}
