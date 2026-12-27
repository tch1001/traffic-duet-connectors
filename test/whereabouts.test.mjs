// Where someone is: which point counts, when it goes, and what a late update can't do. All positions are made up.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({ entryPoints: ["src/whereabouts.ts"], bundle: true, format: "esm", write: false });
const { Whereabouts, PLACE_TABLES, describe, age } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const T = Date.parse("2026-12-28T17:00:00+08:00");
const MIN = 60_000;

function place() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE people (id INTEGER PRIMARY KEY, status TEXT); INSERT INTO people VALUES (1, 'in'), (2, 'in'), (3, 'new'); ${PLACE_TABLES}`);
  const rows = (sql, ...values) => db.prepare(sql).all(...values);
  return { rows, where: new Whereabouts(rows) };
}
const point = (message, minute, over = {}) => ({ message, edit: false, sent: T, at: T + minute * MIN, period: 3600, lat: 1.3 + minute / 1000, lng: 103.83, ...over });
const moved = (message, minute, over = {}) => point(message, minute, { edit: true, ...over });
const kept = (rows) => rows("SELECT * FROM whereabouts WHERE lat IS NOT NULL").length;

test("a live location follows, and an update that was overtaken doesn't move it back", () => {
  const { where } = place();
  assert.equal(where.share(1, point(10, 0), T), true);
  assert.equal(where.share(1, moved(10, 5), T + 5 * MIN), true);
  assert.equal(where.share(1, moved(10, 3), T + 5 * MIN), false);
  const { here } = where.find(1, T + 6 * MIN);
  assert.deepEqual([here.latitude, here.at, here.live, here.until], [1.305, T + 5 * MIN, true, T + 60 * MIN]);
  assert.equal(where.find(2, T).here, null, "nobody else's");
  assert.equal(where.share(3, point(1, 0), T), false, "nothing is kept of someone without access");
  assert.equal(where.share(2, moved(99, 1), T), false, "an update to something never shared");
});

test("it is gone when they stop, when its time is over, and after a day of silence", () => {
  const { rows, where } = place();
  where.share(1, point(10, 0), T);
  where.share(1, moved(10, 2, { period: undefined }), T + 2 * MIN);
  assert.equal(where.find(1, T + 2 * MIN).here, null);
  assert.equal(kept(rows), 0);
  assert.equal(where.share(1, moved(10, 3), T + 3 * MIN), false, "a late one doesn't bring it back");

  where.share(1, point(11, 4), T + 4 * MIN);
  assert.equal(where.due(), T + 60 * MIN);
  where.tidy(T + 60 * MIN);
  assert.deepEqual([kept(rows), where.due()], [0, Infinity]);

  where.share(1, point(12, 0, { period: 0x7fffffff }), T);
  assert.equal(where.find(1, T).here.until, null);
  assert.equal(where.due(), T + 1440 * MIN);
  assert.equal(where.find(1, T + 1441 * MIN).here, null);
  assert.equal(where.share(1, moved(12, 1500), T + 1500 * MIN), false, "one with a fixed hour is over by then");
});

test("an open-ended one goes on after a silent day", () => {
  const { where } = place();
  where.share(1, point(12, 0, { period: 0x7fffffff }), T);
  assert.equal(where.find(1, T + 1441 * MIN).here, null);
  assert.equal(where.share(1, moved(12, 1500, { period: 0x7fffffff }), T + 1500 * MIN), true);
  assert.equal(where.find(1, T + 1500 * MIN).here.live, true);
});

test("a place sent once is kept for an hour, and the newest point counts", () => {
  const { where } = place();
  where.share(1, point(10, 0), T);
  where.share(1, point(11, 5, { period: undefined, lat: 1.35 }), T + 5 * MIN);
  assert.deepEqual([where.find(1, T + 5 * MIN).here.latitude, where.find(1, T + 5 * MIN).here.live], [1.35, false]);
  where.share(1, moved(10, 6), T + 6 * MIN);
  assert.equal(where.find(1, T + 6 * MIN).here.live, true);
  where.share(2, point(20, 0, { period: undefined }), T);
  assert.ok(where.find(2, T + 59 * MIN).here);
  assert.equal(where.find(2, T + 60 * MIN).here, null);
});

test("stopping forgets at once, names the message to delete, and notices a phone that goes on", () => {
  const { rows, where } = place();
  assert.deepEqual(where.stop(1, T), { message: null, had: false });
  where.share(1, point(10, 0), T);
  where.share(1, point(11, 1, { period: undefined }), T + MIN);
  assert.deepEqual(where.stop(1, T + 2 * MIN), { message: 10, had: true });
  assert.equal(kept(rows), 0);
  assert.equal(where.share(1, moved(10, 2), T + 2 * MIN + 1000), false);
  assert.deepEqual(where.find(1, T + 3 * MIN), { here: null, ignored: false }, "one that was on its way is nothing to worry about");
  assert.equal(where.share(1, moved(10, 4), T + 4 * MIN), false);
  assert.deepEqual(where.find(1, T + 4 * MIN), { here: null, ignored: true });
  assert.equal(kept(rows), 0);
  assert.equal(where.stop(1, T + 5 * MIN).message, 10, "asked again, it is deleted again");
  assert.equal(where.share(1, point(13, 6), T + 6 * MIN), true, "they can start anew");
});

test("the answer says how old and how exact it is, and what is around", () => {
  const { where } = place();
  where.share(1, point(10, 0, { lat: 1.30398, lng: 103.83224, accuracy: 12.4, heading: 90 }), T);
  const { here } = where.find(1, T);
  const { text, data } = describe(here, [{ code: "09048", name: "Sample Stop", road: "Sample Rd", metres: 40 }], T + 14_000);
  assert.match(text, /^Live location, from 14 seconds ago, to about 12 m\.\nPosition 1\.30398, 103\.83224, facing east; shared until 18:00\.\nBus stops in a straight line: Sample Stop, Sample Rd \(09048\) 40 m\.\nTrain stations: Orchard \d+ m; /);
  assert.deepEqual([data.seconds_old, data.stations[0].name], [14, "Orchard"]);
  assert.match(age(here, T + 20 * MIN), /from 20 minutes ago.*nothing newer: they may be standing still/);
  assert.match(describe({ ...here, latitude: 51.5, longitude: 0 }, [], T).text, /outside Singapore/);
});
