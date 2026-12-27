// Where each bus goes, and its first and last buses. LTA's table has about 27,000 rows in 54 pages, more than one request may
// fetch on the free plan. So the database loads it by itself, a few pages at a time, once a week, and nobody waits for it.
import { askLta, metres, type Stop, ToolError, unreadable } from "./bus";
import { Trace } from "./log";
import type { Row, Statement, Value } from "./store";

const PAGES = 10; // at a time. A request on the free plan may ask others 50 times
const PAGE = 500;
const WEEK = 7 * 24 * 3600_000;
const HOUR = 3600_000;
const SGT = 8 * HOUR;
const NEARBY = 250; // metres someone would walk to another stop for a direct bus

// lines.stops is a list of visits: [stop, kilometres, first and last bus on weekdays, on Saturdays, on Sundays]
export const LINE_TABLES = `
  CREATE TABLE IF NOT EXISTS line_pages (page INTEGER PRIMARY KEY, body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS lines (service TEXT NOT NULL, direction INTEGER NOT NULL, about TEXT NOT NULL, stops TEXT NOT NULL, PRIMARY KEY (service, direction)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS stop_lines (stop TEXT PRIMARY KEY, calls TEXT NOT NULL) WITHOUT ROWID;`;

type Visit = [stop: string, km: number, wdFirst: string, wdLast: string, satFirst: string, satLast: string, sunFirst: string, sunLast: string];
type Call = [service: string, direction: number, index: number];
interface About {
  operator?: string;
  category?: string;
  loop?: string;
  every?: string[]; // minutes: morning peak, day, evening peak, night
}
interface Line {
  service: string;
  direction: number;
  about: About;
  stops: Visit[];
}
interface Job {
  page: number;
  problem?: string;
}

