// Passes Google Maps look-ups on to Google's own Maps tools, with the owner's key.
import { ToolError } from "./bus";
import { row } from "./db";
import type { Trace } from "./log";
import type { Db } from "./store";

const GOOGLE = "https://mapstools.googleapis.com/mcp";
const DAY = 24 * 3600_000;
export const SPENT =
  "Google Maps has no requests left for this connector right now. Everyone here shares about 100 a day. Try again in a few minutes, and if it " +
  "still says this, tomorrow.";
export interface Tool {
  name: string;
  [field: string]: unknown;
}

async function ask(key: string, trace: Trace, message: { method: string; [field: string]: unknown }): Promise<string> {
  let res: Response;
  try {
    res = await trace.fetch(`google ${message.method}`, GOOGLE, {
      method: "POST",
      headers: { "X-Goog-Api-Key": key.trim(), "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new ToolError("Google Maps did not answer in time. Try again in a moment.");
  }
  if (res.status === 429) throw new ToolError(SPENT);
  if (!res.ok) throw new ToolError(`Google Maps refused the request (${res.status}). The key may be wrong or out of requests.`);
  const text = await res.text();
  if (!res.headers.get("content-type")?.includes("text/event-stream")) return text;
  const events = text.split("\n").filter((line) => line.startsWith("data:"));
  if (!events.length) throw new ToolError("Google Maps sent an answer that could not be read.");
  return events[events.length - 1].slice(5).trim();
}

/** Google's list of tools, asked for once a day. */
export async function mapsTools(key: string, trace: Trace, db: Db): Promise<Tool[]> {
  const kept = await row<{ value: string; at: number }>(db, "SELECT value, at FROM meta WHERE key = 'maps_tools'");
  if (kept && kept.at > Date.now() - DAY) return JSON.parse(kept.value);
  try {
    const tools = JSON.parse(await ask(key, trace, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })).result.tools as Tool[];
    await db.run([["INSERT OR REPLACE INTO meta VALUES ('maps_tools', ?, ?)", JSON.stringify(tools), Date.now()]]);
    return tools;
  } catch {
    return kept ? JSON.parse(kept.value) : []; // the bus tools still work without Google
  }
}

/** Google's whole answer, passed on untouched. It carries the same id, so it is the answer to our caller too. */
export const callMaps = (key: string, trace: Trace, id: unknown, name: string, args: unknown) =>
  ask(key, trace, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args ?? {} } });
