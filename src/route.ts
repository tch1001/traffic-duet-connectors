// The way from one place to another, step by step, from Google's Routes API. Google's own Maps tools for AI only give the
// distance and the time, so this one stands in for their compute_routes, and takes what theirs takes.
import { ToolError } from "./bus";
import type { Trace } from "./log";
import { SPENT, type Tool } from "./maps";
import type { Ask, Extra, Extras } from "./trip";

const ROUTES = "https://routes.googleapis.com/directions/v2:computeRoutes";
const STEP = "routes.legs.steps.";
const WANTED = [
  "geocodingResults", "routes.legs.startLocation", "routes.legs.endLocation", "routes.duration", "routes.distanceMeters", "routes.warnings",
  `${STEP}travelMode`, `${STEP}distanceMeters`, `${STEP}staticDuration`, `${STEP}navigationInstruction.instructions`,
  `${STEP}transitDetails.stopDetails`, `${STEP}transitDetails.localizedValues`, `${STEP}transitDetails.headsign`, `${STEP}transitDetails.stopCount`,
  `${STEP}transitDetails.transitLine.name`, `${STEP}transitDetails.transitLine.nameShort`, `${STEP}transitDetails.transitLine.vehicle`,
].join(",");
const DAY = 24 * 3600_000;
const MOST_STEPS = 60;
const MODES = { TRANSIT: "public transport", WALK: "walking", DRIVE: "car", BICYCLE: "bicycle", TWO_WHEELER: "motorcycle" } as const;
type Mode = keyof typeof MODES;
const LINK_MODES: Record<Mode, string> = { TRANSIT: "transit", WALK: "walking", DRIVE: "driving", BICYCLE: "bicycling", TWO_WHEELER: "two-wheeler" };

const PLACE = {
  type: "object",
  description: "Give one of these",
  properties: {
    address: { type: "string", maxLength: 300, description: "A name or address, as the user said it, with the town if they gave one, e.g. Bayfront MRT Station" },
    latLng: { type: "object", properties: { latitude: { type: "number" }, longitude: { type: "number" } }, required: ["latitude", "longitude"] },
    myLocation: { type: "boolean", description: "true: where they are now, if they share their location with the Telegram bot" },
    placeId: { type: "string", maxLength: 300 },
  },
};
export const ROUTE_TOOL = {
  name: "compute_routes",
  title: "Directions, step by step",
  description:
    "How to get from one place to another, with every step, from Google Maps. Use it for 'how do I get to', 'what's the way to' and 'how " +
    "long does it take'. By public transport it gives each walk, train and bus: the line, its direction, where to board and get off, the " +
    "times and the number of stops. For a trip that starts now it adds live bus times at the first stop, and warns of train disruptions. On foot or by car it gives the turns. It also gives the total time and distance and a Google Maps link. " +
    "Tell the user the steps, not just the total, and only what is in the answer. If a place is unclear or missing, ask them. For a time " +
    "such as 'tomorrow at 9', set departureTime, or arrivalTime if they have to be there by then. Named places work directly, so there " +
    "is no need to search for them first.",
  inputSchema: {
    type: "object",
    properties: {
      origin: PLACE,
      destination: PLACE,
      travelMode: { type: "string", enum: Object.keys(MODES), description: "TRANSIT is public transport. Use it unless the user wants another way" },
      departureTime: { type: "string", description: "When they leave, e.g. 2026-12-29T09:00:00+08:00. Without it: now" },
      arrivalTime: { type: "string", description: "When they must be there. Instead of departureTime" },
      intermediateWaypoints: { type: "array", maxItems: 10, items: PLACE, description: "Stops on the way, in order. Not for TRANSIT" },
      transitPreference: { type: "string", enum: ["FEWER_TRANSFERS", "LESS_WALKING"], description: "For TRANSIT, when the user asks for it" },
      transitModes: { type: "array", items: { type: "string", enum: ["BUS", "TRAIN"] }, description: "For TRANSIT, when the user wants only buses or only trains" },
      computeAlternativeRoutes: { type: "boolean", description: "Up to 3 other ways. Only when the user asks for options" },
      routingPreference: {
        type: "string", enum: ["ROUTING_PREFERENCE_TRAFFIC_UNAWARE", "ROUTING_PREFERENCE_TRAFFIC_AWARE_OPTIMAL"],
        description: "The second counts live traffic, for DRIVE and TWO_WHEELER. Only when the user asks about traffic",
      },
      retrievalToken: { type: "boolean", description: "For DRIVE, when search_along_route is needed next: also gives the retrievalToken it asks for" },
    },
    required: ["origin", "destination", "travelMode"],
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
} satisfies Tool;

interface Place {
  name: string;
  shown?: string; // to people, where the name is only a position
  id?: string;
  sent: object;
}
export interface Step {
  mode: string;
  minutes: number;
  metres: number;
  instructions?: string[];
  line?: string;
  towards?: string;
  service?: string; // the bus number
  short?: string;
  board?: { name: string; time?: string; latitude?: number; longitude?: number };
  get_off?: { name: string; time?: string };
  stops?: number;
  stop_code?: string; // LTA's, for a bus
  stop_code_sure?: boolean;
  live?: string;
}

/** Google's tools take both spellings: travelMode and travel_mode. */
const pick = (from: any, name: string) => from?.[name] ?? from?.[name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)];

