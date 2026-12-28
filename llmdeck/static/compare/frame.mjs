// Shows a page a model wrote, also while it is still being written. The page is a
// stranger to LLMDeck: its frame has no origin, no network and only its own inline
// code, so it can neither read the dashboard nor use its login.
const POLICY =
  "default-src 'none'; form-action 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";
// The page arrives in pieces through a port and is written like a slow download.
// The policy belongs to the document and stays when it is opened again.
const LOADER = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${POLICY}"><script>
  onmessage = ({ ports: [port] }) => {
    onmessage = null;
    document.open();
    port.onmessage = ({ data }) => (data === null ? document.close() : document.write(data));
  };
</script>`;

// Ahead of the page: follow it down as it grows, then show all of it once, slowly
// from top to bottom, and return. It stops for good as soon as someone uses the
// page. A drawing on its own fills the frame. The sandbox has no storage and throws
// at any use of it, which would end a game that keeps its best score: a stand-in
// remembers for as long as the page is open.
const PAGE_START = `<!doctype html><meta charset="utf-8"><style>html { scrollbar-width: none; } body > svg:only-child { position: fixed; inset: 0; width: 100%; height: 100%; }</style><script>(() => {
  const storage = () => {
    const values = new Map();
    const methods = {
      getItem: (key) => values.get(String(key)) ?? null,
      setItem: (key, value) => void values.set(String(key), String(value)),
      removeItem: (key) => void values.delete(String(key)),
      clear: () => values.clear(),
      key: (index) => [...values.keys()][index] ?? null,
    };
    return new Proxy({}, {
      get: (_, key) => (key === "length" ? values.size : Object.hasOwn(methods, key) ? methods[key] : values.get(key)),
      set: (_, key, value) => (values.set(key, String(value)), true),
      has: (_, key) => values.has(key),
      deleteProperty: (_, key) => (values.delete(key), true),
      ownKeys: () => [...values.keys()],
      getOwnPropertyDescriptor: (_, key) => (values.has(key) ? { value: values.get(key), writable: true, enumerable: true, configurable: true } : undefined),
    });
  };
  for (const name of ["localStorage", "sessionStorage"]) Object.defineProperty(window, name, { value: storage(), configurable: true });
  Object.defineProperty(document, "cookie", { value: "", writable: true, configurable: true });
  addEventListener("keydown", (event) => event.key === "Escape" && parent.postMessage("llmdeck: escape", "*"));
  let touched = false;
  for (const name of ["wheel", "pointerdown", "keydown", "touchstart"]) addEventListener(name, () => (touched = true), { passive: true, once: true });
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const end = () => document.documentElement.scrollHeight - innerHeight;
  const go = (top, behavior) => touched || scrollTo({ top, behavior });
  (async () => {
    while (document.readyState === "loading") {
      go(end(), "smooth");
      await wait(400);
    }
    go(0, "smooth");
    await wait(2500);
    let last = performance.now();
    for (let top = 0; top < end() && !touched; ) {
      const now = await new Promise(requestAnimationFrame);
      top += (Math.max(0, now - last) * innerHeight) / 4000; // one screen in 4 s
      last = now;
      go(top, "instant");
    }
    await wait(2000);
    go(0, "smooth");
    await wait(600);
    parent.postMessage("llmdeck: shown", "*"); // a recording waits for this
  })();
  document.currentScript.remove();
})()</script>`;

/** A new frame and `write(text)` for what it shows; `write(null)` completes the page. */
export function openFrame(title) {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts allow-forms");
  frame.title = title;
  frame.srcdoc = LOADER;
  const { port1, port2 } = new MessageChannel(); // keeps what is written before the frame is ready
  frame.addEventListener("load", () => frame.contentWindow.postMessage("", "*", [port2]), { once: true });
  const write = (text) => port1.postMessage(text);
  write(PAGE_START);
  return { frame, write };
}
