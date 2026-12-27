// Train alerts, crowding and lifts, on made-up answers in LTA's own shape (Annex C of its guide).
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({ entryPoints: ["src/trains.ts"], bundle: true, format: "esm", write: false });
const { alertsFor, findLine, trainStatus } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const NOW = Date.parse("2026-12-28T17:42:00+08:00");
const stamp = (time) => `2026-12-28T${time}:00+08:00`;

const FINE = { Status: 1, AffectedSegments: [], Message: [] };
const BROKEN = {
  Status: 2,
  AffectedSegments: [
    { Line: "NEL", Direction: "HarbourFront", Stations: "NE8,NE7,NE6", FreePublicBus: "NE8,NE7,NE6", FreeMRTShuttle: "", MRTShuttleDirection: "" },
    { Line: "DTL", Direction: "Both", Stations: "DT5,DT6", FreePublicBus: "Free bus service island wide", FreeMRTShuttle: "DT5,DT6", MRTShuttleDirection: "Both" },
  ],
  Message: [{ Content: "1710hrs: NEL - No train service due to a signalling fault.", CreatedDate: "2026-12-28 17:12:00" }],
};
const feeds = (over = {}) => ({
  asked: [],
  async get(path) {
    this.asked.push(path);
    const answers = {
      "/TrainServiceAlerts": FINE,
      "/v2/FacilitiesMaintenance": [{ Line: "NEL", StationCode: "NE6", StationName: "Dhoby Ghaut", LiftDesc: "EXIT B STREET LEVEL - CONCOURSE" }],
      "/PCDRealTime?TrainLine=NSL": [{ Station: "NS24", EndTime: stamp("17:50"), CrowdLevel: "h" }, { Station: "NS22", EndTime: stamp("17:50"), CrowdLevel: "l" }, { Station: "NS1", EndTime: stamp("17:50"), CrowdLevel: "NA" }],
      "/PCDRealTime?TrainLine=NEL": [{ Station: "NE6", EndTime: "2026-07-11T23:50:00+08:00", CrowdLevel: "l" }],
      "/PCDRealTime?TrainLine=CCL": [],
      "/PCDForecast?TrainLine=NSL": [{ Date: stamp("00:00"), Stations: [{ Station: "NS24", Interval: [["17:30", "m"], ["18:00", "h"], ["18:30", "h"], ["19:00", "l"]].map(([t, CrowdLevel]) => ({ Start: stamp(t), CrowdLevel })) }] }],
      "/PCDForecast?TrainLine=NEL": [], "/PCDForecast?TrainLine=CCL": [], ...over,
    };
    if (answers[path] === undefined) throw new Error(`asked for ${path}`);
    return answers[path];
  },
});

test("lines are known by every name in use", () => {
  for (const [text, line] of [["NSL", "NS"], ["ns", "NS"], ["North-South Line", "NS"], ["north south", "NS"], ["Circle", "CC"], ["CE", "CC"], ["SLRT", "SK"], ["STL", "SK"], ["Punggol LRT", "PG"], ["Thomson-East Coast Line", "TE"], ["CGL", "CG"], ["Bus", undefined], ["", undefined]]) {
    assert.equal(findLine(text), line, text);
  }
});

test("a trip hears only of trouble on its own lines", async () => {
  assert.deepEqual(await alertsFor(feeds({ "/TrainServiceAlerts": BROKEN }), {}, ["NS", "CC"]), []);
  assert.deepEqual(await alertsFor(feeds({ "/TrainServiceAlerts": BROKEN }), {}, ["NE"]), [
    "North-East Line: trains disrupted between Boon Keng (NE8)".replace("Boon Keng (NE8)", "Farrer Park (NE8)") + " and Dhoby Ghaut (NE6), towards HarbourFront. Free public buses run at the affected stations.",
    "LTA's notice of 2026-12-28 17:12:00: 1710hrs: NEL - No train service due to a signalling fault.",
  ]);
  const minor = { Status: 1, AffectedSegments: [], Message: [{ Content: "EWL: add 10 minutes of travel time.", CreatedDate: "" }] };
  assert.deepEqual(await alertsFor(feeds({ "/TrainServiceAlerts": minor }), {}, ["Changi Airport Branch Line", "CG"]), ["LTA's notice: EWL: add 10 minutes of travel time."]);
  const none = feeds();
  assert.deepEqual(await alertsFor(none, {}, []), []);
  assert.equal(none.asked.length, 0);
});

test("a station gives its crowding now and later, leaving out figures that stand still", async () => {
  const { text, data } = await trainStatus(feeds(), {}, { station: "dhoby ghaut mrt" }, NOW);
  assert.match(text, /^No disruption reported on the .*\nDhoby Ghaut \(NS24, North-South Line\): very crowded now; expected 18:00 very crowded, 18:30 very crowded, 19:00 not crowded\n/);
  assert.ok(!text.includes("(NE6, North-East Line)"), "that figure is from July");
  assert.match(text, /Lifts under maintenance at Dhoby Ghaut: exit b street level - concourse\.\nChecked at 17:42/);
  assert.deepEqual(data.station.codes, ["CC1", "NE6", "NS24"]);
  assert.match((await trainStatus(feeds(), {}, { station: "NS24", time: "18:30" }, NOW)).text, /: expected 18:30 very crowded, 19:00 not crowded/);
});

test("a line lists its crowded stations, and disruptions elsewhere are named", async () => {
  const { text } = await trainStatus(feeds({ "/TrainServiceAlerts": BROKEN }), {}, { line: "NSL" }, NOW);
  assert.match(text, /^No disruption reported on the North-South Line\.\nElsewhere: North-East Line: trains disrupted.*Downtown Line: trains disrupted.*both ways\. Free buses run island-wide\. Free shuttle buses run\.\n/);
  assert.match(text, /Crowded now: Dhoby Ghaut \(NS24\) very crowded\. The other/);
  assert.match(text, /No lift under maintenance on this line/);
  assert.match((await trainStatus(feeds(), {}, {}, NOW)).text, /^No disruption reported on any train line\.\nLifts under maintenance: Dhoby Ghaut \(NE6\) exit b/);
});

test("unclear stations, lines and times are asked about", async () => {
  await assert.rejects(trainStatus(feeds(), {}, { station: "bay" }, NOW), /Which station: .*Marina Bay/);
  await assert.rejects(trainStatus(feeds(), {}, { station: "Nowhere" }, NOW), /no train station called "Nowhere"/);
  await assert.rejects(trainStatus(feeds(), {}, { line: "Purple" }, NOW), /no train line called "Purple"/);
  await assert.rejects(trainStatus(feeds(), {}, { station: "Orchard", time: "later" }, NOW), /time must be/);
});