function place(given: any, what: string): Place {
  if (typeof given === "string") given = { address: given };
  const address = given?.address;
  if (typeof address === "string" && address.trim()) return { name: address.trim().slice(0, 300), sent: { address: address.trim().slice(0, 300) } };
  const id = pick(given, "placeId");
  if (typeof id === "string" && id.trim()) return { name: `the chosen ${what}`, id: id.trim(), sent: { placeId: id.trim() } };
  const at = pick(given, "latLng");
  if (Math.abs(at?.latitude) <= 90 && Math.abs(at?.longitude) <= 180) {
    const latLng = { latitude: Number(at.latitude), longitude: Number(at.longitude) };
    return { name: `${latLng.latitude},${latLng.longitude}`, ...(given.mine ? { shown: "your location" } : {}), sent: { location: { latLng } } };
  }
  throw new ToolError(`Give the ${what} as an address, a latLng or a placeId.`);
}
function moment(args: any, name: string): number | undefined {
  const given = pick(args, name);
  if (given === undefined || given === null || given === "") return undefined;
  const text = String(given).trim();
  // Without an offset it is Singapore time.
  const at = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(text) ? Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(text) ? text : `${text.replace(" ", "T")}+08:00`) : NaN;
  if (Number.isNaN(at)) throw new ToolError(`${name} must be a date and time, such as 2026-12-29T09:00:00+08:00.`);
  return at;
}

