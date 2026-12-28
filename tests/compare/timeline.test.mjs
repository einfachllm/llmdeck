import assert from "node:assert/strict";
import { test } from "node:test";
import { phases, timeAxis } from "../../llmdeck/static/compare/timeline.mjs";

test("the axis stands still while there is room and ends with the slowest model", () => {
  assert.deepEqual(timeAxis(0, false), { step: 1000, end: 6000 });
  assert.deepEqual(timeAxis(19_000, true), { step: 5000, end: 30_000 });
  assert.deepEqual(timeAxis(29_900, true), { step: 5000, end: 30_000 });
  assert.deepEqual(timeAxis(30_100, true), { step: 10_000, end: 60_000 });
  assert.deepEqual(timeAxis(181_000, false), { step: 45_000, end: 181_000 });
  const { step, end } = timeAxis(50 * 3_600_000, true);
  assert.ok(end >= 50 * 3_600_000 && end / step === 6);
});

test("the phases cover a run without gaps", () => {
  const pieces = [
    { at: 300, kind: "reasoning" },
    { at: 500, kind: "reasoning" },
    { at: 700, kind: "content" },
    { at: 900, kind: "content" },
  ];
  assert.deepEqual(phases(pieces, 1000), [
    { kind: "waiting", from: 0, to: 300 },
    { kind: "reasoning", from: 300, to: 500 },
    { kind: "content", from: 500, to: 1000 },
  ]);
  assert.deepEqual(phases([], 400), [{ kind: "waiting", from: 0, to: 400 }]);
  assert.deepEqual(phases([], 0), []);
});
