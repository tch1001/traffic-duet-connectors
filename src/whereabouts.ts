// Where someone is, if they share it with the bot. Only their own Claude can ask. One point is kept, the newest, and it goes
// when they stop sharing, or an hour after they sent it once.
import { metres } from "./bus";
import { STATIONS } from "./stations";
import type { Row, Statement } from "./store";

export const PLACE_TABLES = `
  CREATE TABLE IF NOT EXISTS whereabouts (
    person INTEGER NOT NULL, live INTEGER NOT NULL, message INTEGER NOT NULL, lat REAL, lng REAL, accuracy REAL, heading INTEGER,
    at INTEGER NOT NULL, until INTEGER NOT NULL, stopped INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (person, live)) WITHOUT ROWID;`;

const HOUR = 3600_000;
const ONCE = HOUR; // how long a place that was sent once is kept
const SILENT = 24 * HOUR; // a live one whose phone has sent nothing for so long says nothing any more
const NEVER = 8.64e15;
const OPEN_ENDED = 0x7fffffff; // Telegram's "until I turn it off"

/** A location as Telegram gives it. Times in milliseconds. */
export interface Shared {
  message: number;
  edit: boolean; // a live one that moved, or ended
  sent: number;
  at: number;
  period?: number; // seconds. Only a live one that is running has it
  lat: number;
  lng: number;
  accuracy?: number;
  heading?: number;
}
export interface Here {
  latitude: number;
  longitude: number;
  accuracy: number | null;
  heading: number | null;
  at: number;
  live: boolean;
  until: number | null; // null: until they turn it off
}
export interface Told {
  here: Here | null;
  /** They ended it here, but their phone goes on sending. It is ignored. */
  ignored: boolean;
}

export class Whereabouts {
  constructor(private rows: (...s: Statement) => Row[]) {}
  private live = (person: number) => this.rows("SELECT * FROM whereabouts WHERE person = ? AND live = 1", person)[0];

  /** Keep the newest point. False if it was not kept. */
  share(person: number, s: Shared, now = Date.now()): boolean {
    this.tidy(now);
    if (!this.rows("SELECT 1 FROM people WHERE id = ? AND status = 'in'", person).length) return false;
    const before = this.live(person);
    if (s.edit) {
      // Only news about the one that is running. Anything else is old, or was stopped.
      if (!before || before.message !== s.message) return false;
      if (before.stopped) {
        if (s.period !== undefined) this.rows("UPDATE whereabouts SET at = ? WHERE person = ? AND live = 1", now, person);
        return false;
      }
      if (s.period === undefined) {
        this.end(person, now);
        return false;
      }
      if (s.at < Number(before.at)) return false; // overtaken on the way here
    }
    const live = s.period !== undefined;
    const until = !live ? now + ONCE : s.period! >= OPEN_ENDED ? NEVER : s.sent + s.period! * 1000;
    if (until <= now) return false;
    if (live && !s.edit) this.rows("DELETE FROM whereabouts WHERE person = ? AND live = 0", person);
    this.rows(
      "INSERT OR REPLACE INTO whereabouts (person, live, message, lat, lng, accuracy, heading, at, until, stopped) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
      person, live ? 1 : 0, s.message, s.lat, s.lng, s.accuracy ?? null, s.heading ?? null, s.at, until,
    );
    return true;
  }

  /** What is left of a live one that ended is its number, so that a late update can't bring it back. */
  private end(person: number, now: number) {
    this.rows("UPDATE whereabouts SET lat = NULL, lng = NULL, accuracy = NULL, heading = NULL, stopped = 1, at = ?2, until = ?2 WHERE person = ?1 AND live = 1", person, now);
  }

  find(person: number, now = Date.now()): Told {
    this.tidy(now);
    const newest = this.rows("SELECT * FROM whereabouts WHERE person = ? AND lat IS NOT NULL ORDER BY at DESC LIMIT 1", person)[0];
    const live = this.live(person);
    return {
      here: newest
        ? {
            latitude: Number(newest.lat), longitude: Number(newest.lng), accuracy: newest.accuracy === null ? null : Number(newest.accuracy),
            heading: newest.heading === null ? null : Number(newest.heading), at: Number(newest.at), live: newest.live === 1,
            until: Number(newest.until) >= NEVER ? null : Number(newest.until),
          }
        : null,
      ignored: this.sending(live),
    };
  }
  private sending = (live?: Row) => !!live?.stopped && Number(live.at) > Number(live.until) + 15_000;

  /** Forget where they are, and take no more from what they share now. Gives the live message, for the bot to delete. */
  stop(person: number, now = Date.now()): { message: number | null; had: boolean } {
    this.tidy(now);
    const live = this.live(person);
    const had = this.find(person, now).here !== null;
    const running = !!live && (!live.stopped || this.sending(live));
    this.rows("DELETE FROM whereabouts WHERE person = ? AND live = 0", person);
    if (running) this.end(person, now);
    return { message: running ? Number(live.message) : null, had: had || running };
  }

