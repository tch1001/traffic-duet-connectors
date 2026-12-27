// What LTA adds to a way that Google found: the stop's number, live buses for the first ride, and train disruptions.
import { advise } from "./advice";
import { busArrivals, type Lta, ToolError } from "./bus";
import type { Feeds } from "./feeds";
import type { Lines } from "./lines";
import { alertsFor } from "./trains";

export interface Ask {
  /** Every bus ride on the ways found. walk: minutes to the stop, for a first ride that starts soon. */
  buses: { service: string; name: string; lat: number; lng: number; walk?: number }[];
  lines: string[]; // trains, by Google's names. Empty when the trip is not about now
}
export interface Extra {
  stop_code?: string;
  sure?: boolean;
  live?: string;
}
export interface Extras {
  buses: Extra[];
  alerts: string[];
  problems: string[];
}

const words = (name: string) => name.toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

/** LTA's number for a stop that Google gives by name and position. */
function match(lines: Lines, bus: Ask["buses"][0]): { code: string; sure: boolean } | null {
  const near = lines.near(bus.lat, bus.lng, 400); // Google can be more than 100 m off
  const known = lines.ready;
  const calls = near.filter((s) => !known || lines.callsAt(s.code).some(([service]) => service.toUpperCase() === bus.service.toUpperCase()));
  if (!calls.length) return null;
  const named = calls.find((s) => words(s.name) === words(bus.name));
  const best = named ?? calls[0];
  if (!named && best.metres > 120) return null;
  // The stop across the road is often on the same service, so without the same name it has to be clearly the nearest.
  return { code: best.code, sure: known && (!!named || (best.metres <= 30 && (calls[1]?.metres ?? 999) - best.metres > 25)) };
}

export async function tripExtras(ask: Ask, lines: Lines, feeds: Feeds, lta: Lta): Promise<Extras> {
  const problems: string[] = [];
  const asked = new Map<string, ReturnType<typeof busArrivals>>();
  const buses = ask.buses.map(async (bus): Promise<Extra> => {
    const found = match(lines, bus);
    if (!found) return {};
    const extra: Extra = { stop_code: found.code, sure: found.sure };
    if (bus.walk === undefined) return extra;
    if (!asked.has(found.code)) {
      if (asked.size >= 3) return extra;
      asked.set(found.code, busArrivals(lta, found.code));
    }
    try {
      const service = (await asked.get(found.code)!).find((s) => s.service.toUpperCase() === bus.service.toUpperCase());
      const arrivals = service?.arrivals ?? [];
      extra.live = arrivals.length
        ? `Live from LTA: ${arrivals.map((a) => `${a.minutes === 0 ? "now" : `in ${a.minutes} min`}${a.live ? "" : " (timetable only)"}`).join(", ")}. ${advise(bus.service, arrivals, Math.ceil(bus.walk)).summary}`
        : `LTA lists no ${bus.service} coming to this stop now, so it may not be running.`;
    } catch (e) {
      if (!(e instanceof ToolError)) throw e;
      problems.push("Live bus times could not be fetched just now.");
    }
    return extra;
  });
  const alerts = alertsFor(feeds, lta.TRACE, ask.lines).catch((e) => {
    if (!(e instanceof ToolError)) throw e;
    problems.push("LTA's train alerts could not be checked just now.");
    return [];
  });
  return { buses: await Promise.all(buses), alerts: await alerts, problems: [...new Set(problems)] };
}
