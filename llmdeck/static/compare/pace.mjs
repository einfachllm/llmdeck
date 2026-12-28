// Puts a video together that is fast in the middle. While the middle is filmed,
// nobody knows when it will end, so it is taken twice: a few frames for playing it
// fast, and all frames (`dense`, only the latest are kept) for its last seconds.

export const TAIL_MS = 3000; // how much of the fast part's end plays in real time

/** A clock in ms from now on that can be held. `time` is there for the tests. */
export function stopwatch(time = () => performance.now()) {
  let started = time();
  let held = null; // since when
  return {
    now: () => (held ?? time()) - started,
    held: () => held !== null,
    hold(on) {
      if (on) held ??= time();
      else if (held !== null) {
        started += time() - held;
        held = null;
      }
    },
  };
}

/** Where in `dense` the last `TAIL_MS` before `now` start: at a key frame. */
export function tailStart(dense, now) {
  const keys = dense.flatMap(({ key }, i) => (key ? [i] : []));
  return keys.findLast((i) => dense[i].real <= now - TAIL_MS) ?? keys[0] ?? -1;
}

/**
 * The finished video's frames, `at` in seconds, and its `end`. Every frame has its
 * `real` time in ms. The part between `from` and `to` plays at `speed`, but for its
 * tail, which comes from `dense`.
 */
export function splice({ main, dense, from = Infinity, to = Infinity, speed = 1, end }) {
  const until = Math.min(to, end);
  const first = tailStart(dense, until);
  const cut = first < 0 ? until : dense[first].real;
  const saved = Math.max(0, cut - from) * (1 - 1 / speed);
  const at = (real) => (real <= from ? real : real <= cut ? from + (real - from) / speed : real - saved) / 1000;
  const frames = [
    ...main.filter(({ real }) => real < cut || real >= until),
    ...(first < 0 ? [] : dense.slice(first).filter(({ real }) => real < until)),
  ].sort((a, b) => a.real - b.real);
  return { frames: frames.map((frame) => ({ ...frame, at: at(frame.real) })), end: at(end) };
}
