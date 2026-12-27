// Trains: disruptions, how crowded stations are, and lifts under maintenance, from LTA.
import { ToolError } from "./bus";
import type { Feeds } from "./feeds";
import type { Trace } from "./log";
import { STATIONS } from "./stations";

const SGT = 8 * 3600_000;
const MINUTE = 60_000;

// By the letters in station codes. LTA's alerts and its crowding figures name some lines differently.
const LINES: Record<string, { name: string; alert: string; crowd: string }> = {
  NS: { name: "North-South Line", alert: "NSL", crowd: "NSL" },
  EW: { name: "East-West Line", alert: "EWL", crowd: "EWL" },
  CG: { name: "East-West Line (Changi Airport branch)", alert: "EWL", crowd: "CGL" },
  NE: { name: "North-East Line", alert: "NEL", crowd: "NEL" },
  CC: { name: "Circle Line", alert: "CCL", crowd: "CCL" },
  DT: { name: "Downtown Line", alert: "DTL", crowd: "DTL" },
  TE: { name: "Thomson-East Coast Line", alert: "TEL", crowd: "TEL" },
  BP: { name: "Bukit Panjang LRT", alert: "BPL", crowd: "BPL" },
  SK: { name: "Sengkang LRT", alert: "STL", crowd: "SLRT" },
  PG: { name: "Punggol LRT", alert: "PTL", crowd: "PLRT" },
};
const ALSO: Record<string, string> = { CE: "CC", SW: "SK", SE: "SK", ST: "SK", PW: "PG", PE: "PG", PT: "PG" };
const lineOf = (station: string) => {
  const letters = station.slice(0, 2);
  return LINES[letters] ? letters : ALSO[letters];
};
const NAMES = new Map(STATIONS.map(([code, name]) => [code, name]));
const stationName = (code: string) => (NAMES.has(code) ? `${NAMES.get(code)} (${code})` : code);
const alertName = (code: string) => Object.values(LINES).find((l) => l.alert === code)?.name ?? code;

const bare = (text: string) => text.toLowerCase().replace(/\b(mrt|lrt|station|stn|line)\b/g, "").replace(/[^a-z0-9]/g, "");
/** The line someone means by "NSL", "NS" or "north south line". Also takes Google's names. */
export function findLine(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const short = text.trim().toUpperCase();
  const found = Object.entries(LINES).find(([letters, l]) => [letters, l.alert, l.crowd].includes(short));
  if (found) return found[0];
  if (ALSO[short]) return ALSO[short];
  const word = bare(text);
  return word.length < 4 ? undefined : Object.entries(LINES).find(([, l]) => bare(l.name).startsWith(word) || word.startsWith(bare(l.name)))?.[0];
}
function findStation(text: string): { name: string; codes: string[] } {
  const code = text.trim().toUpperCase();
  const name = NAMES.get(code) ?? (() => {
    const word = bare(text);
    const names = [...new Set(NAMES.values())];
    const hits = names.filter((n) => bare(n) === word);
    const some = hits.length || word.length < 3 ? hits : names.filter((n) => bare(n).includes(word));
    if (some.length > 1) throw new ToolError(`Which station: ${some.slice(0, 8).join(", ")}?`);
    if (!some.length) throw new ToolError(`There is no train station called "${text.slice(0, 60)}" in LTA's list. Try its full name or its code, such as NS22.`);
    return some[0];
  })();
  return { name, codes: STATIONS.filter((s) => s[1] === name).map((s) => s[0]) };
}

/** Where a station is. One with several lines has several positions, close together. */
export function stationPlace(text: string): { name: string; lat: number; lng: number } {
  const { name, codes } = findStation(text);
  const [, , lat, lng] = STATIONS.find(([code]) => code === codes[0])!;
  return { name: `${name} station`, lat, lng };
}

// ---- disruptions

