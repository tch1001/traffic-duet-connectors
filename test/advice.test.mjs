import test from "node:test";
import assert from "node:assert/strict";
import { advise } from "../src/advice.ts";

const cases = [
  // [minutes until each bus, walk, verdict, leave in]
  [[10, 30], 5, "no_rush", 4],
  [[6, 20], 5, "leave_now", 0],
  [[8, 20], 5, "leave_now", 2],
  [[4, 30], 5, "hurry", 0], // reachable only by hurrying, and the next one is far off
  [[4, 8], 5, "wait_for_later_bus", 2], // the next one is close, so not worth hurrying
  [[1, 30], 5, "wait_for_later_bus", 24], // can't be reached even in a hurry
  [[1, 3, 25], 5, "hurry", 0], // the first is lost, the second can be reached in a hurry
  [[4], 5, "hurry", 0],
  [[1], 8, "no_bus_you_can_catch", null],
  [[], 5, "no_bus_you_can_catch", null],
  [[0, 12], 0, "hurry", 0], // already at the stop as it pulls in
];
for (const [minutes, walk, verdict, leave] of cases) {
  test(`${JSON.stringify(minutes)} with a ${walk} min walk: ${verdict}`, () => {
    const a = advise("36", minutes.map((m) => ({ minutes: m })), walk);
    assert.equal(a.verdict, verdict, a.summary);
    assert.equal(a.leave_in_minutes, leave, a.summary);
  });
}
