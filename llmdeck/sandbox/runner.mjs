// Runs one coding agent inside the sandbox (see ../coding_agents.py). The container has no network and no
// folder of the host. Its only way out is this program's stdin and stdout, on which it speaks to LLMDeck with
// one JSON object per line:
//   in   { agent, prompt, model, context }       the job, first
//        { id, status, type } { id, data } … { id, end: true }   the answer to a request
//   out  { ask: id, path, body } { drop: id }    the agent asks the model, or no longer wants the answer
//        { page }                                its web page, whenever it changed
//        { exit, said }                          the end: exit code, and the end of what it printed
// The agent runs as the same user and could write such lines itself, so LLMDeck trusts none of them.
import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const LOOK_MS = 250; // how often the agent's page is read
const MAX_PAGE = 5_000_000;
const FOLDER = resolve("app"); // in /work, which is in memory
const HOME = resolve("home"); // the agent's configuration

const tell = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

/** How each agent is started: `{ command, args, env, files }`; `files` are written to HOME first. */
const launch = {
  opencode: (job) => openCode("opencode", job),
  // Kilo Code is built on OpenCode, and oh-my-pi on Pi.
  kilo: (job) => openCode("kilo", job),
  pi: (job) => ({
    command: "pi",
    args: ["--print", "--no-session", "--offline", "--no-approve", "--model", `llmdeck/${job.model}`],
    env: { PI_CODING_AGENT_DIR: HOME },
    files: { "models.json": piModels(job) },
  }),
  omp: (job) => ({
    command: "omp",
    args: ["--print", "--no-session", "--offline", "--no-title", "--auto-approve", "--model", `llmdeck/${job.model}`],
    env: { PI_CODING_AGENT_DIR: HOME },
    files: { "models.yml": piModels(job) }, // JSON is YAML too
  }),
  claude: ({ base, context }) => {
    const model = "local-model"; // LLMDeck puts in the real name, which may have a "/" that Claude Code refuses
    return {
      command: "claude",
      args: ["--print", "--dangerously-skip-permissions", "--no-session-persistence", "--model", model],
      env: {
        ANTHROPIC_BASE_URL: base.replace(/\/v1$/, ""),
        ANTHROPIC_AUTH_TOKEN: "none",
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        CLAUDE_CONFIG_DIR: HOME,
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(context),
        CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
        API_TIMEOUT_MS: "2147483647", // a local model may read a long prompt for minutes
      },
    };
  },
};

function openCode(command, { base, model, context }) {
  const name = command.toUpperCase();
  const plugin = { dependencies: { [`@${command === "kilo" ? "kilocode" : "opencode-ai"}/plugin`]: "*" } };
  return {
    command,
    args: ["run", "--title", "llmdeck", "--model", "llmdeck/model"],
    env: {
      XDG_CONFIG_HOME: join(HOME, "config"),
      XDG_DATA_HOME: join(HOME, "data"),
      XDG_STATE_HOME: join(HOME, "state"),
      [`${name}_DISABLE_AUTOUPDATE`]: "1",
      [`${name}_DISABLE_MODELS_FETCH`]: "1",
      [`${name}_CONFIG_CONTENT`]: JSON.stringify({
        share: "disabled",
        permission: { "*": "allow", question: "deny" },
        provider: {
          llmdeck: {
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: base, apiKey: "none" },
            models: { model: { id: model, name: model, tool_call: true, limit: { context, output: Math.floor(context / 4) } } },
          },
        },
      }),
    },
    // In a new folder it first installs a package that only plugins need. This says that it is there already.
    files: {
      [`config/${command}/node_modules/.package-lock.json`]: {},
      [`config/${command}/package.json`]: plugin,
      [`config/${command}/package-lock.json`]: { lockfileVersion: 3, packages: { "": plugin } },
    },
  };
}

const piModels = ({ base, model, context }) => ({
  providers: {
    llmdeck: {
      baseUrl: base,
      api: "openai-completions",
      apiKey: "none",
      // Older servers know neither the developer role nor `store`.
      compat: { supportsDeveloperRole: false, supportsStore: false },
      // Without this, oh-my-pi first tries out every reasoning level.
      models: [{ id: model, name: model, reasoning: false, contextWindow: context, maxTokens: Math.floor(context / 4) }],
    },
  },
});

const answers = new Map(); // request id: the response the agent waits for
let asked = 0;
const server = createServer(async (req, res) => {
  if (req.method !== "POST") return res.writeHead(404).end();
  req.setEncoding("utf8");
  let text = "";
  for await (const part of req) text += part;
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return res.writeHead(400).end();
  }
  const id = ++asked;
  answers.set(id, res);
  res.on("close", () => answers.delete(id) && tell({ drop: id }));
  tell({ ask: id, path: new URL(req.url, "http://x").pathname, body });
});
function answer({ id, status, type, data, end }) {
  const res = answers.get(id);
  if (!res) return;
  if (status) res.writeHead(status, { "Content-Type": type });
  if (data) res.write(data);
  if (end) {
    answers.delete(id);
    res.end();
  }
}

/** The page in the agent's folder: index.html, else the only HTML file. */
async function readPage() {
  const files = (await readdir(FOLDER).catch(() => [])).filter((name) => /\.html?$/i.test(name));
  const file = files.find((name) => name.toLowerCase() === "index.html") ?? (files.length === 1 ? files[0] : null);
  if (!file) return null;
  const path = join(FOLDER, file);
  const about = await stat(path).catch(() => null);
  return about?.isFile() && about.size <= MAX_PAGE ? readFile(path, "utf8").catch(() => null) : null;
}

async function run(job) {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { command, args, env, files = {} } = launch[job.agent]({ ...job, base: `http://127.0.0.1:${server.address().port}/v1` });
  await mkdir(FOLDER, { recursive: true });
  await mkdir(HOME, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(HOME, name)), { recursive: true });
    await writeFile(join(HOME, name), JSON.stringify(content));
  }
  let page = null;
  const look = async () => {
    const html = await readPage();
    if (html !== null && html !== page) tell({ page: (page = html) });
  };
  let looking = false;
  setInterval(async () => {
    if (looking) return;
    looking = true;
    await look();
    looking = false;
  }, LOOK_MS);
  // PWD: some agents trust it more than the folder they are started in.
  const child = spawn(command, args, { cwd: FOLDER, env: { ...process.env, ...env, HOME, PWD: FOLDER }, stdio: "pipe" });
  // As an argument OpenCode would put it in quotes, and Pi would take a leading @ for a file.
  child.stdin.on("error", () => {}).end(job.prompt);
  let said = "";
  for (const output of [child.stdout, child.stderr]) output.setEncoding("utf8").on("data", (text) => (said = (said + text).slice(-600)));
  const finish = async (exit) => {
    await look();
    process.stdout.write(`${JSON.stringify({ exit, said })}\n`, () => process.exit());
  };
  child.on("error", ({ message }) => ((said = message), finish(1)));
  child.on("exit", (code) => setTimeout(finish, 50, code ?? 1)); // its last words may still be on the way
}

const lines = createInterface({ input: process.stdin });
let begun = false;
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (begun) return answer(message);
  begun = true;
  void run(message);
});
// LLMDeck is gone or wants no more: nothing may go on without it. The container ends with this program.
lines.on("close", () => process.exit());
