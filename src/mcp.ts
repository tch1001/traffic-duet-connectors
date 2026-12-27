// The part Claude talks to: MCP over plain HTTP, with no session to keep.
import { advise } from "./advice";
import { busArrivals, findStops, getStop, sgTime, ToolError, type Service } from "./bus";
import { admit, firstAlertToday, FRIEND_DAILY, FRIEND_MAPS_DAILY, getOwner, getPerson, type Kind } from "./db";
import { callMaps, mapsTools } from "./maps";
import { label, say } from "./bot";
import type { Env } from "./index";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const LICENCE =
  "Bus data: contains information from LTA DataMall Bus Arrival and Bus Stops, accessed when each answer is made, available under the " +
  "terms of the Singapore Open Data Licence version 1.0 (https://data.gov.sg/open-data-licence).";
const INSTRUCTIONS =
  "Live public bus arrivals in Singapore, from LTA DataMall. For 'when is my bus' or 'do I need to rush', call next_bus with the " +
  "5-digit stop number, the service and how many minutes they walk to the stop, then say its summary. If you don't know their " +
  "stop, use find_bus_stops and check with them, since each side of the road has its own stop. Times change by the minute, so " +
  "call again each time instead of reusing an answer. The bus tools don't cover campus or private shuttles, or the MRT. If Google Maps " +
  "tools are listed, use them for places, routes and walking times: they give no live bus arrivals, and the key allows few " +
  `requests a day. ${LICENCE}`;

const READ_ONLY = { readOnlyHint: true, openWorldHint: true };
const BUS_TOOLS = [
  {
    name: "next_bus",
    title: "Next bus",
    description:
      "Live arrival times at one Singapore bus stop, for one service or all of them. With service and walk_minutes it also " +
      "says whether to hurry and when to leave.",
    inputSchema: {
      type: "object",
      properties: {
        stop_code: { type: "string", pattern: "^[0-9]{5}$", description: "The 5-digit number on the bus stop, e.g. 09048" },
        service: { type: "string", pattern: "^[0-9A-Za-z]{1,5}$", description: "Bus number, e.g. 36" },
        walk_minutes: { type: "number", minimum: 0, maximum: 60, description: "Minutes they take to walk to the stop" },
      },
      required: ["stop_code"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "find_bus_stops",
    title: "Find bus stops",
    description:
      "Find Singapore bus stops and their 5-digit numbers by name or road, by position, or both. Give a position to get the " +
      "nearest stops with straight-line distances.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", minLength: 2, maxLength: 80, description: "Stop name, landmark or road, e.g. Bayfront" },
        latitude: { type: "number", minimum: 1.1, maximum: 1.5 },
        longitude: { type: "number", minimum: 103.5, maximum: 104.2 },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 6 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
];

function number(args: any, name: string, min: number, max: number): number | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !(value >= min && value <= max)) throw new ToolError(`${name} must be a number from ${min} to ${max}.`);
  return value;
}

function listLine(s: Service): string {
  if (!s.arrivals.length) return `${s.service}: no arrival time given`;
  const times = s.arrivals.map((a) => {
    const notes = [a.time, a.live ? null : "timetable only", a.crowding].filter(Boolean).join(", ");
    return `${a.minutes === 0 ? "now" : `${a.minutes} min`} (${notes})`;
  });
  return `${s.service}: ${times.join("; ")}`;
}

async function nextBus(env: Env, ctx: ExecutionContext, args: any) {
  const stop = String(args.stop_code ?? "").trim();
  if (!/^\d{5}$/.test(stop)) throw new ToolError("stop_code must be the 5-digit number on the bus stop.");
  const service = args.service === undefined ? undefined : String(args.service).trim().toUpperCase();
  if (service !== undefined && !/^[0-9A-Z]{1,5}$/.test(service)) throw new ToolError("service must be a bus number, such as 36 or 14e.");
  const walk = number(args, "walk_minutes", 0, 60);

  const services = await busArrivals(env.LTA_ACCOUNT_KEY, stop, service);
  const checked = sgTime(Date.now());
  const data: Record<string, unknown> = { stop_code: stop, checked_at: checked, services };

  if (!services.some((s) => s.arrivals.length)) {
    // An unknown stop, a service that doesn't call there and "not running now" all look the same in the feed.
    const known = await getStop(env.LTA_ACCOUNT_KEY, env.DB, ctx, stop).catch(() => undefined);
    const why =
      known === null
        ? `LTA has no stop numbered ${stop}, so check the number.`
        : `It may not be running now${service ? ", or it may not stop there" : ""}.`;
    const where = known ? ` (${known.name}, ${known.road})` : "";
    return { text: `No arrival time for ${service ? `bus ${service}` : "any bus"} at stop ${stop}${where} at ${checked}. ${why}`, data };
  }
  const lines = services.map(listLine);
  if (walk !== undefined && service) {
    const advice = advise(service, services[0].arrivals, Math.ceil(walk));
    data.advice = advice;
    const unsure = services[0].arrivals.some((a) => !a.live)
      ? " At least one of these times is from the timetable, not a tracked bus."
      : "";
    lines.unshift(advice.summary + unsure);
  }
  return { text: `${lines.join("\n")}\nStop ${stop}, checked at ${checked}. Source: LTA DataMall.`, data };
}