export const LINE_TOOL = {
  name: "bus_info",
  title: "Bus routes, first and last buses",
  description:
    "Where Singapore buses go and when they run, from LTA's timetable. Give service for its route, how often it comes, and its first and " +
    "last bus. Add stop_code for the first and last bus at that stop. Give only stop_code for every bus there and whether its last one has " +
    "gone. Give from_stop and to_stop for direct buses between two places: stops a short walk away count too. Use it for 'last bus home', " +
    "'which bus goes to' and 'does this bus stop at'. For when the next bus comes, use next_bus. For a way with changes, use compute_routes.",
  inputSchema: {
    type: "object",
    properties: {
      service: { type: "string", pattern: "^[0-9A-Za-z]{1,5}$", description: "Bus number, e.g. 36" },
      stop_code: { type: "string", pattern: "^[0-9]{5}$", description: "The 5-digit number of a stop. find_bus_stops gives it" },
      from_stop: { type: "string", pattern: "^[0-9]{5}$", description: "With to_stop: where they get on" },
      to_stop: { type: "string", pattern: "^[0-9]{5}$", description: "With from_stop: where they get off" },
      list_stops: { type: "boolean", description: "With service: also list every stop. Long, so only when needed" },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
};

const DAYS = ["weekdays", "Saturdays", "Sundays"];
/** A bus after midnight belongs to the night before, so times before 4 count as 24, 25... */
const EARLY = 4 * 60;
function minute(time: string | undefined): number | null {
  if (!/^\d{4}$/.test(time ?? "")) return null; // LTA writes "-" where no bus runs
  const at = Number(time!.slice(0, 2)) * 60 + Number(time!.slice(2));
  return at < EARLY ? at + 1440 : at;
}
const shown = (at: number) => `${String(Math.floor(at / 60) % 24).padStart(2, "0")}:${String(at % 60).padStart(2, "0")}`;
/** The day the buses are running, which lasts until 4 in the morning, and how far into it we are. */
export function busDay(now: number) {
  const here = new Date(now + SGT);
  const at = here.getUTCHours() * 60 + here.getUTCMinutes();
  const night = at < EARLY;
  const weekday = new Date(now + SGT - (night ? 24 * HOUR : 0)).getUTCDay();
  return { type: weekday === 0 ? 2 : weekday === 6 ? 1 : 0, at: night ? at + 1440 : at };
}
const span = (visit: Visit, type: number) => ({ first: minute(visit[2 + type * 2] as string), last: minute(visit[3 + type * 2] as string) });
const spanText = ({ first, last }: { first: number | null; last: number | null }) => (first === null || last === null ? "none" : `${shown(first)} to ${shown(last)}`);
function today(visit: Visit, now: number) {
  const { type, at } = busDay(now);
  const { first, last } = span(visit, type);
  if (first === null || last === null) return { runs: false, text: `not on ${DAYS[type]}` };
  const hours = `first ${shown(first)}, last ${shown(last)}`;
  // A few services start late in the evening and LTA's last bus is before the first. Then nothing can be said about "gone".
  if (last < first) return { runs: true, first: shown(first), last: shown(last), text: hours };
  const state = at < first ? "not started yet" : at > last ? "the last one has gone" : last - at <= 60 ? `the last one is due in ${last - at} min` : null;
  return { runs: at <= last, first: shown(first), last: shown(last), text: state ? `${hours}: ${state}` : hours };
}

/** "today", or what that means at one in the morning. */
function tonight(now: number, start = false): string {
  const { type, at } = busDay(now);
  const word = at < 1440 ? "today" : `tonight, still on ${["weekday", "Saturday", "Sunday"][type]} times`;
  return start ? word[0].toUpperCase() + word.slice(1) : word;
}

export class Lines {
  constructor(
    private rows: (...statement: Statement) => Row[],
    private atOnce: <T>(work: () => T) => T,
    private key: () => string | undefined,
  ) {}

  // ---- loading

  private job(): (Job & { at: number }) | null {
    const [found] = this.rows("SELECT value, at FROM meta WHERE key = 'lines_job'");
    return found ? { ...(JSON.parse(String(found.value)) as Job), at: Number(found.at) } : null;
  }
  private plan(job: Job, at: number) {
    this.rows("INSERT OR REPLACE INTO meta VALUES ('lines_job', ?, ?)", JSON.stringify(job), at);
  }
  /** When there is something to load next. */
  due(now = Date.now()): number {
    const job = this.job();
    if (job) return job.at;
    this.plan({ page: 0 }, now + 3000);
    return now + 3000;
  }
  /** Load the next few pages, if it is time. */
  async work(now = Date.now()): Promise<void> {
    const job = this.job();
    if (!job || job.at > now) return;
    const trace = new Trace(null);
    const ask = async (path: string) => {
      const text = await askLta({ LTA_ACCOUNT_KEY: this.key(), TRACE: trace }, path);
      let count: unknown;
      try {
        count = JSON.parse(text).value.length;
      } catch {}
      if (typeof count !== "number") throw unreadable();
      return { text, count };
    };
    try {
      let more = true;
      for (let i = 0; more && i < PAGES; i += 5) {
        const got = await Promise.all([0, 1, 2, 3, 4].map((n) => ask(`/BusRoutes?$skip=${(job.page + i + n) * PAGE}`)));
        this.atOnce(() => got.forEach((page, n) => this.rows("INSERT OR REPLACE INTO line_pages VALUES (?, ?)", job.page + i + n, page.text)));
        more = got[4].count === PAGE;
      }
      if (more) return this.plan({ page: job.page + PAGES }, Date.now() + 1500);
      const services: any[] = [];
      for (let page = 0; page < 6; page++) {
        const { text, count } = await ask(`/BusServices?$skip=${page * PAGE}`);
        services.push(...JSON.parse(text).value);
        if (count < PAGE) break;
      }
      this.build(services);
      this.plan({ page: 0 }, Date.now() + WEEK);
    } catch (e) {
      // The old table still answers. Start over later, since the pages may have shifted by then.
      this.rows("DELETE FROM line_pages");
      this.plan({ page: 0, problem: e instanceof ToolError ? e.message : "The bus routes could not be read." }, Date.now() + (this.ready ? HOUR : HOUR / 6));
    }
  }
  private build(services: any[]) {
    const lines = new Map<string, { service: string; direction: number; visits: [number, Visit][] }>();
    for (const { body } of this.rows("SELECT body FROM line_pages ORDER BY page")) {
      for (const r of JSON.parse(String(body)).value) {
        const name = `${r.ServiceNo}/${r.Direction}`;
        if (!lines.has(name)) lines.set(name, { service: String(r.ServiceNo), direction: Number(r.Direction), visits: [] });
        lines.get(name)!.visits.push([
          Number(r.StopSequence),
          [String(r.BusStopCode), Number(r.Distance) || 0, r.WD_FirstBus, r.WD_LastBus, r.SAT_FirstBus, r.SAT_LastBus, r.SUN_FirstBus, r.SUN_LastBus],
        ]);
      }
    }
    const [{ n }] = this.rows("SELECT count(*) AS n FROM lines");
    if (!lines.size || lines.size < Number(n) / 2) throw new ToolError("LTA's list of bus routes came back far too short.");
    const about = new Map<string, About>();
    for (const s of services) {
      about.set(`${s.ServiceNo}/${s.Direction}`, {
        operator: s.Operator, category: String(s.Category ?? "").toLowerCase(), loop: s.LoopDesc || undefined,
        every: [s.AM_Peak_Freq, s.AM_Offpeak_Freq, s.PM_Peak_Freq, s.PM_Offpeak_Freq],
      });
    }
    const calls = new Map<string, Call[]>();
    this.atOnce(() => {
      this.rows("DELETE FROM lines");
      this.rows("DELETE FROM stop_lines");
      for (const [name, line] of lines) {
        const visits = line.visits.sort((a, b) => a[0] - b[0]).map(([, visit]) => visit);
        visits.forEach(([stop], index) => {
          if (!calls.has(stop)) calls.set(stop, []);
          calls.get(stop)!.push([line.service, line.direction, index]);
        });
        this.rows("INSERT INTO lines VALUES (?, ?, ?, ?)", line.service, line.direction, JSON.stringify(about.get(name) ?? {}), JSON.stringify(visits));
      }
      for (const [stop, list] of calls) this.rows("INSERT INTO stop_lines VALUES (?, ?)", stop, JSON.stringify(list));
      this.rows("DELETE FROM line_pages");
      this.rows("INSERT OR REPLACE INTO meta VALUES ('lines', '', ?)", Date.now());
    });
  }

  // ---- looking things up

  get ready(): boolean {
    return this.rows("SELECT 1 FROM meta WHERE key = 'lines'").length > 0;
  }
  private lines(service: string): Line[] {
    return this.rows("SELECT * FROM lines WHERE service = ? COLLATE NOCASE ORDER BY direction", service).map(read);
  }
  callsAt(stop: string): Call[] {
    const [found] = this.rows("SELECT calls FROM stop_lines WHERE stop = ?", stop);
    return found ? JSON.parse(String(found.calls)) : [];
  }
  private names(codes: string[]): Map<string, Stop> {
    const found = this.rows("SELECT code, name, road, lat, lng FROM stops WHERE code IN (SELECT value FROM json_each(?))", JSON.stringify(codes));
    return new Map(found.map((s) => [String(s.code), s as unknown as Stop]));
  }
  /** Stops within a short walk, the nearest first. */
  near(lat: number, lng: number, within: number): (Stop & { metres: number })[] {
    const d = within / 110_000;
    return (this.rows("SELECT code, name, road, lat, lng FROM stops WHERE lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?", lat - d, lat + d, lng - d, lng + d) as unknown as Stop[])
      .map((s) => ({ ...s, metres: metres(lat, lng, s.lat, s.lng) }))
      .filter((s) => s.metres <= within)
      .sort((a, b) => a.metres - b.metres);
  }

  info(args: any, now = Date.now()): { text: string; data: Record<string, unknown> } {
    const code = (name: string) => {
      if (args[name] === undefined || args[name] === null) return undefined;
      const text = String(args[name]).trim();
      if (!/^\d{5}$/.test(text)) throw new ToolError(`${name} must be the 5-digit number of a bus stop.`);
      return text;
    };
    const service = args.service === undefined || args.service === null ? undefined : String(args.service).trim().toUpperCase();
    if (service !== undefined && !/^[0-9A-Z]{1,5}$/.test(service)) throw new ToolError("service must be a bus number, such as 36 or 14E.");
    const [stop, from, to] = [code("stop_code"), code("from_stop"), code("to_stop")];
    if (!!from !== !!to) throw new ToolError("Give both from_stop and to_stop.");
    if (!service && !stop && !from) throw new ToolError("Give a service, a stop_code, or both from_stop and to_stop.");
    if (!this.ready) {
      const problem = this.job()?.problem;
      throw new ToolError(problem ? `The bus routes are not loaded yet. ${problem} It tries again every 10 minutes.` : "The bus routes are still being loaded for the first time. Try again in a minute. next_bus and find_bus_stops work already.");
    }
    const answer = from ? this.direct(from, to!, service, now) : service ? this.service(service, stop, args.list_stops === true, now) : this.at(stop!, now);
    answer.text += "\nTimes are LTA's timetable. On public holidays buses mostly keep to Sunday times. Source: LTA DataMall.";
    return answer;
  }

  private service(service: string, stop: string | undefined, all: boolean, now: number) {
    const lines = this.lines(service);
    if (!lines.length) throw new ToolError(`LTA has no bus ${service}.`);
    const names = this.names(lines.flatMap((l) => (all ? l.stops.map((v) => v[0]) : [l.stops[0][0], l.stops.at(-1)![0], ...(stop ? [stop] : [])])));
    const name = (c: string) => names.get(c)?.name ?? `stop ${c}`;
    const parts: string[] = [];
    const data: any[] = [];
    for (const line of lines) {
      const visits = stop ? line.stops.map((v, i) => ({ v, i })).filter(({ v }) => v[0] === stop) : [{ v: line.stops[0], i: 0 }];
      if (!visits.length) continue;
      const [start, end] = [line.stops[0], line.stops.at(-1)!];
      const way = line.about.loop ? `${name(start[0])}, round by ${line.about.loop} and back` : `${name(start[0])} to ${name(end[0])}`;
      const every = line.about.every ?? [];
      const often = every.some((e) => /\d/.test(e ?? ""))
        ? `Every ${["6:30-8:30", "8:31-16:59", "17:00-19:00", "after 19:00"].map((t, i) => (/\d/.test(every[i] ?? "") ? `${minutesText(every[i])} min (${t})` : null)).filter(Boolean).join(", ")}.`
        : "";
      const at = visits.map(({ v, i }) => ({ stop: v[0], number: i + 1, weekdays: span(v, 0), saturdays: span(v, 1), sundays: span(v, 2), now: today(v, now), last: i === line.stops.length - 1 && i > 0 }));
      parts.push(
        [
          `Bus ${line.service}, ${way}: ${line.stops.length} stops, ${end[1]} km. ${often}`.trim(),
          ...at.map((a) =>
            a.last
              ? `At ${name(a.stop)} (${a.stop}), its last stop: this way it only drops people off there.`
              : `First to last bus at ${name(a.stop)} (${a.stop})${visits.length > 1 ? `, stop ${a.number} on the way` : ""}: weekdays ${spanText(a.weekdays)}, Saturdays ${spanText(a.saturdays)}, Sundays ${spanText(a.sundays)}. ${tonight(now, true)}: ${a.now.text}.`,
          ),
          ...(all ? line.stops.map((v, i) => `${i + 1}. ${v[0]} ${name(v[0])}`) : []),
        ].join("\n"),
      );
      const text = (s: { first: number | null; last: number | null }) => (s.first === null || s.last === null ? null : [shown(s.first), shown(s.last)]);
      data.push({
        direction: line.direction, from: name(start[0]), to: name(end[0]), loop: line.about.loop, stops: line.stops.length, km: end[1], operator: line.about.operator, category: line.about.category, every: line.about.every,
        at: at.map((a) => ({ stop_code: a.stop, weekdays: text(a.weekdays), saturdays: text(a.saturdays), sundays: text(a.sundays), today: a.now })),
        ...(all ? { stop_list: line.stops.map((v) => ({ code: v[0], name: name(v[0]) })) } : {}),
      });
    }
    if (!parts.length) return { text: `Bus ${service} does not stop at ${name(stop!)} (${stop}).`, data: { service, stop_code: stop, directions: [] } };
    return { text: parts.join("\n\n"), data: { service, directions: data } };
  }

  private at(stop: string, now: number) {
    const calls = this.callsAt(stop);
    const here = this.names([stop]).get(stop);
    if (!calls.length) throw new ToolError(here ? `No bus in LTA's timetable stops at ${here.name} (${stop}).` : `LTA has no stop numbered ${stop}, so check the number.`);
    const lines = this.some(calls);
    const ends = this.names([...lines.values()].map((l) => l.stops.at(-1)![0]));
    const services = calls
      .map(([service, direction, index]) => {
        const line = lines.get(`${service}/${direction}`)!;
        const end = line.stops.at(-1)![0];
        const terminus = index === line.stops.length - 1 && index > 0;
        return { service, towards: line.about.loop && index < line.stops.length / 2 ? line.about.loop : (ends.get(end)?.name ?? `stop ${end}`), terminus, today: today(line.stops[index], now) };
      })
      .filter((s) => !s.terminus)
      .sort((a, b) => parseInt(a.service) - parseInt(b.service) || (a.service < b.service ? -1 : 1));
    return {
      text: [`Buses at ${here?.name ?? "stop"} (${stop}${here ? `, ${here.road}` : ""}) ${tonight(now)}:`, ...services.map((s) => `${s.service} towards ${s.towards}: ${s.today.text}`)].join("\n"),
      data: { stop_code: stop, name: here?.name, services: services.map(({ terminus: _, ...s }) => s) } as Record<string, unknown>,
    };
  }

  private some(calls: Call[]): Map<string, Line> {
    const wanted = JSON.stringify([...new Set(calls.map(([service]) => service))]);
    return new Map(this.rows("SELECT * FROM lines WHERE service IN (SELECT value FROM json_each(?))", wanted).map(read).map((l) => [`${l.service}/${l.direction}`, l]));
  }

  private direct(from: string, to: string, only: string | undefined, now: number) {
    const known = this.names([from, to]);
    const around = (code: string) => {
      const stop = known.get(code);
      if (!stop) throw new ToolError(`LTA has no stop numbered ${code}, so check the number.`);
      return this.near(stop.lat, stop.lng, NEARBY);
    };
    const [starts, ends] = [around(from), around(to)];
    if (from === to) throw new ToolError("from_stop and to_stop are the same.");
    // For each service and direction, the pair of stops with the least walking, then the shortest ride.
    const best = new Map<string, { call: Call; on: (typeof starts)[0]; off: (typeof ends)[0]; index: number; cost: number }>();
    const goals = ends.flatMap((off) => this.callsAt(off.code).map((call) => ({ off, call })));
    for (const on of starts) {
      for (const call of this.callsAt(on.code)) {
        if (only && call[0].toUpperCase() !== only) continue;
        for (const goal of goals) {
          if (goal.call[0] !== call[0] || goal.call[1] !== call[1] || goal.call[2] <= call[2]) continue;
          const cost = on.metres + goal.off.metres + (goal.call[2] - call[2]) * 40;
          const name = `${call[0]}/${call[1]}`;
          if (cost < (best.get(name)?.cost ?? Infinity)) best.set(name, { call, on, off: goal.off, index: goal.call[2], cost });
        }
      }
    }
    const lines = this.some([...best.values()].map((b) => b.call));
    const buses = [...best.values()]
      .map((b) => {
        const line = lines.get(`${b.call[0]}/${b.call[1]}`)!;
        const [start, end] = [line.stops[b.call[2]], line.stops[b.index]];
        return {
          service: b.call[0], board: { code: b.on.code, name: b.on.name, metres_away: b.on.metres }, get_off: { code: b.off.code, name: b.off.name, metres_away: b.off.metres },
          stops: b.index - b.call[2], km: Math.round((end[1] - start[1]) * 10) / 10, today: today(start, now), cost: b.cost,
        };
      })
      .sort((a, b) => Number(b.today.runs) - Number(a.today.runs) || a.cost - b.cost)
      .slice(0, 10);
    const place = (code: string) => `${known.get(code)!.name} (${code})`;
    const data = { from_stop: from, to_stop: to, buses: buses.map(({ cost: _, ...b }) => b) } as Record<string, unknown>;
    if (!buses.length) return { text: `No direct ${only ? `bus ${only}` : "bus"} from near ${place(from)} to near ${place(to)}. compute_routes finds ways with changes.`, data };
    const away = (s: { code: string; name: string; metres_away: number }) => `${s.name} (${s.code}${s.metres_away ? `, ${s.metres_away} m away` : ""})`;
    return {
      text: [
        `Direct buses from ${place(from)} to ${place(to)}, with stops up to ${NEARBY} m away:`,
        ...buses.map((b) => `${b.service}: board at ${away(b.board)}, get off at ${away(b.get_off)}, ${b.stops} ${b.stops === 1 ? "stop" : "stops"}, ${b.km} km. ${tonight(now, true)}: ${b.today.text}`),
      ].join("\n"),
      data,
    };
  }
}

const read = (row: Row): Line => ({ service: String(row.service), direction: Number(row.direction), about: JSON.parse(String(row.about)), stops: JSON.parse(String(row.stops)) });
/** LTA writes "09-13" or "08". */
const minutesText = (every: Value | string) => String(every).split("-").map((n) => String(Number(n))).filter((n, i, all) => n !== all[i - 1]).join("-");