const seconds = (text: unknown) => Number.parseInt(String(text ?? "0"), 10) || 0; // Google writes "78s"
const minutes = (s: number) => Math.max(1, Math.round(s / 60));
const long = (m: number) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`);
const far = (metres: number) => (metres < 1000 ? `${Math.round(metres)} m` : `${(metres / 1000).toFixed(1)} km`);

function clock(zone: string) {
  const make = (timeZone: string) => new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  let format: Intl.DateTimeFormat;
  try {
    format = make(zone);
  } catch {
    format = make((zone = "Asia/Singapore"));
  }
  const parts = (at: number) => Object.fromEntries(format.formatToParts(at).map((p) => [p.type, p.value]));
  return {
    zone: zone === "Asia/Singapore" ? "Singapore time" : `${zone} time`,
    time: (at: number) => ((p) => `${p.hour}:${p.minute}`)(parts(at)),
    day: (at: number) => ((p) => `${p.weekday} ${p.day} ${p.month}`)(parts(at)),
  };
}
type Clock = ReturnType<typeof clock>;

const VEHICLES: Record<string, string> = {
  BUS: "Bus", INTERCITY_BUS: "Bus", TROLLEYBUS: "Bus", SHARE_TAXI: "Shared taxi", FERRY: "Ferry", CABLE_CAR: "Cable car", GONDOLA_LIFT: "Cable car",
  FUNICULAR: "Funicular", TRAM: "Tram", MONORAIL: "Monorail", SUBWAY: "Train", METRO_RAIL: "Train", RAIL: "Train", HEAVY_RAIL: "Train",
  COMMUTER_TRAIN: "Train", HIGH_SPEED_TRAIN: "Train", LONG_DISTANCE_TRAIN: "Train", LIGHT_RAIL: "Train",
};
function ride(step: any, now: Clock): Step {
  const { stopDetails: at = {}, transitLine: line = {}, headsign, stopCount } = step.transitDetails;
  const stop = (which: any, time: string) => {
    const where = which?.location?.latLng;
    return { name: which?.name ?? "a stop Google does not name", time: Date.parse(time) ? now.time(Date.parse(time)) : undefined, latitude: where?.latitude, longitude: where?.longitude };
  };
  const [name, short] = [line.name, line.nameShort];
  return {
    mode: VEHICLES[line.vehicle?.type] ?? line.vehicle?.name?.text ?? "Public transport",
    minutes: minutes(seconds(step.staticDuration)), metres: step.distanceMeters ?? 0,
    ...(VEHICLES[line.vehicle?.type] === "Bus" ? { service: short ?? name } : {}), short,
    line: VEHICLES[line.vehicle?.type] !== "Bus" && name && short && name !== short ? `${name} (${short})` : (short ?? name), towards: headsign,
    board: stop(at.departureStop, at.departureTime), get_off: stop(at.arrivalStop, at.arrivalTime), stops: stopCount,
  };
}
const NAMES: Record<string, string> = { WALK: "Walk", DRIVE: "Drive", BICYCLE: "Cycle", TWO_WHEELER: "Ride" };

/** One route as Google sent it, as steps. Between rides, all the walking is one step. */
function steps(route: any, mode: Mode, now: Clock): Step[] {
  const all: Step[] = [];
  let walked: { s: number; step: Step } | null = null;
  for (const step of (route.legs ?? []).flatMap((leg: any) => leg.steps ?? [])) {
    if (step.transitDetails) {
      walked = null;
      all.push(ride(step, now));
      continue;
    }
    const said = String(step.navigationInstruction?.instructions ?? "").split("\n").filter(Boolean).join(", ");
    const s = seconds(step.staticDuration);
    if (mode === "TRANSIT" && walked) {
      walked.s += s;
      walked.step.minutes = minutes(walked.s);
      walked.step.metres += step.distanceMeters ?? 0;
      if (said) walked.step.instructions!.push(said);
      continue;
    }
    const next: Step = { mode: NAMES[step.travelMode] ?? "Go", minutes: minutes(s), metres: step.distanceMeters ?? 0, instructions: said ? [said] : [] };
    if (mode === "TRANSIT") walked = { s, step: next };
    all.push(next);
  }
  return all;
}
function line(step: Step, mode: Mode): string {
  if (step.board) {
    const [on, off] = [step.board, step.get_off!];
    return (
      `${step.mode} ${step.line ?? ""}${step.towards ? ` towards ${step.towards}` : ""}: board at ${on.name}${on.time ? ` at ${on.time}` : ""}, ` +
      `get off at ${off.name}${off.time ? ` at ${off.time}` : ""} (${step.stops ? `${step.stops} ${step.stops === 1 ? "stop" : "stops"}, ` : ""}${long(step.minutes)})`
    ).replace("  ", " ");
  }
  const how = step.instructions!.join("; ");
  if (mode === "TRANSIT") return `${step.mode} ${long(step.minutes)} (${far(step.metres)})${how ? `: ${how}` : ""}`;
  return `${how || step.mode} (${far(step.metres)})`;
}

/** Google's page for the same way. */
function link(mode: Mode, from: Place, to: Place, via: Place[]): string {
  const url = new URL("https://www.google.com/maps/dir/?api=1");
  url.searchParams.set("origin", from.name);
  if (from.id) url.searchParams.set("origin_place_id", from.id);
  url.searchParams.set("destination", to.name);
  if (to.id) url.searchParams.set("destination_place_id", to.id);
  if (via.length) url.searchParams.set("waypoints", via.map((p) => p.name).join("|"));
  if (via.length && via.every((p) => p.id)) url.searchParams.set("waypoint_place_ids", via.map((p) => p.id).join("|"));
  url.searchParams.set("travelmode", LINK_MODES[mode]);
  return url.href;
}

const SOON = 45 * 60_000;
export async function directions(key: string, trace: Trace, args: any, more?: (ask: Ask) => Promise<Extras>) {
  const from = place(args.origin, "origin");
  const to = place(args.destination, "destination");
  const mode = String(pick(args, "travelMode") ?? "TRANSIT").toUpperCase() as Mode;
  if (!Object.hasOwn(MODES, mode)) throw new ToolError(`travelMode must be one of ${Object.keys(MODES).join(", ")}.`);
  const stops = pick(args, "intermediateWaypoints") ?? [];
  if (!Array.isArray(stops) || stops.length > 10) throw new ToolError("intermediateWaypoints must be a list of at most 10 places.");
  if (stops.length && mode === "TRANSIT") throw new ToolError("Public transport can't be asked for with stops on the way. Ask for each part by itself.");
  const via = stops.map((p) => place(p, "stop on the way"));
  const [leave, arrive] = [moment(args, "departureTime"), moment(args, "arrivalTime")];
  if (leave !== undefined && arrive !== undefined) throw new ToolError("Give departureTime or arrivalTime, not both.");
  const wanted = leave ?? arrive;
  if (mode === "TRANSIT" && wanted !== undefined && (wanted < Date.now() - 7 * DAY || wanted > Date.now() + 100 * DAY)) {
    throw new ToolError("Google Maps knows public transport from 7 days ago to 100 days from now. Give a time in between.");
  }
  const traffic = String(pick(args, "routingPreference") ?? "").endsWith("TRAFFIC_AWARE_OPTIMAL") && (mode === "DRIVE" || mode === "TWO_WHEELER");
  const modes = pick(args, "transitModes") ?? [];
  if (!Array.isArray(modes) || modes.some((m) => m !== "BUS" && m !== "TRAIN")) throw new ToolError("transitModes must be a list of BUS or TRAIN.");
  const liking = pick(args, "transitPreference");
  if (liking && liking !== "FEWER_TRANSFERS" && liking !== "LESS_WALKING") throw new ToolError("transitPreference must be FEWER_TRANSFERS or LESS_WALKING.");
  const wishes = {
    ...(modes.length === 1 || (modes.length > 1 && !(modes.includes("BUS") && modes.includes("TRAIN"))) ? { allowedTravelModes: modes[0] === "BUS" ? ["BUS"] : ["RAIL"] } : {}),
    ...(liking ? { routingPreference: liking } : {}),
  };
  const iso = (at: number) => new Date(at).toISOString();
  const body = {
    origin: from.sent, destination: to.sent, travelMode: mode, languageCode: "en", regionCode: "sg", units: "METRIC",
    ...(via.length ? { intermediates: via.map((p) => p.sent) } : {}),
    ...(pick(args, "computeAlternativeRoutes") === true ? { computeAlternativeRoutes: true } : {}),
    ...(mode === "TRANSIT" && Object.keys(wishes).length ? { transitPreferences: wishes } : {}),
    ...(traffic ? { routingPreference: "TRAFFIC_AWARE_OPTIMAL" } : {}),
    // The other ways take no arrival time, and only traffic makes the time matter there.
    ...(leave !== undefined && (mode === "TRANSIT" || (traffic && leave > Date.now())) ? { departureTime: iso(leave) } : {}),
    ...(arrive !== undefined && mode === "TRANSIT" ? { arrivalTime: iso(arrive) } : {}),
  };

  let res: Response;
  let answer: any;
  try {
    res = await trace.fetch("google routes", ROUTES, {
      method: "POST",
      headers: { "X-Goog-Api-Key": key.trim(), "X-Goog-FieldMask": WANTED, "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
    answer = await res.json().catch(() => null);
  } catch {
    throw new ToolError("Google Maps did not answer in time. Try again in a moment.");
  }
  if (!res.ok) {
    const why = String(answer?.error?.message ?? "").replaceAll(key.trim(), "[hidden]");
    trace.note(why);
    if (res.status === 429) throw new ToolError(SPENT);
    if (res.status === 400 && !/key/i.test(why)) throw new ToolError(`Google Maps did not accept this request: ${why.slice(0, 300)}`);
    throw new ToolError(`Google Maps refused the request (${res.status}). The key may be wrong, or not allowed to give directions.`);
  }
  if (!answer) throw new ToolError("Google Maps sent an answer that could not be read.");

  const found = answer.geocodingResults ?? {};
  const unsure: string[] = [];
  const look = (p: Place, result: any) => {
    if (result?.geocoderStatus?.code) throw new ToolError(`Google Maps does not know "${p.name}". Try its full name or address.`);
    p.id ??= result?.placeId;
    if (result?.partialMatch) unsure.push(p.name);
  };
  look(from, found.origin);
  look(to, found.destination);
  for (const result of found.intermediates ?? []) if (via[result.intermediateWaypointRequestIndex ?? 0]) look(via[result.intermediateWaypointRequestIndex ?? 0], result);

  const routes: any[] = (answer.routes ?? []).slice(0, 4);
  if (!routes.length) throw new ToolError(`Google Maps found no way from ${from.shown ?? from.name} to ${to.shown ?? to.name} by ${MODES[mode]}${wanted === undefined ? "" : " at that time"}.`);
  const map = link(mode, from, to, via);
  const ways = routes.map((route) => {
    const rides = (route.legs ?? []).flatMap((leg: any) => leg.steps ?? []).filter((s: any) => s.transitDetails);
    const now = clock(rides[0]?.transitDetails.localizedValues?.departureTime?.timeZone ?? "Asia/Singapore");
    const total = seconds(route.duration);
    // By public transport the times follow from the last ride and the walk after it.
    let end = arrive ?? (leave ?? Date.now()) + total * 1000;
    if (rides.length) {
      const all = route.legs.flatMap((leg: any) => leg.steps ?? []);
      const after = all.slice(all.lastIndexOf(rides.at(-1)) + 1).reduce((sum: number, s: any) => sum + seconds(s.staticDuration), 0);
      end = (Date.parse(rides.at(-1).transitDetails.stopDetails?.arrivalTime) || end - after * 1000) + after * 1000;
    }
    const begin = end - total * 1000;
    const all = steps(route, mode, now);
    // Inside stations Google can count next to no time for a few hundred metres.
    const missing = !rides.length ? 0 : route.legs.flatMap((leg: any) => leg.steps ?? []).reduce((sum: number, s: any) => {
      const [took, metres] = [seconds(s.staticDuration), s.distanceMeters ?? 0];
      return s.travelMode === "WALK" && took < metres / 2.5 ? sum + metres / 1.3 - took : sum;
    }, 0);
    return { route, now, total, begin, end, missing, all };
  });

  // What LTA knows about the rides. It only adds, so without it the way still stands.
  const rides = ways.flatMap((way) =>
    way.all.flatMap((step, i) => {
      if (!step.board) return [];
      const first = !way.all.slice(0, i).some((s) => s.board);
      const soon = first && way.begin < Date.now() + SOON && way.end > Date.now();
      return [{ step, walk: soon ? way.all.slice(0, i).reduce((sum, s) => sum + s.minutes, 0) : undefined }];
    }),
  );
  const buses = rides.filter(({ step }) => step.mode === "Bus" && step.service && step.board!.latitude !== undefined);
  const about = ways.some((way) => way.begin < Date.now() + 3 * 3600_000 && way.end > Date.now());
  const trains = about ? rides.filter(({ step }) => step.mode === "Train").map(({ step }) => step.short ?? step.line ?? "") : [];
  let extras: Extras = { buses: [], alerts: [], problems: [] };
  if (more && (buses.length || trains.length)) {
    extras = await more({
      buses: buses.map(({ step, walk }) => ({ service: step.service!, name: step.board!.name, lat: step.board!.latitude!, lng: step.board!.longitude!, walk })),
      lines: [...new Set(trains)],
    });
  }
  buses.forEach(({ step }, i) => {
    const extra: Extra = extras.buses[i] ?? {};
    if (extra.stop_code) Object.assign(step, { stop_code: extra.stop_code, stop_code_sure: extra.sure, live: extra.live });
  });

  const told = ways.map(({ route, now, total, begin, end, missing, all }) => {
    const summary = `${long(minutes(total))}, ${far(route.distanceMeters ?? 0)}. Leave ${now.day(begin)} at ${now.time(begin)}, arrive at ${now.time(end)} (${now.zone})`;
    const lines = all.slice(0, MOST_STEPS).flatMap((step, i) => [
      `${i + 1}. ${line(step, mode)}`,
      ...(step.stop_code ? [`   Stop number ${step.stop_code}${step.stop_code_sure ? "" : ", probably: check the name on the stop"}.${step.live ? ` ${step.live}` : ""}`] : []),
    ]);
    if (all.length > MOST_STEPS) lines.push(`... and ${all.length - MOST_STEPS} more steps, on the map link.`);
    if (missing >= 60) lines.push(`Google counts almost no time for some of the walking here, so allow about ${minutes(missing)} min more.`);
    for (const warning of route.warnings ?? []) lines.push(`Google says: ${warning}`);
    return {
      text: `${summary}\n${lines.join("\n")}`,
      data: { minutes: minutes(total), metres: route.distanceMeters ?? 0, leave: `${now.day(begin)} ${now.time(begin)}`, arrive: `${now.day(end)} ${now.time(end)}`, time_zone: now.zone, ...(missing >= 60 ? { allow_extra_minutes: minutes(missing) } : {}), steps: all.slice(0, MOST_STEPS).map(({ short: _, ...step }) => step) },
    };
  });
  const legs = routes[0].legs ?? [];
  const ends = [legs[0]?.startLocation?.latLng, legs.at(-1)?.endLocation?.latLng]
    .filter((p) => p?.latitude !== undefined && p?.longitude !== undefined)
    .map((p) => ({ latitude: Math.round(p.latitude * 1e5) / 1e5, longitude: Math.round(p.longitude * 1e5) / 1e5 }));
  const text = [
    `${from.shown ?? from.name} to ${to.shown ?? to.name} by ${MODES[mode]}`.replace(/^y/, "Y"),
    ...(extras.alerts.length ? [`TRAIN ALERT on a line used here. ${extras.alerts.join("\n")}\nGoogle may not know about this, so think about another way.`] : []),
    ...told.map((t, i) => (told.length > 1 ? `Way ${i + 1}: ${t.text}` : t.text)),
    ...(unsure.length ? [`Google was not sure which place is meant by ${unsure.map((n) => `"${n}"`).join(" and ")}, so check it on the map.`] : []),
    ...(mode === "TRANSIT" ? [[...extras.problems, `The times in the steps are Google's. For live times of a bus, call next_bus${buses.some(({ step }) => step.stop_code) ? " with its stop number" : "; find_bus_stops has the stop numbers"}.`].join(" ")] : []),
    ...(ends.length === 2 ? [`Positions, for nearby_transport and find_bus_stops: start ${ends[0].latitude}, ${ends[0].longitude}; end ${ends[1].latitude}, ${ends[1].longitude}.`] : []),
    `Map: ${map}\nSource: Google Maps.`,
  ].join("\n\n");
  return { text, data: { from: from.shown ?? from.name, to: to.shown ?? to.name, by: MODES[mode], ...(extras.alerts.length ? { train_alerts: extras.alerts } : {}), ...(ends.length === 2 ? { start: ends[0], end: ends[1] } : {}), routes: told.map((t) => t.data), map, source: "Google Maps" } as Record<string, unknown>, mode };
}
