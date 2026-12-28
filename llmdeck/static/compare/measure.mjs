// The arithmetic behind the speeds shown: decode speed from the
// arrival times of streamed pieces. One piece may carry several tokens
// (speculative decoding, batching), so each is weighed: by the server's running
// token count where it sends one, else by an estimate from the text. Once the
// server's total is known, the weights are scaled to add up to it.

/** @typedef {{ at: number, kind: "reasoning" | "content", text: string, tokens: number }} Piece
 * `at` is in ms after the request was sent. */

/** Length of the trailing window the live speed is averaged over. */
export const WINDOW_MS = 1200;
const STEP_MS = 100;
// A shorter span turns a single burst into an absurd rate.
const MIN_SPAN_MS = 300;

/** Tokens in a streamed piece, estimated the way llmdeck does: one per word and
 * one more for every 6 further characters. A piece is never less than a token. */
export function estimateTokens(text) {
  const words = text.split(/\s+/).filter(Boolean);
  return Math.max(1, words.reduce((sum, word) => sum + 1 + Math.floor((word.length - 1) / 6), 0));
}

/** What the result `next` added to the result `before` (undefined at the start). */
export function newPieces(before, next, at) {
  const pieces = ["reasoning", "content"]
    .map((kind) => ({ at, kind, text: next[kind].slice(before?.[kind].length ?? 0) }))
    .filter((piece) => piece.text !== "")
    .map((piece) => ({ ...piece, tokens: estimateTokens(piece.text) }));
  // A count that was not there before is a total, unless this is the start.
  const counted = !before || before.tokensOut !== undefined;
  if (!counted || next.tokensOut === undefined) return pieces;
  const exact = next.tokensOut - (before?.tokensOut ?? 0);
  const sum = pieces.reduce((total, piece) => total + piece.tokens, 0);
  return pieces.map((piece) => ({ ...piece, tokens: (piece.tokens * exact) / sum }));
}

/**
 * Metrics at `now` (ms after the request was sent; the end of a finished run).
 * Rates are in tok/s and null while there is too little to measure; `curve` and
 * `peak` times are ms after the first token. `estimated` says that `tokens` and
 * every rate rest on the text, not on the server's count.
 */
export function measure(pieces, now, usage = {}) {
  const chars = pieces.reduce((sum, piece) => sum + piece.text.length, 0);
  const weight = pieces.reduce((sum, piece) => sum + piece.tokens, 0);
  const showsReasoning = pieces.some((piece) => piece.kind === "reasoning");
  // Reasoning the upstream bills but never streams did not arrive in these
  // pieces, so it must not inflate their speed.
  const streamed =
    usage.tokensOut === undefined
      ? undefined
      : Math.max(0, usage.tokensOut - (showsReasoning ? 0 : (usage.reasoningTokens ?? 0)));
  const scale = streamed !== undefined && weight > 0 ? streamed / weight : 1;
  const speed = {
    tokens: usage.tokensOut ?? Math.round(weight),
    estimated: usage.tokensOut === undefined,
    /** Tokens per unit of a piece's weight, and per character. */
    scale,
    perChar: chars > 0 ? (weight * scale) / chars : 0,
    live: null,
    average: null,
    peak: null,
    curve: [],
    waitingMs: pieces.length ? pieces[0].at : now,
    thinkingMs: 0,
    answeringMs: 0,
  };
  if (!pieces.length) return speed;

  const first = pieces[0].at;
  const last = pieces[pieces.length - 1].at;
  const answer = pieces.find((piece) => piece.kind === "content")?.at;
  const end = Math.max(now, last);
  speed.thinkingMs = (answer ?? end) - first;
  speed.answeringMs = answer === undefined ? 0 : end - answer;

  // Rates count what arrived after the first piece: that one marks the start of
  // the clock, so its tokens took no measured time.
  let head = 0; // first piece inside the window
  let tail = 0; // first piece not yet arrived
  let inside = 0;
  const rateAt = (time) => {
    const from = Math.max(first, time - WINDOW_MS);
    while (tail < pieces.length && pieces[tail].at <= time) inside += pieces[tail++].tokens;
    while (head < tail && pieces[head].at <= from) inside -= pieces[head++].tokens;
    return time - from < MIN_SPAN_MS ? null : (inside * scale * 1000) / (time - from);
  };
  // The opening windows are short and jumpy, so the peak waits for a full one, or
  // for half of an answer too short to fill it.
  const settled = last - first >= WINDOW_MS ? WINDOW_MS : (last - first) / 2;
  const peak = (point) => {
    if (point.t >= settled && (!speed.peak || point.rate > speed.peak.rate)) speed.peak = point;
  };
  for (let time = first + MIN_SPAN_MS; time <= end; time += STEP_MS) {
    const rate = rateAt(time);
    if (rate === null) continue;
    const point = { t: time - first, rate };
    speed.curve.push(point);
    peak(point);
  }
  speed.live = rateAt(end);
  if (speed.live !== null) peak({ t: end - first, rate: speed.live });

  if (last - first >= MIN_SPAN_MS) {
    let after = 0;
    for (const piece of pieces) if (piece.at > first) after += piece.tokens;
    speed.average = (after * scale * 1000) / (last - first);
    // Windows end between pieces, the average on one: a steady run's peak could
    // read a touch below it.
    if (speed.peak && speed.peak.rate < speed.average) speed.peak = { ...speed.peak, rate: speed.average };
  }
  return speed;
}

/**
 * Several streams as one: `measure` for all their tokens together, on one clock.
 * Each run is `{ pieces, now, result, began }`; `now` is the time since the first
 * request went out.
 */
export function together(runs) {
  const speeds = runs.map((run) => measure(run.pieces, run.now, run.result));
  const start = Math.min(...runs.map((run) => run.began ?? 0));
  const shift = runs.map((run) => (run.began ?? 0) - start);
  const pieces = runs
    .flatMap((run, i) => run.pieces.map((piece) => ({ ...piece, at: piece.at + shift[i], tokens: piece.tokens * speeds[i].scale })))
    .sort((a, b) => a.at - b.at);
  const now = Math.max(...runs.map((run, i) => run.now + shift[i]));
  return {
    ...measure(pieces, now),
    now,
    tokens: speeds.reduce((sum, speed) => sum + speed.tokens, 0),
    estimated: speeds.some((speed) => speed.estimated),
  };
}

/** Mean speed in each `bucket` ms since the request was sent, for bars. `kind`
 * is what most of the bucket's text was; empty buckets have rate 0. */
export function buckets(pieces, now, scale, bucket) {
  const out = Array.from({ length: Math.ceil(now / bucket) }, () => ({ reasoning: 0, content: 0 }));
  for (const { at, kind, tokens } of pieces) {
    const slot = out[Math.min(out.length - 1, Math.floor(at / bucket))];
    if (slot) slot[kind] += tokens;
  }
  return out.map(({ reasoning, content }) => ({
    rate: ((reasoning + content) * scale * 1000) / bucket,
    kind: reasoning > content ? "reasoning" : "content",
  }));
}

/** The shortest clean bar length (ms) that fits `now` into `limit` bars. */
export function bucketSize(now, limit) {
  const steps = [250, 500, 1000, 2000, 5000, 10000, 20000, 30000, 60000];
  return steps.find((step) => now / step <= limit) ?? Math.ceil(now / limit / 60000) * 60000;
}