async function findBusStops(env: Env, ctx: ExecutionContext, args: any) {
  const text = args.text === undefined ? undefined : String(args.text).trim().slice(0, 80);
  const lat = number(args, "latitude", 1.1, 1.5);
  const lng = number(args, "longitude", 103.5, 104.2);
  if (!text && (lat === undefined || lng === undefined)) throw new ToolError("Give a name to search for, or both latitude and longitude.");
  const limit = Math.floor(number(args, "limit", 1, 20) ?? 6);
  const stops = await findStops(env.LTA_ACCOUNT_KEY, env.DB, ctx, { text, lat, lng, limit });
  const lines = stops.map((s) => `${s.code}: ${s.name}, ${s.road}${s.metres === undefined ? "" : ` (${s.metres} m in a straight line)`}`);
  return { text: lines.join("\n") || `No bus stop matches "${text}". Try fewer words or the road name.`, data: { stops } };
}

/** Why the gate refused, and a word to the owner the first time a friend runs into their limit today. */
async function refusal(env: Env, ctx: ExecutionContext, id: number, kind: Kind): Promise<string> {
  const person = await getPerson(env.DB, id);
  if (person?.status !== "in") return "Your access to this connector has ended. You can ask for it again in its Telegram bot.";
  if (kind === "maps" && !person.maps) return "Google Maps is not turned on for you in this connector. The bus tools work.";
  if (await firstAlertToday(env.DB, id)) {
    const owner = await getOwner(env.DB);
    if (owner) ctx.waitUntil(say(env, owner.id, `${label(person)} has reached today's limit. /usage shows what they used.`));
  }
  return kind === "maps"
    ? `You have used today's limit for Google Maps (${FRIEND_MAPS_DAILY}), or for everything (${FRIEND_DAILY}). It starts again at midnight in Singapore.`
    : `You have used today's ${FRIEND_DAILY} requests. They start again at midnight in Singapore.`;
}

export async function handleMcp(request: Request, env: Env, ctx: ExecutionContext, person: number): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const raw = await request.text();
  let message: any;
  try {
    if (raw.length <= 64_000) message = JSON.parse(raw);
  } catch {}
  const fail = (code: number, text: string, status = 200) =>
    Response.json({ jsonrpc: "2.0", id: message?.id ?? null, error: { code, message: text } }, { status });
  if (typeof message?.method !== "string") return fail(-32600, "Not a request this connector understands.", 400);
  if (message.id === undefined) return new Response(null, { status: 202 }); // a notice, which needs no answer

  const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
  const said = (text: string, isError = true) => reply({ content: [{ type: "text", text }], isError });
  const isCall = message.method === "tools/call";
  const name = isCall ? String(message.params?.name ?? "") : message.method;
  const isBus = BUS_TOOLS.some((t) => t.name === name);

  if (isCall && !isBus) {
    // Only names on Google's own list go to Google, and into the record.
    const known = env.GOOGLE_MAPS_API_KEY ? await mapsTools(env.GOOGLE_MAPS_API_KEY, env.DB) : [];
    if (!known.some((t) => t.name === name)) return fail(-32602, "This connector has no such tool.");
  }
  if (!isCall && !["initialize", "ping", "tools/list"].includes(name)) return fail(-32601, "This connector does not do that.");
  const kind: Kind = !isCall ? "connect" : isBus ? "bus" : "maps";
  if (!(await admit(env.DB, person, name, kind))) {
    const why = await refusal(env, ctx, person, kind);
    return isCall ? said(why) : fail(-32001, why);
  }

  if (name === "ping") return reply({});
  if (name === "initialize") {
    const wanted = message.params?.protocolVersion;
    return reply({
      protocolVersion: VERSIONS.includes(wanted) ? wanted : VERSIONS[0],
      capabilities: { tools: {} },
      serverInfo: { name: "sg-transport", title: "Singapore buses and maps", version: "2.0.0" },
      instructions: INSTRUCTIONS,
    });
  }
  if (name === "tools/list") {
    const allowed = env.GOOGLE_MAPS_API_KEY && (await getPerson(env.DB, person))?.maps;
    return reply({ tools: allowed ? [...BUS_TOOLS, ...(await mapsTools(env.GOOGLE_MAPS_API_KEY!, env.DB))] : BUS_TOOLS });
  }
  try {
    const args = message.params.arguments ?? {};
    if (kind === "maps") {
      return new Response(await callMaps(env.GOOGLE_MAPS_API_KEY!, message.id, name, args), { headers: { "content-type": "application/json" } });
    }
    const { text, data } = await (name === "next_bus" ? nextBus : findBusStops)(env, ctx, args);
    return reply({ content: [{ type: "text", text }], structuredContent: data });
  } catch (e) {
    if (e instanceof ToolError) return said(e.message);
    throw e;
  }
}
