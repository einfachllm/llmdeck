// The timeline: what every model was doing when, on one time axis.

const STEPS = [1, 2, 3, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 300, 600, 900, 1800, 3600].map((seconds) => seconds * 1000);
const MAX_STEPS = 6;

/**
 * The axis all models share, in ms: a mark every `step`, up to `end`. While a
 * model runs there is room ahead, so the axis stands still and changes only when
 * it is full. Afterwards it ends with the slowest model.
 */
export function timeAxis(longest, running) {
  const step = STEPS.find((ms) => longest <= ms * MAX_STEPS) ?? Math.ceil(longest / MAX_STEPS);
  return { step, end: running || longest <= 0 ? step * MAX_STEPS : longest };
}

/**
 * What a run did up to `now`: `{ kind, from, to }`, first "waiting", then by turns
 * "reasoning" and "content". A piece took from the one before it until it arrived.
 */
export function phases(pieces, now) {
  const all = [{ kind: "waiting", from: 0, to: pieces[0]?.at ?? now }];
  for (const { kind, at } of pieces) {
    const last = all.at(-1);
    if (last.kind === kind) last.to = at;
    else all.push({ kind, from: last.to, to: at });
  }
  all.at(-1).to = Math.max(all.at(-1).to, now);
  return all.filter(({ from, to }) => to > from);
}
