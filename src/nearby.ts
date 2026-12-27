// What is near a place right now, from LTA: car parks, taxis, taxi stands, bicycle parking, road incidents and floods.
import { metres, ToolError } from "./bus";
import type { Feeds } from "./feeds";
import type { Trace } from "./log";
import { stationPlace } from "./trains";
import { NEAR_ME } from "./whereabouts";

const KINDS = ["car_parks", "taxis", "taxi_stands", "bicycle_parking", "road_incidents", "floods"] as const;
type Kind = (typeof KINDS)[number];
const SHOWN = 8;
const VEHICLES: Record<string, string> = { car: "C", motorcycle: "Y", heavy: "H" };

export const NEARBY_TOOL = {
  name: "nearby_transport",
  title: "Car parks, taxis, bicycles, incidents and floods nearby",
  description:
    "What is near a place in Singapore right now, from LTA: free car park lots, taxis for hire, taxi stands, bicycle parking, road " +
    "incidents and flood alerts. Ask only for the kinds that are needed. Say where with a station, a bus stop number, near_me, or latitude and " +
    "longitude: compute_routes gives the positions of both ends of a way. Road incidents and floods can also be asked for all of " +
    "Singapore, without a place. For bus stops nearby use find_bus_stops.",
  inputSchema: {
    type: "object",
    properties: {
      kinds: { type: "array", minItems: 1, items: { type: "string", enum: [...KINDS] } },
      station: { type: "string", maxLength: 60, description: "A train station's name or code, e.g. Bayfront" },
      stop_code: { type: "string", pattern: "^[0-9]{5}$" },
      near_me: NEAR_ME,
      latitude: { type: "number", minimum: 1.1, maximum: 1.5 },
      longitude: { type: "number", minimum: 103.5, maximum: 104.2 },
      within_metres: { type: "integer", minimum: 100, maximum: 5000, description: "Default 600, and 3000 for road incidents and floods" },
      vehicle: { type: "string", enum: Object.keys(VEHICLES), default: "car", description: "For car_parks" },
    },
    required: ["kinds"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
};

interface Spot {
  lat: number;
  lng: number;
  name: string;
}
const far = (m: number) => (m < 1000 ? `${m} m` : `${(m / 1000).toFixed(1)} km`);
const num = (value: unknown) => (value === undefined || value === null || value === "" ? NaN : Number(value));

export async function nearby(feeds: Feeds, trace: Trace, args: any, stop: (code: string) => { name: string; lat: number; lng: number } | undefined, now = Date.now()) {
  const kinds = [...new Set(Array.isArray(args.kinds) ? args.kinds : [args.kinds])] as Kind[];
  if (!kinds.length || kinds.some((k) => !KINDS.includes(k))) throw new ToolError(`kinds must be a list with some of ${KINDS.join(", ")}.`);
  const vehicle = String(args.vehicle ?? "car");
  if (!VEHICLES[vehicle]) throw new ToolError(`vehicle must be one of ${Object.keys(VEHICLES).join(", ")}.`);
  const within = args.within_metres === undefined || args.within_metres === null ? undefined : Number(args.within_metres);
  if (within !== undefined && !(within >= 100 && within <= 5000)) throw new ToolError("within_metres must be from 100 to 5000.");

  let spot: Spot | undefined;
  if (args.station) spot = stationPlace(String(args.station));
  else if (args.stop_code) {
    const found = stop(String(args.stop_code).trim());
    if (!found) throw new ToolError(`LTA has no stop numbered ${String(args.stop_code).slice(0, 5)}, so check the number.`);
    spot = { ...found, name: `${found.name} (${args.stop_code})` };
  } else if (args.latitude !== undefined || args.longitude !== undefined) {
    const [lat, lng] = [num(args.latitude), num(args.longitude)];
    if (!(lat >= 1.1 && lat <= 1.5 && lng >= 103.5 && lng <= 104.2)) throw new ToolError("latitude and longitude must both be given, and be in Singapore.");
    spot = { lat, lng, name: args.mine ? "your location" : "that position" };
  }
  const anywhere: Kind[] = ["road_incidents", "floods"];
  if (!spot && kinds.some((k) => !anywhere.includes(k))) throw new ToolError("Say where: a station, a stop_code, near_me, or latitude and longitude.");

  const data: Record<string, unknown> = { near: spot };
  /** Rows with their distance, the nearest first, up to how far was asked. */
  const close = <T>(rows: T[], where: (row: T) => [number, number], limit: number) =>
    rows
      .map((row) => ({ row, at: where(row) }))
      .filter(({ at }) => Number.isFinite(at[0]) && Number.isFinite(at[1]))
      .map(({ row, at }) => ({ row, metres: spot ? metres(spot.lat, spot.lng, at[0], at[1]) : 0 }))
      .filter((r) => !spot || r.metres <= limit)
      .sort((a, b) => a.metres - b.metres);
  const position = (row: any): [number, number] => [num(row.Latitude), num(row.Longitude)];
  const near = within ?? 600;
  const wide = within ?? 3000;

  const look: Record<Kind, () => Promise<string>> = {
    async car_parks() {
      const rows = (await feeds.all("CarParkAvailabilityv2", 60, trace)).filter((c) => c.LotType === VEHICLES[vehicle]);
      const found = close(rows, (c) => String(c.Location ?? "").trim().split(/[ ,]+/).map(num) as [number, number], near);
      const parks = found.slice(0, SHOWN).map(({ row, metres }) => ({ name: String(row.Development), lots: Number(row.AvailableLots), metres_away: metres, by: String(row.Agency) }));
      data.car_parks = parks;
      if (!parks.length) return `Car parks: none of those LTA has figures for is within ${far(near)}. Many private ones are not in its list.`;
      return [
        `Car parks within ${far(near)} and their free lots now${vehicle === "car" ? "" : ` for ${vehicle === "heavy" ? "heavy vehicles" : "motorcycles"}`}${found.length > SHOWN ? ` (the nearest ${SHOWN} of ${found.length})` : ""}:`,
        ...parks.map((p) => `- ${p.name}: ${p.lots ? `${p.lots} free` : "none free"}, ${far(p.metres_away)} (${p.by})`),
        "Many private car parks are not in this list, and it has no prices.",
      ].join("\n");
    },
    async taxis() {
      const found = close(await feeds.all("Taxi-Availability", 60, trace, 30), position, near);
      data.taxis = { for_hire: found.length, nearest_metres: found[0]?.metres ?? null };
      return found.length ? `Taxis for hire within ${far(near)}: ${found.length}, the nearest ${far(found[0].metres)} away. Booked and private-hire cars are not counted.` : `Taxis for hire within ${far(near)}: none.`;
    },
    async taxi_stands() {
      const found = close((await feeds.get("/TaxiStands", 86_400, trace)) as any[], position, near).slice(0, SHOWN);
      data.taxi_stands = found.map(({ row, metres }) => ({ name: row.Name, metres_away: metres, kind: row.Type, barrier_free: row.Bfa === "Yes" }));
      if (!found.length) return `Taxi stands within ${far(near)}: none in LTA's list.`;
      return [`Taxi stands within ${far(near)}:`, ...found.map(({ row, metres }) => `- ${row.Name}, ${far(metres)}${row.Type === "Stop" ? " (pick-up only)" : ""}${row.Bfa === "Yes" ? ", barrier-free" : ""}`)].join("\n");
    },
    async bicycle_parking() {
      const reach = Math.min(near, 2000);
      const rows = (await feeds.get(`/v3/BicycleParking?Lat=${spot!.lat.toFixed(5)}&Long=${spot!.lng.toFixed(5)}&Dist=${reach / 1000}`, 3600, trace)) as any[];
      const found = close(rows, position, reach);
      data.bicycle_parking = found.slice(0, SHOWN).map(({ row, metres }) => ({ name: row.Description, metres_away: metres, lots: row.RackCount, sheltered: row.ShelterIndicator === "Y", shared_bicycles: row.SharedBicycleParking === "Yes" }));
      if (!found.length) return `Bicycle parking within ${far(reach)}: none in LTA's list.`;
      return [
        `Bicycle parking within ${far(reach)}${found.length > SHOWN ? ` (the nearest ${SHOWN} of ${found.length})` : ""}:`,
        ...found.slice(0, SHOWN).map(({ row, metres }) => `- ${row.Description}: ${row.RackCount} lots, ${far(metres)}${row.ShelterIndicator === "Y" ? ", sheltered" : ""}${row.SharedBicycleParking === "Yes" ? ", shared bicycles allowed" : ""}`),
        "LTA renews this list monthly. It does not say how many lots are free.",
      ].join("\n");
    },
    async road_incidents() {
      const found = close(await feeds.all("TrafficIncidents", 120, trace), position, wide);
      const most = spot ? 10 : 25;
      data.road_incidents = found.slice(0, most).map(({ row, metres }) => ({ kind: row.Type, message: row.Message, ...(spot ? { metres_away: metres } : {}) }));
      const where = spot ? `within ${far(wide)}` : "in Singapore";
      if (!found.length) return `Road incidents ${where}: none reported.`;
      return [`Road incidents ${where}: ${found.length}${found.length > most ? `, here are ${most}` : ""}`, ...found.slice(0, most).map(({ row, metres }) => `- ${row.Message}${spot ? ` (${far(metres)} away)` : ""}`)].join("\n");
    },
    async floods() {
      const rows = (await feeds.get("/PubFloodAlerts", 180, trace)) as any[];
      const cancelled = rows.filter((f) => /cancel/i.test(f.msgType ?? "")).map((f) => JSON.stringify(f.references ?? ""));
      const active = rows.filter((f) => /alert|update/i.test(f.msgType ?? "Alert") && !(Date.parse(f.expires) < now) && !cancelled.some((c) => c.includes(String(f.alertId))));
      const place = (f: any): [number, number] => String(f.circle ?? "").trim().split(/[ ,]+/).slice(0, 2).map(num) as [number, number];
      const found = spot ? close(active, place, wide) : active.map((row) => ({ row, metres: 0 }));
      // An alert without a readable position could be here, so it is never left out.
      const unplaced = spot ? active.filter((f) => !place(f).every(Number.isFinite) || place(f).length < 2) : [];
      const all = [...found, ...unplaced.map((row) => ({ row, metres: -1 }))].slice(0, 15);
      data.floods = all.map(({ row, metres }) => ({ headline: row.headline, description: row.description, area: row.areaDesc, severity: row.severity, issued: row.dateTime, ...(spot && metres >= 0 ? { metres_away: metres } : {}) }));
      const where = spot ? `within ${far(wide)}` : "in Singapore";
      if (!all.length) return `Flood alerts ${where}: none now.`;
      return [`Flood alerts ${where}:`, ...all.map(({ row, metres }) => `- ${[row.description ?? row.headline, row.instruction].filter(Boolean).join(" ")}${spot ? (metres >= 0 ? ` (${far(metres)} away)` : " (no position given)") : ""}`)].join("\n");
    },
  };
  // One after another, because LTA turns away many at once. One kind failing should not hide the others.
  const parts: string[] = [];
  for (const kind of kinds) {
    try {
      parts.push(await look[kind]());
    } catch (e) {
      if (!(e instanceof ToolError) || kinds.length === 1) throw e;
      parts.push(`${kind[0].toUpperCase()}${kind.slice(1).replace("_", " ")}: ${e.message}`);
    }
  }
  const at = new Date(now + 8 * 3600_000).toISOString().slice(11, 16);
  return { text: `${spot ? `Near ${spot.name}, distances in a straight line.\n\n` : ""}${parts.join("\n\n")}\n\nChecked at ${at}. Source: LTA DataMall${kinds.includes("floods") ? " and PUB" : ""}.`, data };
}
