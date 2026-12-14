"""Retake the README and docs screenshots (docs/screenshots/*-light.png) from a running dashboard.

Take them on a real setup - machines online, a model or two running, a few requests through /v1 - so
the pages show live numbers instead of empty states. Host names and IPs are blurred (🙈 Blur).

Setup, once (any machine that can open the dashboard):

    pip install playwright
    playwright install chromium

Run from the repository root:

    python tools/docs_screenshots.py --url http://<hub>:8090 --user admin --password '<password>'

Options:
    --only console,recipes   take only these shots (names below, without -light.png)
    --pause                  open a visible browser and wait for Enter before each shot, to set the page
                             up by hand first (e.g. run prompts in Live, pick two benchmarks to compare)
    --editor-recipe NAME     the recipe shown in the editor shot (default: the first running one)
    --chromium PATH          use this Chromium/Chrome binary instead of Playwright's own
    --warmup SECONDS         keep the Console open this long first, so its 5-minute speed charts fill
                             (e.g. 300 while requests run)
    --no-blur                show host names and addresses as they are

The pictures are 1600 px wide at 2x (3200 px), light theme, like the earlier ones.
"""

import argparse
import sys
from pathlib import Path

from playwright.sync_api import Page, sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "docs" / "screenshots"
VIEWPORT = {"width": 1600, "height": 1000}

# The YAML pasted into the "Add a recipe" dialog for its screenshot.
ADD_RECIPE_FILE = ROOT / "examples" / "recipes" / "qwen4-35b-a3b-tortoise.yaml"


def open_tab(page: Page, tab: str) -> None:
    page.click(f'.tab[data-tab="{tab}"]')
    page.wait_for_timeout(2500)  # data loads and the 5 s poll fills in live numbers


def shoot_tab(tab: str, full_page: bool = True):
    def take(page: Page, path: Path, args) -> None:
        open_tab(page, tab)
        ready(page, args, tab)
        page.screenshot(path=str(path), full_page=full_page)
    return take


def shoot_add_recipe(page: Page, path: Path, args) -> None:
    open_tab(page, "recipes")
    page.evaluate("openImport()")
    page.fill("#import-text", ADD_RECIPE_FILE.read_text())
    page.wait_for_timeout(300)
    ready(page, args, "the Add a recipe dialog")
    page.screenshot(path=str(path))
    close_dialogs(page)


def shoot_recipe_editor(page: Page, path: Path, args) -> None:
    open_tab(page, "recipes")
    found = page.evaluate("""(name) => {
        const r = name ? state.recipes.find((x) => x.name === name)
                       : state.recipes.find((x) => x.status === "ready") || state.recipes[0];
        if (!r) return null;
        openRecipeEditor(r, r.kind || "model", r.host_id ?? "");
        return r.name;
    }""", args.editor_recipe)
    if not found:
        sys.exit(f"No recipe {args.editor_recipe!r} for the editor shot" if args.editor_recipe else "No recipes yet")
    page.wait_for_timeout(800)
    ready(page, args, f"the editor of {found}")
    page.screenshot(path=str(path))
    close_dialogs(page)


LIVE_PROMPT = "Explain speculative decoding to a new teammate in five short paragraphs."


def shoot_live(page: Page, path: Path, args) -> None:
    """The Live tab during a run: 8 agents streaming from the first serving model (if there is one)."""
    open_tab(page, "live")
    if not args.pause and page.is_enabled("#btn-live-run"):
        page.fill("#live-prompts", LIVE_PROMPT)
        page.fill("#live-agents", "8")
        page.fill("#live-maxtokens", "512")
        page.click("#btn-live-run")
        page.wait_for_timeout(5000)  # mid-run: cards streaming, speed chart filled
    ready(page, args, "a run in the Live tab")
    page.screenshot(path=str(path))
    if page.is_visible("#btn-live-stop") and page.is_enabled("#btn-live-stop"):
        page.click("#btn-live-stop")


