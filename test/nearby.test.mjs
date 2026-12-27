// What is near a place, on made-up answers in LTA's own shape.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({ stdin: { contents: 'export { nearby } from "./src/nearby"; export { Feeds } from "./src/feeds"; export { ToolError } from "./src/bus";', resolveDir: "." }, bundle: true, format: "esm", write: false });
const { nearby, Feeds, ToolError } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const NOW = Date.parse("2026-12-28T17:42:00+08:00");
const HERE = { name: "Sample Stop", lat: 1.3, lng: 103.8 };
const north = (m) => 1.3 + m / 111_195;
const park = (Development, m, AvailableLots, LotType = "C") => ({ CarParkID: Development, Area: "", Development, Location: m === null ? "" : `${north(m)} 103.8`, AvailableLots, LotType, Agency: "LTA" });
const flood = (over) => ({ alertId: "a", msgType: "Alert", expires: "2026-12-28T20:00:00+08:00", headline: "Flash Flood Alert", description: "Flash flood at Sample Rd.", instruction: "Please avoid this area.", areaDesc: "Sample Rd", circle: `${north(500)},103.8 0.05`, severity: "Minor", ...over });
const DATA = {
  CarParkAvailabilityv2: [park("Far", 900, 5), park("Near", 100, 12), park("Full", 200, 0), park("Bikes", 50, 3, "Y"), park("Lost", null, 9)],
  "Taxi-Availability": [{ Latitude: north(80), Longitude: 103.8 }, { Latitude: north(300), Longitude: 103.8 }, { Latitude: north(4000), Longitude: 103.8 }],
  "/TaxiStands": [{ Latitude: north(90), Longitude: 103.8, Bfa: "Yes", Type: "Stand", Name: "Sample Stand" }, { Latitude: north(120), Longitude: 103.8, Bfa: "No", Type: "Stop", Name: "Sample Bay" }],
  TrafficIncidents: [{ Type: "Accident", Latitude: north(1000), Longitude: 103.8, Message: "Accident on Sample Rd." }, { Type: "Roadwork", Latitude: 1.45, Longitude: 103.8, Message: "Works far away." }],
  "/PubFloodAlerts": [flood(), flood({ alertId: "old", expires: "2026-12-28T10:00:00+08:00", description: "Old." }), flood({ alertId: "b", description: "Cancelled one." }), flood({ alertId: "c", msgType: "Cancel", references: "PUB,b,2026" }), flood({ alertId: "d", circle: "", description: "Somewhere." })],
};
const feeds = {
  asked: [],
  async get(path) {
    this.asked.push(path);
    if (path.startsWith("/v3/BicycleParking")) return [{ Description: "SAMPLE RACK", Latitude: north(60), Longitude: 103.8, RackCount: 10, ShelterIndicator: "Y", SharedBicycleParking: "Yes" }];
    if (!DATA[path]) throw new ToolError("LTA's feed returned an error (500).");
    return DATA[path];
  },
  all(name) {
    return this.get(name);
  },
};
const ask = async (args) => (await nearby(feeds, {}, { stop_code: "10001", ...args }, (code) => (code === "10001" ? HERE : undefined), NOW)).text;

test("car parks, taxis, stands and bicycles come with their distance, the nearest first", async () => {
  const text = await ask({ kinds: ["car_parks", "taxis", "taxi_stands", "bicycle_parking"] });
  assert.match(text, /^Near Sample Stop \(10001\), distances in a straight line\.\n\nCar parks within 600 m and their free lots now:\n- Near: 12 free, 100 m \(LTA\)\n- Full: none free, 200 m \(LTA\)\nMany private/);
  assert.match(text, /Taxis for hire within 600 m: 2, the nearest 80 m away/);
  assert.match(text, /- Sample Stand, 90 m, barrier-free\n- Sample Bay, 120 m \(pick-up only\)\n/);
  assert.match(text, /- SAMPLE RACK: 10 lots, 60 m, sheltered, shared bicycles allowed/);
  assert.ok(feeds.asked.includes("/v3/BicycleParking?Lat=1.30000&Long=103.80000&Dist=0.6"));
  assert.match(await ask({ kinds: ["car_parks"], vehicle: "motorcycle" }), /for motorcycles:\n- Bikes: 3 free, 50 m/);
  assert.match(await ask({ kinds: ["car_parks"], within_metres: 1000 }), /- Far: 5 free, 900 m/);
});

test("incidents and floods, near a place or everywhere, without the old and cancelled ones", async () => {
  const near = await ask({ kinds: ["road_incidents", "floods"] });
  assert.match(near, /Road incidents within 3\.0 km: 1\n- Accident on Sample Rd\. \(1\.0 km away\)/);
  assert.match(near, /Flood alerts within 3\.0 km:\n- Flash flood at Sample Rd\. Please avoid this area\. \(500 m away\)\n- Somewhere\..*\(no position given\)\n/);
  assert.ok(!/Old\.|Cancelled/.test(near));
  assert.match(await ask({ stop_code: undefined, kinds: ["road_incidents"] }), /^Road incidents in Singapore: 2\n/);
});

test("one feed failing leaves the others, and unclear questions are sent back", async () => {
  const stands = DATA["/TaxiStands"];
  delete DATA["/TaxiStands"];
  assert.match(await ask({ kinds: ["taxi_stands", "taxis"] }), /Taxi stands: LTA's feed returned an error \(500\)\.\n\nTaxis for hire/);
  await assert.rejects(ask({ kinds: ["taxi_stands"] }), /returned an error/);
  DATA["/TaxiStands"] = stands;
  await assert.rejects(ask({ stop_code: undefined, kinds: ["taxis"] }), /Say where/);
  await assert.rejects(ask({ stop_code: "99999", kinds: ["taxis"] }), /no stop numbered 99999/);
  await assert.rejects(ask({ stop_code: undefined, latitude: 51.5, longitude: 0, kinds: ["taxis"] }), /in Singapore/);
  await assert.rejects(ask({ stop_code: undefined, latitude: 1.3, kinds: ["taxis"] }), /both be given/);
  await assert.rejects(ask({ kinds: ["boats"] }), /must be a list/);
  assert.match(await ask({ stop_code: undefined, station: "bayfront", kinds: ["taxis"] }), /^Near Bayfront station/);
});

test("a feed is asked once for many questions, page by page, and a failure is not kept", async () => {
  const real = globalThis.fetch;
  let calls = 0;
  let broken = true;
  globalThis.fetch = async (url) => {
    calls++;
    if (broken) return new Response("oops", { status: 500 });
    const from = Number(new URL(url).searchParams.get("$skip"));
    return Response.json({ value: Array.from({ length: Math.max(0, Math.min(500, 1700 - from)) }, (_, i) => from + i) });
  };
  const trace = { fetch: (_, url, init) => fetch(url, init) };
  try {
    const kept = new Feeds(() => "sample");
    await assert.rejects(kept.all("Sample", 60, trace), /error \(500\)/);
    broken = false;
    calls = 0;
    const [one, two] = await Promise.all([kept.all("Sample", 60, trace), kept.all("Sample", 60, trace)]);
    assert.deepEqual([one.length, two.length, one.at(-1), calls], [1700, 1700, 1699, 6]);
    await kept.all("Sample", 60, trace);
    assert.equal(calls, 6);
    await assert.rejects(new Feeds(() => undefined).get("/Sample", 60, trace), /key has not been added/);
  } finally {
    globalThis.fetch = real;
  }
});
