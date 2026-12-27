// Who may use the connector, and what they called and when.
import type { Db, Row, Statement } from "./store";

export type Kind = "bus" | "maps" | "connect" | "admin";
export interface Person {
  id: number; // the Telegram user ID, which never changes. Names and handles can
  name: string;
  handle: string | null;
  status: "new" | "asked" | "in" | "out"; // asked: from before there was a password
  owner: 0 | 1;
  maps: 0 | 1;
  told: 0 | 1 | 2; // whether they were told that what they ask is recorded. 2: being told
}

export const FRIEND_DAILY = 300; // requests of any kind a friend can make in a day
export const FRIEND_MAPS_DAILY = 20; // of those, Google Maps look-ups, if the owner allowed them
const DAY = 24 * 3600_000;
const SGT = 8 * 3600_000;
const today = (now = Date.now()) => Math.floor((now + SGT) / DAY) * DAY - SGT; // midnight in Singapore

export const rows = async <T = Row>(db: Db, ...statement: Statement) => (await db.run([statement]))[0].rows as T[];
export const row = async <T = Row>(db: Db, ...statement: Statement) => (await rows<T>(db, ...statement))[0] ?? null;
const changed = async (db: Db, ...statement: Statement) => (await db.run([statement]))[0].changes > 0;

export const getPerson = (db: Db, id: number) => row<Person>(db, "SELECT * FROM people WHERE id = ?", id);
export const getOwner = (db: Db) => row<Person>(db, "SELECT * FROM people WHERE owner = 1");

/** Keep the name and handle current each time they write to the bot. */
export const seen = async (db: Db, id: number, name: string, handle: string | null) =>
  (await row<Person>(
    db,
    `INSERT INTO people (id, name, handle, asked_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (id) DO UPDATE SET name = ?2, handle = ?3 RETURNING *`,
    id, name, handle, Date.now() - DAY,
  ))!;

/** The first person with the owner link becomes the owner. Nobody can after that. */
export const claimOwner = (db: Db, id: number) =>
  changed(
    db,
    `UPDATE people SET owner = 1, maps = 1, status = 'in'
     WHERE id = ? AND NOT EXISTS (SELECT 1 FROM people WHERE owner = 1)`,
    id,
  );

export const setStatus = async (db: Db, id: number, status: "in" | "out") => {
  const [done] = await db.run([
    [
      `UPDATE people SET status = ?2, maps = (?2 = 'in'), asked_at = ?3
       WHERE id = ?1 AND owner = 0 AND status <> ?2`,
      id, status, Date.now(),
    ],
    ["DELETE FROM codes WHERE person = ?1 AND ?2 = 'out'", id, status],
    ["DELETE FROM whereabouts WHERE person = ?1 AND ?2 = 'out'", id, status],
  ]);
  return done.changes > 0;
};
export const toggleMaps = (db: Db, id: number) =>
  changed(db, "UPDATE people SET maps = 1 - maps WHERE id = ? AND owner = 0 AND status = 'in'", id);
export const listPeople = (db: Db) =>
  rows<Person>(db, "SELECT * FROM people WHERE status IN ('in', 'asked') ORDER BY owner DESC, status, name LIMIT 60");

export const markTold = (db: Db, id: number, told: 0 | 1 = 1) => changed(db, "UPDATE people SET told = ?2 WHERE id = ?1", id, told);
/** True for one caller only, so that several requests at once send one notice. */
export const claimTelling = (db: Db, id: number) => changed(db, "UPDATE people SET told = 2 WHERE id = ? AND told = 0 AND owner = 0 AND status IN ('in', 'asked')", id);

/** Those the owner removed or refused. The password and the link don't work for them. */
export const listRemoved = (db: Db) => rows<Person>(db, "SELECT * FROM people WHERE status = 'out' ORDER BY asked_at DESC LIMIT 20");