export interface Alert {
  line: string; // LTA's code, such as NEL
  text: string;
}
const listed = (codes: unknown) => String(codes ?? "").split(/[,;]/).map((c) => c.trim()).filter(Boolean);
/** What LTA says is wrong now: stretches without trains, and its notices. */
export async function alerts(feeds: Feeds, trace: Trace): Promise<{ disrupted: Alert[]; notices: { text: string; at: string }[] }> {
  const value = await feeds.get("/TrainServiceAlerts", 60, trace);
  const segments = Number(value.Status) === 2 && Array.isArray(value.AffectedSegments) ? value.AffectedSegments : [];
  return {
    disrupted: segments.map((s: any) => {
      const stations = listed(s.Stations);
      const where = stations.length > 1 ? `between ${stationName(stations[0])} and ${stationName(stations.at(-1)!)}` : stations.length ? `at ${stationName(stations[0])}` : "";
      const way = !s.Direction || /^both$/i.test(s.Direction) ? "both ways" : `towards ${s.Direction}`;
      const free = [
        /island ?wide/i.test(s.FreePublicBus ?? "") ? "Free buses run island-wide." : s.FreePublicBus ? "Free public buses run at the affected stations." : "",
        s.FreeMRTShuttle ? "Free shuttle buses run." : "",
      ];
      return { line: String(s.Line), text: [`${alertName(String(s.Line))}: trains disrupted ${where}, ${way}.`.replace("  ", " "), ...free].filter(Boolean).join(" ") };
    }),
    notices: (Array.isArray(value.Message) ? value.Message : []).slice(0, 5).map((m: any) => ({ text: String(m.Content ?? "").slice(0, 600), at: String(m.CreatedDate ?? "") })),
  };
}
/** The alerts that matter to someone on these lines, given as Google or LTA names them. */
export async function alertsFor(feeds: Feeds, trace: Trace, lines: string[]): Promise<string[]> {
  const codes = new Set(lines.map(findLine).filter(Boolean).map((l) => LINES[l!].alert));
  if (!codes.size) return [];
  const { disrupted, notices } = await alerts(feeds, trace);
  return [
    ...disrupted.filter((a) => codes.has(a.line)).map((a) => a.text),
    ...notices.filter((n) => [...codes].some((c) => new RegExp(`\\b${c}\\b`).test(n.text) || n.text.includes(alertName(c)))).map((n) => `LTA's notice${n.at ? ` of ${n.at}` : ""}: ${n.text}`),
  ];
}

// ---- crowding

const LEVELS: Record<string, string> = { l: "not crowded", m: "moderately crowded", h: "very crowded" };
const clock = (ms: number) => new Date(ms + SGT).toISOString().slice(11, 16);

/** How crowded each station of a line is now. One of LTA's feeds has stood still for months, so old figures are left out. */
async function crowdNow(feeds: Feeds, trace: Trace, line: string, now: number): Promise<Map<string, string>> {
  const rows = (await feeds.get(`/PCDRealTime?TrainLine=${LINES[line].crowd}`, 300, trace)) as any[];
  return new Map(rows.filter((r) => Date.parse(r.EndTime) > now - 40 * MINUTE && LEVELS[r.CrowdLevel]).map((r) => [String(r.Station), LEVELS[r.CrowdLevel]]));
}
/** What LTA expects at one station from a time on, by the half hour. */
async function crowdLater(feeds: Feeds, trace: Trace, line: string, station: string, from: number, count: number): Promise<{ time: string; level: string }[]> {
  const days = (await feeds.get(`/PCDForecast?TrainLine=${LINES[line].crowd}`, 3600, trace)) as any[];
  return days
    .flatMap((d) => (d.Stations ?? []).filter((s: any) => s.Station === station).flatMap((s: any) => s.Interval ?? []))
    .filter((i: any) => Date.parse(i.Start) > from - 30 * MINUTE && LEVELS[i.CrowdLevel])
    .slice(0, count)
    .map((i: any) => ({ time: clock(Date.parse(i.Start)), level: LEVELS[i.CrowdLevel] }));
}