def shoot_benchmarks(page: Page, path: Path, args) -> None:
    """Saved results, the comparison of the two latest runs of one recipe (older one = A) and its history."""
    open_tab(page, "benchmarks")
    if not args.pause:
        pair = page.evaluate("""() => {
            const byRecipe = {};
            for (const b of bench.runs) (byRecipe[b.recipe_id] ||= []).push(b);
            const runs = Object.values(byRecipe).find((r) => r.length >= 2);
            return runs ? [runs[1].id, runs[0].id, runs[0].recipe_id] : null;
        }""")
        if pair:
            for run_id in pair[:2]:
                page.check(f'[data-pick="{run_id}"]')
            page.click("#btn-bench-compare")
            page.select_option("#hist-recipe", str(pair[2]))
            page.wait_for_timeout(1500)
            page.evaluate("window.scrollTo(0, 0)")
    ready(page, args, "the Benchmarks tab")
    page.screenshot(path=str(path), full_page=True)


SHOTS = {
    "console": shoot_tab("console"),
    "recipes": shoot_tab("recipes"),
    "usage": shoot_tab("usage"),
    "live-playground": shoot_live,
    "benchmarks": shoot_benchmarks,
    "schedules": shoot_tab("schedules"),
    "hosts": shoot_tab("hosts"),
    "weights": shoot_tab("models"),
    "add-recipe": shoot_add_recipe,
    "recipe-editor": shoot_recipe_editor,
}


def close_dialogs(page: Page) -> None:
    page.evaluate("document.querySelectorAll('dialog[open]').forEach((d) => d.close())")
    page.wait_for_timeout(300)


def ready(page: Page, args, what: str) -> None:
    if args.pause:
        input(f"  Set up {what} in the browser, then press Enter to take the picture... ")
        page.wait_for_timeout(300)


def log_in(page: Page, args) -> None:
    page.goto(args.url.rstrip("/") + "/")
    if "/login" in page.url:
        if not args.password:
            sys.exit("The dashboard asks for a login: pass --user and --password")
        page.fill("input[name=username]", args.user)
        page.fill("input[name=password]", args.password)
        page.click("#form-login button[type=submit], form button[type=submit]")
        page.wait_for_url(lambda u: "/login" not in u, timeout=15000)
    page.wait_for_selector("#hub-version:not(:empty)", timeout=20000)
    page.wait_for_timeout(3000)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", default="http://127.0.0.1:8090")
    ap.add_argument("--user", default="admin")
    ap.add_argument("--password", default="")
    ap.add_argument("--only", default="", help="comma-separated: " + ", ".join(SHOTS))
    ap.add_argument("--pause", action="store_true")
    ap.add_argument("--editor-recipe", default="")
    ap.add_argument("--chromium", default="")
    ap.add_argument("--warmup", type=int, default=0)
    ap.add_argument("--no-blur", action="store_true")
    args = ap.parse_args()

    names = [n.strip() for n in args.only.split(",") if n.strip()] or list(SHOTS)
    unknown = [n for n in names if n not in SHOTS]
    if unknown:
        sys.exit(f"Unknown shot(s): {', '.join(unknown)}. Choose from: {', '.join(SHOTS)}")
    OUT.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=not args.pause, executable_path=args.chromium or None)
        ctx = browser.new_context(viewport=VIEWPORT, device_scale_factor=2)
        # Light theme and (unless --no-blur) blurred host names before the first paint.
        blur = "0" if args.no_blur else "1"
        ctx.add_init_script(f"try {{ localStorage.setItem('llm.theme', 'light'); localStorage.setItem('llm.blur', '{blur}'); }} catch {{}}")
        page = ctx.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        log_in(page, args)
        if args.warmup:
            print(f"Warming up the Console charts for {args.warmup} s...")
            open_tab(page, "console")
            page.wait_for_timeout(args.warmup * 1000)
        for name in names:
            path = OUT / f"{name}-light.png"
            print(f"{name:16} -> {path.relative_to(ROOT)}")
            SHOTS[name](page, path, args)
        browser.close()
    if errors:
        print("\nThe page reported errors - check the pictures:\n  " + "\n  ".join(errors))


if __name__ == "__main__":
    main()
