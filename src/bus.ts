// Everything that talks to LTA DataMall. The account key is only ever sent to this host.
import { row, rows } from "./db";
import type { Trace } from "./log";
import type { Db, Result, Statement } from "./store";

const BASE = "https://datamall2.mytransport.sg/ltaodataservice";
const MONTH = 30 * 24 * 3600_000;

/** What is needed to ask LTA: the key, and where to note how it went. */
export interface Lta {
  LTA_ACCOUNT_KEY?: string;
  TRACE: Trace;
}

/** A problem worth telling the person about, in words they can use. */
export class ToolError extends Error {}

export interface Arrival {
  minutes: number; // whole minutes from now, rounded down so we never promise extra time
  time: string; // Singapore clock time, HH:MM
  live: boolean; // true: from the bus's position. false: from the timetable only
  crowding: string | null;
  deck: string | null;
  wheelchair: boolean;
}
export interface Service {
  service: string;
  arrivals: Arrival[];
}
export interface Stop {
  code: string;
  name: string;
  road: string;
  lat: number;
  lng: number;
  metres?: number;
}

export async function askLta(env: Lta, path: string): Promise<string> {
  const key = env.LTA_ACCOUNT_KEY;
  if (!key) throw new ToolError("Live transport data is not available yet: the LTA key has not been added to this connector.");
  let res: Response;
  try {
    res = await env.TRACE.fetch(`lta ${path.split("?")[0].split("/").pop()}`, BASE + path, {
      headers: { AccountKey: key.trim(), accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) return await res.text();
  } catch {
    throw new ToolError("LTA's feed did not answer in time. Try again in a moment.");
  }
  if (res.status === 401 || res.status === 403) {
    throw new ToolError(`LTA refused the request (${res.status}). The key may be wrong, or not active yet.`);
  }
  if (res.status === 429) throw new ToolError("LTA says too many requests were made. Try again in a minute.");
  throw new ToolError(`LTA's feed returned an error (${res.status}). Try again in a moment.`);
}
export const unreadable = () => new ToolError("LTA's feed sent an answer that could not be read.");

const CROWDING: Record<string, string> = { SEA: "seats available", SDA: "standing room", LSD: "nearly full" };
const DECK: Record<string, string> = { SD: "single deck", DD: "double deck", BD: "bendy" };

// Singapore is always 8 hours ahead of UTC, so no time zone library is needed.
export const sgTime = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(11, 16);

function toArrival(bus: any, now: number): Arrival | null {
  const at = Date.parse(bus?.EstimatedArrival ?? ""); // blank when there is no further bus
  if (Number.isNaN(at) || at < now - 60_000) return null; // gone for over a minute
  return {
    minutes: Math.max(0, Math.floor((at - now) / 60_000)),
    time: sgTime(at),
    live: Number(bus.Monitored) === 1,
    crowding: CROWDING[bus.Load] ?? null,
    deck: DECK[bus.Type] ?? null,
    wheelchair: bus.Feature === "WAB",
  };
}

export async function busArrivals(env: Lta, stop: string, service?: string): Promise<Service[]> {
  const text = await askLta(env, `/v3/BusArrival?BusStopCode=${stop}${service ? `&ServiceNo=${service}` : ""}`);
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    throw unreadable();
  }
  const now = Date.now();
  return (Array.isArray(body?.Services) ? body.Services : [])
    .map((s: any) => ({
      service: String(s.ServiceNo),
      arrivals: [s.NextBus, s.NextBus2, s.NextBus3]
        .map((b) => toArrival(b, now))
        .filter((a): a is Arrival => a !== null)
        .sort((a, b) => a.minutes - b.minutes),
    }))
    .sort((a: Service, b: Service) => parseInt(a.service) - parseInt(b.service) || (a.service < b.service ? -1 : 1));
}

// ---- stop list. The store fetches LTA's pages and saves them as they come, which keeps the Worker itself
// inside the free plan's 10 ms of processor time.

const SAVE_PAGE = `
  INSERT INTO stops (code, name, road, lat, lng, words)
  SELECT v->>'BusStopCode', v->>'Description', v->>'RoadName', v->>'Latitude', v->>'Longitude',
    ' ' || lower(replace(replace(replace(replace(replace(
      (v->>'BusStopCode') || ' ' || (v->>'Description') || ' ' || (v->>'RoadName'), '''', ''), '-', ' '), '/', ' '), '(', ' '), '.', ' ')) || ' '
  FROM (SELECT value AS v FROM json_each(?, '$.value')) WHERE true
  ON CONFLICT (code) DO UPDATE SET name = excluded.name, road = excluded.road, lat = excluded.lat, lng = excluded.lng, words = excluded.words`;

export async function loadStops(env: Lta, db: { run(s: Statement[]): Promise<Result[]> }): Promise<void> {
  // About 5,200 stops, 500 to a page. Four at a time, until a page comes back short.
  for (let first = 0, more = true; more && first < 20; first += 4) {
    const pages = await Promise.all([0, 1, 2, 3].map((i) => askLta(env, `/BusStops?$skip=${(first + i) * 500}`)));
    let saved: { changes: number }[];
    try {
      saved = await db.run(pages.map((page) => [SAVE_PAGE, page]));
    } catch {
      throw unreadable();
    }
    if (first === 0 && !saved[0].changes) throw new ToolError("LTA returned an empty list of bus stops.");
    more = saved.every((r) => r.changes >= 500);
  }
  await db.run([["INSERT OR REPLACE INTO meta VALUES ('stops', '', ?)", Date.now()]]);
}

async function ensureStops(env: Lta, db: Db, ctx: ExecutionContext) {
  const loaded = await row<{ at: number }>(db, "SELECT at FROM meta WHERE key = 'stops'");
  if (!loaded) {
    const { problem, made } = await db.loadStops(env.LTA_ACCOUNT_KEY);
    env.TRACE.add(made);
    if (problem) throw new ToolError(problem);
  } else if (loaded.at < Date.now() - MONTH) ctx.waitUntil(db.loadStops(env.LTA_ACCOUNT_KEY).then(() => {}, () => {})); // the old list still answers
}

export async function getStop(env: Lta, db: Db, ctx: ExecutionContext, code: string) {
  await ensureStops(env, db, ctx);
  return row<Stop>(db, "SELECT code, name, road, lat, lng FROM stops WHERE code = ?", code);
}

// LTA shortens words in stop names, so look for the short form as well.
const SHORT: Record<string, string> = {
  after: "aft", before: "bef", opposite: "opp", station: "stn", mrt: "stn", block: "blk", avenue: "ave", road: "rd",
  street: "st", drive: "dr", interchange: "int", school: "sch", primary: "pr", secondary: "sec", centre: "ctr",
  center: "ctr", building: "bldg", college: "coll", commonwealth: "cwealth", north: "nth", south: "sth",
  central: "ctrl", park: "pk", hospital: "hosp", university: "univ", crescent: "cres", close: "cl",
};

export async function findStops(
  env: Lta,
  db: Db,
  ctx: ExecutionContext,
  q: { text?: string; lat?: number; lng?: number; limit: number },
): Promise<Stop[]> {
  await ensureStops(env, db, ctx);
  const words = (q.text ?? "").toLowerCase().replace(/['’]/g, "").split(/[^a-z0-9]+/).filter(Boolean).slice(0, 8).map((w) => w.slice(0, 40)); // SQLite here takes 50 letters in a search
  const binds: (string | number)[] = [];
  const where = words.map((w) => {
    binds.push(`% ${w}%`, `% ${SHORT[w] ?? w}%`);
    return "(words LIKE ? OR words LIKE ?)";
  });
  const near = q.lat !== undefined && q.lng !== undefined;
  let order = "code";
  if (near) {
    order = "(lat - ?) * (lat - ?) + (lng - ?) * (lng - ?)"; // so near the equator, degrees are square enough to sort by
    binds.push(q.lat!, q.lat!, q.lng!, q.lng!);
  } else if (words.length) {
    order = `${words.map(() => "(words LIKE ? OR words LIKE ?)").join(" + ")} DESC, code`; // whole words first
    for (const w of words) binds.push(`% ${w} %`, `% ${SHORT[w] ?? w} %`);
  }
  const found = await rows<Stop>(
    db,
    `SELECT code, name, road, lat, lng FROM stops ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order} LIMIT ?`,
    ...binds, q.limit,
  );
  return near ? found.map((s) => ({ ...s, metres: metres(q.lat!, q.lng!, s.lat, s.lng) })) : found;
}

export function metres(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = Math.PI / 180;
  const x = (bLng - aLng) * rad * Math.cos(((aLat + bLat) / 2) * rad);
  return Math.round(Math.hypot(x, (bLat - aLat) * rad) * 6_371_000);
}