  tidy(now = Date.now()) {
    this.rows("DELETE FROM whereabouts WHERE live = 0 AND until <= ?", now);
    this.rows("UPDATE whereabouts SET lat = NULL, lng = NULL, accuracy = NULL, heading = NULL, stopped = 1, at = ?1, until = ?1 WHERE live = 1 AND stopped = 0 AND until <= ?1", now);
    this.rows("UPDATE whereabouts SET lat = NULL, lng = NULL, accuracy = NULL, heading = NULL WHERE live = 1 AND lat IS NOT NULL AND at <= ?", now - SILENT);
  }
  /** When the next point has to go. */
  due(): number {
    const [{ at }] = this.rows(`SELECT min(CASE WHEN live = 1 THEN min(until, at + ${SILENT}) ELSE until END) AS at FROM whereabouts WHERE lat IS NOT NULL`);
    return at === null ? Infinity : Number(at);
  }
}

// ---- in words

export const HOW_TO_SHARE =
  "In a chat with this connector's Telegram bot on their phone: the paperclip, Location, then Share My Live Location to be followed as they walk, " +
  "or Send My Current Location for once. /location there has a button for it.";

const clock = (ms: number) => new Date(ms + 8 * HOUR).toISOString().slice(11, 16);
export function ago(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  return s < 90 ? `${s} second${s === 1 ? "" : "s"} ago` : s < 5400 ? `${Math.round(s / 60)} minutes ago` : `${Math.round(s / 3600)} hours ago`;
}
/** How far to trust it, in a sentence. */
export const age = (h: Here, now = Date.now()) =>
  `${h.live ? "Live location" : "Location sent once"}, from ${ago(h.at, now)}${h.accuracy ? `, to about ${Math.round(h.accuracy)} m` : ""}.` +
  (now - h.at > 5 * 60_000 ? (h.live ? " Their phone has sent nothing newer: they may be standing still, or it may be offline." : " They may have moved on since.") : "");
export const inSingapore = (h: Here) => h.latitude >= 1.1 && h.latitude <= 1.5 && h.longitude >= 103.5 && h.longitude <= 104.2;
const WAYS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];

export function describe(h: Here, stops: { code: string; name: string; road: string; metres: number }[], now = Date.now()) {
  const stations = [...new Map(
    STATIONS.map(([code, name, lat, lng]) => ({ code, name, metres: metres(h.latitude, h.longitude, lat, lng) }))
      .filter((s) => s.metres <= 1500)
      .sort((a, b) => b.metres - a.metres)
      .map((s) => [s.name, s]),
  ).values()].sort((a, b) => a.metres - b.metres).slice(0, 2);
  const near = stops.slice(0, 4);
  const until = !h.live ? `kept until ${clock(h.until!)}` : h.until === null ? "shared until they turn it off" : `shared until ${clock(h.until)}`;
  return {
    text: [
      age(h, now),
      `Position ${h.latitude.toFixed(5)}, ${h.longitude.toFixed(5)}${h.live && h.heading ? `, facing ${WAYS[Math.round(h.heading / 45) % 8]}` : ""}; ${until}.`,
      ...(inSingapore(h) ? [] : ["That is outside Singapore, where this connector knows nothing but Google Maps."]),
      ...(near.length ? [`Bus stops in a straight line: ${near.map((s) => `${s.name}, ${s.road} (${s.code}) ${s.metres} m`).join("; ")}.`] : []),
      ...(stations.length ? [`Train stations: ${stations.map((s) => `${s.name} ${s.metres} m`).join("; ")}.`] : []),
    ].join("\n"),
    data: {
      sharing: true, live: h.live, latitude: h.latitude, longitude: h.longitude, accuracy_metres: h.accuracy, heading_degrees: h.heading,
      seconds_old: Math.max(0, Math.round((now - h.at) / 1000)), bus_stops: near, stations,
    },
  };
}

export const WHERE_TOOL = {
  name: "my_location",
  title: "Where they are now",
  description:
    "Where the person you talk with is right now, if they share it with this connector's Telegram bot: position, how old it is, and the bus stops " +
    "and train stations around it. With a live location it follows them as they walk, so call it again each time, and never reuse an " +
    "answer. Always mind the age. Without a shared location it says how to share one. It never shows where anyone else is. To start from " +
    "there, use near_me in find_bus_stops and nearby_transport, and myLocation in compute_routes. Don't put their position in other tools unless it is needed.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
};
export const STOP_TOOL = {
  name: "stop_live_location",
  title: "Stop sharing location",
  description:
    "End the live location that the person shares with the Telegram bot, from here, and forget where they are. Only when they ask for it. It deletes " +
    "the live location message in their chat with the bot, which makes their phone stop sending. Tell them exactly what it answers, since " +
    "after 48 hours only they can end it on the phone. They can start again only on the phone.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
};
/** For tools that can start from where they are. */
export const NEAR_ME = { type: "boolean", description: "Instead of a position: from where they are now, if they share their location with the Telegram bot" };