export const TRAIN_TOOL = {
  name: "train_status",
  title: "Trains: disruptions, crowding, lifts",
  description:
    "Singapore's MRT and LRT right now, from LTA: disruptions and delays, how crowded a station is and is expected to be, and station lifts " +
    "under maintenance. Without station or line it covers disruptions and lifts everywhere. Use it for 'is the MRT running', 'is it crowded at' " +
    "and for people who need a lift. It has no train times: for those and for routes, use compute_routes.",
  inputSchema: {
    type: "object",
    properties: {
      station: { type: "string", maxLength: 60, description: "A name or code, e.g. Orchard or NS22" },
      line: { type: "string", maxLength: 40, description: "Instead of station, e.g. North-South Line or NSL" },
      time: { type: "string", description: "With station: the expected crowding from then on, today, e.g. 18:00" },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
};

export async function trainStatus(feeds: Feeds, trace: Trace, args: any, now = Date.now()) {
  const station = args.station ? findStation(String(args.station)) : undefined;
  const line = !station && args.line ? findLine(String(args.line)) : undefined;
  if (args.line && !station && !line) throw new ToolError(`There is no train line called "${String(args.line).slice(0, 40)}". Try ${Object.values(LINES).map((l) => l.alert).filter((c, i, all) => all.indexOf(c) === i).join(", ")}.`);
  let from = now;
  if (args.time) {
    const [, h, m] = /^(?:\d{4}-\d\d-\d\d[T ])?([01]?\d|2[0-3]):([0-5]\d)/.exec(String(args.time).trim()) ?? [];
    if (!h) throw new ToolError("time must be a time today, such as 18:00.");
    from = Math.floor((now + SGT) / 86_400_000) * 86_400_000 - SGT + (Number(h) * 60 + Number(m)) * MINUTE;
  }
  const lines = station ? [...new Set(station.codes.map(lineOf))].filter(Boolean) as string[] : line ? [line] : [];

  const [state, lifts] = await Promise.all([alerts(feeds, trace), feeds.get("/v2/FacilitiesMaintenance", 600, trace) as Promise<any[]>]);
  const codes = new Set(lines.map((l) => LINES[l].alert));
  const disrupted = state.disrupted.filter((a) => !codes.size || codes.has(a.line));
  const text = [
    disrupted.length ? disrupted.map((a) => a.text).join("\n") : `No disruption reported${codes.size ? ` on the ${lines.map((l) => LINES[l].name).join(" or ")}` : " on any train line"}.`,
    ...(codes.size && !disrupted.length && state.disrupted.length ? [`Elsewhere: ${state.disrupted.map((a) => a.text).join(" ")}`] : []),
    ...state.notices.map((n) => `LTA's notice${n.at ? ` of ${n.at}` : ""}: ${n.text}`),
  ];
  const data: Record<string, unknown> = { disruptions: state.disrupted, notices: state.notices };

  if (station) {
    // One line after another: LTA turns away many at once.
    const crowding: object[] = [];
    for (const code of station.codes) {
      const l = lineOf(code);
      if (!l) continue;
      const level = args.time ? undefined : (await crowdNow(feeds, trace, l, now).catch(() => new Map<string, string>())).get(code);
      const later = await crowdLater(feeds, trace, l, code, args.time ? from : now + 30 * MINUTE, 4).catch(() => []);
      if (!level && !later.length) continue;
      crowding.push({ code, line: LINES[l].name, now: level, expected: later });
      text.push(`${station.name} (${code}, ${LINES[l].name}): ${[level ? `${level} now` : "", later.length ? `expected ${later.map((i) => `${i.time} ${i.level}`).join(", ")}` : ""].filter(Boolean).join("; ")}`);
    }
    if (!crowding.length) text.push(`LTA gives no crowding figures for ${station.name} ${args.time ? "at that time" : "right now"}.`);
    data.station = { name: station.name, codes: station.codes, crowding };
  } else if (line) {
    const levels = await crowdNow(feeds, trace, line, now);
    const busy = [...levels].filter(([, level]) => level !== LEVELS.l);
    text.push(!levels.size ? "LTA gives no crowding figures for this line right now." : busy.length ? `Crowded now: ${busy.map(([code, level]) => `${stationName(code)} ${level}`).join(", ")}. The other stations are not crowded.` : "No station on this line is crowded now.");
    data.line = { name: LINES[line].name, crowding: Object.fromEntries(levels) };
  }
  const here = lifts.filter((l) => (station ? station.codes.includes(String(l.StationCode)) || bare(String(l.StationName)) === bare(station.name) : line ? lineOf(String(l.StationCode)) === line : true));
  data.lifts = here.map((l) => ({ station: l.StationName, code: l.StationCode, lift: l.LiftDesc }));
  const place = station ? ` at ${station.name}` : line ? " on this line" : "";
  text.push(here.length ? `Lifts under maintenance${place}: ${here.map((l) => `${station ? "" : `${l.StationName} (${l.StationCode}) `}${String(l.LiftDesc).toLowerCase()}`).join("; ")}.` : `No lift under maintenance${place}.`);
  return { text: `${text.join("\n")}\nChecked at ${clock(now)}. Source: LTA DataMall.`, data };
}
