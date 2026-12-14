"""Record the short tour GIF at the top of the README (docs/screenshots/tour.gif) from a running dashboard.

Same setup and login as tools/docs_screenshots.py, plus ffmpeg on PATH. Take it on a real setup with a
model running and requests going through /v1, so every page shows live numbers.

    python tools/docs_animation.py --url http://<hub>:8090 --user admin --password '<password>'

The tour: Console -> a run of 8 agents in Live -> the comparison of two benchmarks -> Usage -> Recipes.

Options:
    --chromium PATH     use this Chromium/Chrome binary instead of Playwright's own
    --warmup SECONDS    keep the Console open this long first, so its speed charts fill (e.g. 300)
    --no-blur           show host names and addresses as they are
    --width PX          width of the GIF (default 1200; the page is recorded at 1440 x 900)
    --fps N             frames per second (default 8)
"""

import argparse
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from playwright.sync_api import Page, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from docs_screenshots import LIVE_PROMPT, OUT, ROOT, close_dialogs, log_in  # noqa: E402

VIEWPORT = {"width": 1440, "height": 900}


class Recorder:
    """Takes a frame every 1/fps seconds while `hold` and the tour steps wait."""

    def __init__(self, page: Page, folder: Path, fps: int):
        self.page, self.folder, self.step = page, folder, 1.0 / fps
        self.count, self.next_at = 0, time.monotonic()

    def frame(self) -> None:
        self.page.screenshot(path=str(self.folder / f"f{self.count:05d}.png"))
        self.count += 1

    def hold(self, seconds: float) -> None:
        """Record for `seconds` of the GIF. A frame is taken per step, however long the screenshot took,
        so the GIF plays at an even pace even when the recording ran slower."""
        for _ in range(max(1, round(seconds / self.step))):
            self.frame()
            self.next_at += self.step
            pause = self.next_at - time.monotonic()
            if pause > 0:
                self.page.wait_for_timeout(pause * 1000)
            else:
                self.next_at = time.monotonic()


def scroll_to(page: Page, rec: Recorder, y: int, seconds: float) -> None:
    start = page.evaluate("window.scrollY")
    steps = max(1, round(seconds / rec.step))
    for i in range(1, steps + 1):
        t = i / steps
        ease = t * t * (3 - 2 * t)
        page.evaluate(f"window.scrollTo(0, {start + (y - start) * ease})")
        rec.hold(rec.step)


def go(page: Page, rec: Recorder, tab: str) -> None:
    page.click(f'.tab[data-tab="{tab}"]')
    page.wait_for_timeout(1200)  # the tab's data loads before the first frame of it


def tour(page: Page, rec: Recorder) -> None:
    go(page, rec, "console")
    rec.hold(3)

    go(page, rec, "live")
    rec.hold(0.8)
    if page.is_enabled("#btn-live-run"):
        page.fill("#live-prompts", "")
        for i in range(0, len(LIVE_PROMPT), 6):  # typed, a few letters a frame
            page.fill("#live-prompts", LIVE_PROMPT[: i + 6])
            rec.hold(rec.step)
        page.fill("#live-agents", "8")
        page.fill("#live-maxtokens", "512")
        rec.hold(0.4)
        page.click("#btn-live-run")
        rec.hold(6)
        if page.is_visible("#btn-live-stop") and page.is_enabled("#btn-live-stop"):
            page.click("#btn-live-stop")

    go(page, rec, "benchmarks")
    pair = page.evaluate("""() => {
        const byRecipe = {};
        for (const b of bench.runs) (byRecipe[b.recipe_id] ||= []).push(b);
        const runs = Object.values(byRecipe).find((r) => r.length >= 2);
        return runs ? [runs[1].id, runs[0].id] : null;
    }""")
    rec.hold(1.2)
    if pair:
        for run_id in pair:
            page.check(f'[data-pick="{run_id}"]')
            rec.hold(0.4)
        page.click("#btn-bench-compare")
        page.wait_for_timeout(600)
        rec.hold(0.4)
        top = page.evaluate("document.querySelector('#bench-compare').getBoundingClientRect().top + window.scrollY")
        scroll_to(page, rec, int(top) - 120 if top > 0 else 600, 1.2)
        rec.hold(2.5)
        scroll_to(page, rec, 0, 0.6)

    go(page, rec, "usage")
    rec.hold(2.5)
    scroll_to(page, rec, 560, 1.2)
    rec.hold(2)
    scroll_to(page, rec, 0, 0.5)

    go(page, rec, "recipes")
    rec.hold(2.5)
    scroll_to(page, rec, 600, 1.2)
    rec.hold(1.5)
    scroll_to(page, rec, 0, 0.6)
    rec.hold(1)
    close_dialogs(page)


def encode(frames: Path, fps: int, width: int, out: Path) -> None:
    pattern = str(frames / "f%05d.png")
    palette = str(frames / "palette.png")
    scale = f"fps={fps},scale={width}:-1:flags=lanczos"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-framerate", str(fps), "-i", pattern,
                    "-vf", f"{scale},palettegen=stats_mode=diff:max_colors=192", palette], check=True)
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-framerate", str(fps), "-i", pattern, "-i", palette,
                    "-lavfi", f"{scale}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle",
                    "-loop", "0", str(out)], check=True)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", default="http://127.0.0.1:8090")
    ap.add_argument("--user", default="admin")
    ap.add_argument("--password", default="")
    ap.add_argument("--chromium", default="")
    ap.add_argument("--warmup", type=int, default=0)
    ap.add_argument("--no-blur", action="store_true")
    ap.add_argument("--width", type=int, default=1200)
    ap.add_argument("--fps", type=int, default=8)
    ap.add_argument("--pause", action="store_true", help=argparse.SUPPRESS)  # log_in reads it
    args = ap.parse_args()
    if not shutil.which("ffmpeg"):
        sys.exit("ffmpeg is needed to make the GIF")

    out = OUT / "tour.gif"
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=args.chromium or None)
        ctx = browser.new_context(viewport=VIEWPORT, device_scale_factor=1)
        blur = "0" if args.no_blur else "1"
        ctx.add_init_script(f"try {{ localStorage.setItem('llm.theme', 'light'); localStorage.setItem('llm.blur', '{blur}'); }} catch {{}}")
        page = ctx.new_page()
        log_in(page, args)
        if args.warmup:
            print(f"Warming up the Console charts for {args.warmup} s...")
            go(page, None, "console")
            page.wait_for_timeout(args.warmup * 1000)
        rec = Recorder(page, Path(tmp), args.fps)
        tour(page, rec)
        browser.close()
        print(f"{rec.count} frames, {rec.count / args.fps:.0f} s")
        encode(Path(tmp), args.fps, args.width, out)
    print(f"tour -> {out.relative_to(ROOT)} ({out.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()