/** Forget someone at their own request: their name, their usage, their codes and their part of the log. */
export const forget = (db: Db, id: number) =>
  db.run([
    ["DELETE FROM log WHERE person = ?1 OR about = ?1", id],
    ["DELETE FROM log_days WHERE person = ?", id],
    ["DELETE FROM calls WHERE person = ?", id],
    ["DELETE FROM codes WHERE person = ?", id],
    ["DELETE FROM whereabouts WHERE person = ?", id],
    ["DELETE FROM people WHERE id = ? AND owner = 0 AND status <> 'out'", id],
    ["UPDATE people SET name = 'Removed', handle = NULL WHERE id = ? AND status = 'out'", id], // their ID stays, so that they stay out
  ]);

// ---- connect codes: used once, good for a day, and stored only as a hash

const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // nothing that looks like something else
async function hash(code: string) {
  const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(clean));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export async function newCode(db: Db, person: number): Promise<string> {
  let code = "";
  while (code.length < 10) {
    // 31 letters: skip the bytes that would make some letters likelier than others
    for (const b of crypto.getRandomValues(new Uint8Array(16))) if (b < 248 && code.length < 10) code += LETTERS[b % 31];
  }
  await db.run([
    ["DELETE FROM codes WHERE person = ?", person], // only the newest code works
    ["INSERT INTO codes VALUES (?, ?, ?)", await hash(code), person, Date.now() + DAY],
  ]);
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}
const VALID = "hash = ? AND expires > ? AND person IN (SELECT id FROM people WHERE status = 'in')";
export const validCode = async (code: string): Promise<Statement> => [`SELECT person FROM codes WHERE ${VALID}`, await hash(code), Date.now()];
export const checkCode = async (db: Db, code: string) => (await row(db, ...(await validCode(code)))) !== null;
/** When their unused code runs out, or null if there is none. */
export const codeUntil = async (db: Db, person: number) =>
  (await row<{ expires: number }>(db, "SELECT expires FROM codes WHERE person = ? AND expires > ?", person, Date.now()))?.expires ?? null;
export const cancelCode = (db: Db, person: number) => changed(db, "DELETE FROM codes WHERE person = ? AND expires > ?", person, Date.now());
export const useCode = async (db: Db, code: string) =>
  (await row<{ person: number }>(db, `DELETE FROM codes WHERE ${VALID} RETURNING person`, await hash(code), Date.now()))?.person ?? null;

// ---- the gate every request passes

/** Record the request and let it through, in one step. False means it was not recorded and must not run. */
export const admit = (db: Db, person: number, tool: string, kind: Kind, now = Date.now()) =>
  changed(
    db,
    `INSERT INTO calls (person, at, tool, kind)
     SELECT p.id, ?2, ?3, ?4 FROM people p
     WHERE p.id = ?1 AND p.status = 'in' AND (?4 <> 'maps' OR p.maps = 1)
       AND (p.owner = 1 OR (
         (SELECT count(*) FROM calls WHERE person = p.id AND at >= ?5) < ${FRIEND_DAILY}
         AND (?4 <> 'maps' OR (SELECT count(*) FROM calls WHERE person = p.id AND at >= ?5 AND kind = 'maps') < ${FRIEND_MAPS_DAILY})))`,
    person, now, tool, kind, today(now),
  );

/** True the first time today that someone runs into their limit. */
export const firstAlertToday = (db: Db, id: number) =>
  changed(db, "UPDATE people SET alerted = ?2 WHERE id = ?1 AND alerted < ?2", id, today());

export interface Usage {
  person: number;
  tool: string;
  day: number;
  week: number;
  last: number;
}
/** Tool calls today and over the last 7 days, for one person or everyone. */
export const usage = (db: Db, person: number | null = null) =>
  rows<Usage>(
    db,
    `SELECT person, tool, sum(at >= ?1) AS day, count(*) AS week, max(at) AS last FROM calls
     WHERE at >= ?1 - ${6 * DAY} AND kind IN ('bus', 'maps') AND (?2 IS NULL OR person = ?2)
     GROUP BY person, tool ORDER BY week DESC`,
    today(), person,
  );
