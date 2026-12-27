// First and last buses around midnight, on made-up routes.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({ entryPoints: ["src/lines.ts"], bundle: true, format: "esm", write: false });
const { Lines, LINE_TABLES, busDay } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const at = (time) => Date.parse(`${time}:00+08:00`);

function table() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT, at INTEGER); CREATE TABLE stops (code TEXT PRIMARY KEY, name TEXT, road TEXT, lat REAL, lng REAL); ${LINE_TABLES}`);
  const rows = (sql, ...values) => db.prepare(sql).all(...values);
  for (const [code, lat] of [["10001", 1.3], ["10002", 1.31], ["10003", 1.311], ["10004", 1.4]]) rows("INSERT INTO stops VALUES (?, ?, 'Sample Rd', ?, 103.8)", code, `Stop ${code.at(-1)}`, lat);
  return { rows, lines: new Lines(rows, (work) => work(), () => "sample") };
}
const route = (ServiceNo, stops, [wd, sat, sun]) => stops.map((BusStopCode, i) => ({
  ServiceNo, Direction: 1, StopSequence: i + 1, BusStopCode, Distance: i,
  WD_FirstBus: wd[0], WD_LastBus: wd[1], SAT_FirstBus: sat[0], SAT_LastBus: sat[1], SUN_FirstBus: sun[0], SUN_LastBus: sun[1],
}));
async function load(lines, routes, after = 1e6) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (!routes) return new Response("oops", { status: 500 });
    const from = Number(searchParams.get("$skip"));
    return Response.json({ value: pathname.endsWith("BusRoutes") ? routes.slice(from, from + 500) : [] });
  };
  try {
    lines.due(0);
    await lines.work(Date.now() + after);
  } finally {
    globalThis.fetch = real;
  }
}
const ROUTES = [
  ...route("5", ["10001", "10002", "10004"], [["0530", "0030"], ["0600", "2400"], ["0700", "2330"]]),
  ...route("6", ["10001", "10003", "10004"], [["2330", "2310"], ["-", "-"], ["-", "-"]]),
];

test("a night bus belongs to the evening before", () => {
  assert.deepEqual(busDay(at("2026-12-28T00:20")), { type: 2, at: 1460 }, "Monday at 00:20 is still Sunday's service");
  assert.deepEqual(busDay(at("2026-12-28T04:00")), { type: 0, at: 240 });
  assert.deepEqual(busDay(at("2026-12-27T01:00")), { type: 1, at: 1500 });
});

test("the last bus is due, gone or not running, also after midnight", async () => {
  const { lines } = table();
  assert.throws(() => lines.info({ service: "5" }), /still being loaded/);
  await load(lines, ROUTES);
  const today = (time) => lines.info({ service: "5", stop_code: "10002" }, at(time)).text.split("\n")[1].split("Sundays 07:00 to 23:30. ")[1];
  assert.equal(today("2026-12-28T05:00"), "Today: first 05:30, last 00:30: not started yet.");
  assert.equal(today("2026-12-28T12:00"), "Today: first 05:30, last 00:30.");
  assert.equal(today("2026-12-28T23:45"), "Today: first 05:30, last 00:30: the last one is due in 45 min.");
  assert.equal(today("2026-12-29T00:20"), "Tonight, still on weekday times: first 05:30, last 00:30: the last one is due in 10 min.");
  assert.equal(today("2026-12-29T00:31"), "Tonight, still on weekday times: first 05:30, last 00:30: the last one has gone.");
  assert.equal(today("2026-12-27T00:05"), "Tonight, still on Saturday times: first 06:00, last 00:00: the last one has gone.");
  assert.match(lines.info({ service: "6" }, at("2026-12-28T12:00")).text, /Today: first 23:30, last 23:10\./, "nothing is claimed when LTA's times don't add up");
  assert.match(lines.info({ service: "6" }, at("2026-12-27T12:00")).text, /Today: not on Sundays/);
});

test("direct buses count stops a short walk away, and those still running come first", async () => {
  const { lines } = table();
  await load(lines, ROUTES);
  const { buses } = lines.info({ from_stop: "10002", to_stop: "10004" }, at("2026-12-28T12:00")).data;
  assert.deepEqual(buses.map((b) => [b.service, b.board.code, b.board.metres_away]), [["5", "10002", 0], ["6", "10003", 111]]);
  assert.deepEqual(lines.info({ from_stop: "10004", to_stop: "10001" }).data.buses, []);
});

test("a failed or far too short reload keeps the old table", async () => {
  const { lines, rows } = table();
  await load(lines, null);
  assert.throws(() => lines.info({ service: "5" }), /not loaded yet\. LTA's feed returned an error \(500\)/);
  await load(lines, ROUTES, 1e9);
  for (const bad of [null, []]) {
    rows("UPDATE meta SET at = 0 WHERE key = 'lines_job'");
    await load(lines, bad);
    assert.match(lines.info({ service: "5" }).text, /^Bus 5/);
    assert.ok(lines.due() > Date.now() + 3e6 && lines.due() < Date.now() + 4e6, "and it tries again in an hour");
  }
});
