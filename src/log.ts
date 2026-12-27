// The request log: what was asked, by whom, and what came of it, so that problems can be found afterwards.
// The Worker only notes things down (Trace). Taking out secrets, and storing, happens in the database (Log), where
// there is far more processor time.
import type { Store } from "./store";

export const LOG_DAYS = 14;
const DAY = 24 * 3600_000;
const SGT = 8 * 3600_000;
const MOST_ROWS = 50_000;
const DAILY = 2000; // entries kept a day for someone with access
const DAILY_OTHER = 300; // and for anyone else, so that strangers can't fill the log
const UNFINISHED = 60_000; // no request takes this long, so one without an ending by then broke off

export type LogKind = "message" | "button" | "sign-in" | "tool" | "claude";
export interface Start {
  request: string;
  at: number;
  person: number | null;
  kind: LogKind;
  action: string;
  args: string | null;
  about: number | null; // whom the owner acted on, so that this goes too when that person leaves
}
export interface End {
  ms: number;
  outcome: "ok" | "refused" | "error";
  error: string | null;
  upstream: string;
  bad: 0 | 1;
  person: number | null;
}
export interface Started {
  row: number | null; // null: not kept, because this person's entries for today are full
  tell: boolean; // they have access but have not been told yet that details are recorded
}
export interface Entry {
  id: number;
  request: string;
  at: number;
  person: number | null;
  name: string | null;
  handle: string | null;
  kind: LogKind;
  action: string;
  args: string | null;
  ms: number | null;
  outcome: string;
  error: string | null;
  upstream: string | null;
}
export interface Filter {
  person?: number | string;
  action?: string;
  kind?: string;
  bad?: boolean;
  since?: number;
  until?: number;
  request?: string;
  before?: number;
  limit: number;
}

const words = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}\n${(e.stack ?? "").split("\n").slice(1, 5).join("\n")}` : String(e));

/** One request, from its first line to its answer. Nothing here may ever make the request itself fail. */
export class Trace {
  readonly request = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  readonly at = Date.now();
  person: number | null = null;
  private outcome: End["outcome"] = "ok";
  private error: string | null = null;
  private calls: { to: string; status: number | string; ms: number; note?: string }[] = [];
  private started: Promise<Started | null> | null = null;
  silent = false; // nothing worth an entry, such as a live location that moved

  constructor(private db: Pick<DurableObjectStub<Store>, "logStart" | "logEnd"> | null) {}

  get explained() {
    return this.outcome !== "ok";
  }
  get begun() {
    return this.started !== null;
  }
  /** Written down before the work starts, so a request that breaks off half-way still shows. */
  begin(kind: LogKind, action: string, o: { person?: number | null; args?: string | null; about?: number | null } = {}) {
    if (this.started || !this.db) return;
    this.person = o.person ?? this.person;
    const start: Start = {
      request: this.request, at: this.at, person: this.person, kind,
      action: action.slice(0, 200), args: o.args?.slice(0, 4000) ?? null, about: o.about ?? null,
    };
    this.started = Promise.resolve(this.db.logStart(start)).catch(() => null);
  }
  /** Wait until it is written down. */
  async noted() {
    await this.started;
  }
  refuse(why: string) {
    this.outcome = "refused";
    this.error = why;
  }
  fail(e: unknown) {
    this.outcome = "error";
    this.error = words(e);
  }
  /** Like fetch, and notes whom it asked, the status and how long it took. Addresses are not noted: some hold a key. */
  async fetch(to: string, url: string, init: RequestInit): Promise<Response> {
    const from = Date.now();
    try {
      const res = await fetch(url, init);
      this.calls.push({ to, status: res.status, ms: Date.now() - from });
      return res;
    } catch (e) {
      this.calls.push({ to, status: e instanceof Error && e.name === "TimeoutError" ? "timed out" : "failed", ms: Date.now() - from });
      throw e;
    }
  }
  /** What the last one asked said about its refusal. */
  note(text: string) {
    const last = this.calls.at(-1);
    if (last) last.note = text.slice(0, 160);
  }
  get upstream() {
    return this.calls.map((c) => `${c.to} ${c.status} (${c.ms} ms)${c.note ? ` ${c.note}` : ""}`).join("; ");
  }
  /** Take over the calls made for this request elsewhere. */
  add(calls: Trace["calls"]) {
    this.calls.push(...calls);
  }
  get made() {
    return this.calls;
  }
  async end(): Promise<Started | null> {
    const started = await this.started;
    if (!started || started.row === null || !this.db) return started;
    const failed = this.calls.some((c) => typeof c.status === "string" || c.status >= 400);
    await this.db
      .logEnd(started.row, {
        ms: Date.now() - this.at, outcome: this.outcome, error: this.error?.slice(0, 2000) ?? null,
        upstream: this.upstream.slice(0, 2000), bad: this.outcome !== "ok" || failed ? 1 : 0, person: this.person,
      })
      .catch(() => {});
    return started;
  }
}

// ---- the database's side

export const LOG_TABLES = `
  CREATE TABLE IF NOT EXISTS log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, request TEXT NOT NULL, at INTEGER NOT NULL, person INTEGER, about INTEGER,
    kind TEXT NOT NULL, action TEXT NOT NULL, args TEXT, bare INTEGER NOT NULL DEFAULT 0,
    ms INTEGER, outcome TEXT, error TEXT, upstream TEXT, bad INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS log_by_time ON log (at);
  CREATE INDEX IF NOT EXISTS log_by_person ON log (person, at);
  CREATE INDEX IF NOT EXISTS log_by_about ON log (about) WHERE about IS NOT NULL;
  CREATE TABLE IF NOT EXISTS log_days (person INTEGER NOT NULL, day INTEGER NOT NULL, n INTEGER NOT NULL, lost INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (person, day)) WITHOUT ROWID;`;

interface Secrets {
  TELEGRAM_BOT_TOKEN?: string;
  LTA_ACCOUNT_KEY?: string;
  GOOGLE_MAPS_API_KEY?: string;
}
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
/** The keys themselves, and the two secrets that bot.ts makes from the bot token. */
async function secretsOf(env: Secrets): Promise<string[]> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const made = await Promise.all(
    (token ? ["webhook", "owner"] : []).map(async (use) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${use}:${env.TELEGRAM_BOT_TOKEN}`))).slice(0, 48)),
  );
  const keys = [token, token?.split(":")[1], env.LTA_ACCOUNT_KEY?.trim(), env.GOOGLE_MAPS_API_KEY?.trim(), ...made].filter((k): k is string => !!k && k.length >= 6);
  return [...new Set(keys.flatMap((k) => [k, encodeURIComponent(k)]))].sort((a, b) => b.length - a.length);
}
// Things that look like a secret, whoever they belong to.
const LOOKS_SECRET = [
  /\bBearer\s+\S+/gi,
  /\d+:[\w-]{16,}(?::[\w-]{16,})?/g, // Telegram bot tokens, and the sign-in codes and tokens given to Claude
  /\bAIza[\w-]{20,}/g, // Google keys
  /\b[0-9a-f]{40,}\b/gi, // the webhook secret, the owner link and anything hashed
  /\b[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}\b/gi, // connect codes, as the bot writes them
];
// Where somebody is can be told from a position, whoever typed it. Names of places stay.
const POSITION = /(?<![\d.])(?:1\.[0-5]\d+|10[34]\.\d{2,})(?!\.?\d)/g;
const HIDDEN = "[hidden]";
const readable = (text: string) => text.replace(/[\p{C}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
const cap = (text: string, most: number) => (text.length > most ? `${text.slice(0, most)}… (${text.length} letters)` : text);

/** Every way a password could stand in a text: between spaces, quotes or signs, with or without a full stop after it. */
function candidates(text: string): Set<string> {
  const found = new Set<string>();
  for (const piece of [...text.split(/\s+/), ...text.split(/[\s"'{}[\]()<>:=,;/\\|]+/)]) {
    for (let start = 0; start < 4; start++) {
      for (let end = 0; end < 4; end++) {
        found.add(piece.slice(start, piece.length - end));
        if (!/[^\p{L}\p{N}]/u.test(piece.at(-1 - end) ?? "a")) break; // only signs are peeled off, not letters
      }
      if (!/[^\p{L}\p{N}]/u.test(piece[start] ?? "a")) break;
    }
  }
  return found;
}

export class Log {
  private secrets: Promise<string[]> | null = null;
  private armed = false;

  constructor(
    private storage: DurableObjectStorage,
    private env: Secrets,
    private isCode: (text: string) => Promise<boolean>,
    private isPassword: (word: string) => Promise<boolean>,
  ) {}
  private rows = <T>(text: string, ...values: (string | number | null)[]) => this.storage.sql.exec(text, ...values).toArray() as T[];

  private async clean(text: string | null, most: number): Promise<string | null> {
    if (text === null) return null;
    let out = text;
    for (const secret of await (this.secrets ??= secretsOf(this.env))) out = out.replaceAll(secret, HIDDEN);
    out = readable(out);
    for (const look of LOOKS_SECRET) out = out.replace(look, HIDDEN);
    out = out.replace(POSITION, "[position]");
    // A connect code typed with a space, or none, looks like two ordinary words: ask whether it is one.
    for (const [, maybe] of out.matchAll(/(?<![a-z0-9])(?=([a-z0-9]{5}[^a-z0-9]?[a-z0-9]{5})(?![a-z0-9]))/gi)) {
      if (await this.isCode(maybe)) out = out.replaceAll(maybe, HIDDEN);
    }
    for (const word of candidates(out)) {
      if (await this.isPassword(word)) out = out.replaceAll(word, HIDDEN);
    }
    return cap(out, most);
  }

  async start(s: Start): Promise<Started> {
    const action = (await this.clean(s.action, 80)) || "?";
    const words = await this.clean(s.args, 1000);
    if (!this.armed) {
      this.armed = true;
      if ((await this.storage.getAlarm()) === null) await this.storage.setAlarm(Date.now() + LOG_DAYS * DAY);
    }
    return this.storage.transactionSync(() => {
      // Read last, so that nothing is kept under the name of someone who has just left.
      const person = s.person === null ? undefined : this.rows<{ status: string; owner: number; told: number }>("SELECT status, owner, told FROM people WHERE id = ?", s.person)[0];
      const told = !!person && (person.owner === 1 || person.told === 1);
      const tell = person?.told === 0 && !told && (person?.status === "in" || person?.status === "asked");
      const id = person ? s.person : null;
      const who = [id ?? 0, Math.floor((s.at + SGT) / DAY)];
      const [{ n }] = this.rows<{ n: number }>("INSERT INTO log_days (person, day, n) VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET n = n + 1 RETURNING n", ...who);
      if (n > (person?.status === "in" ? DAILY : DAILY_OTHER)) {
        this.rows("UPDATE log_days SET lost = lost + 1 WHERE person = ? AND day = ?", ...who);
        return { row: null, tell };
      }
      const [{ row }] = this.rows<{ row: number }>(
        "INSERT INTO log (request, at, person, about, kind, action, args, bare) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id AS row",
        // Until someone has been told, their words are not kept: only that there was a request, and how it went.
        s.request, s.at, id, s.about, s.kind, action, told ? words : null, told || s.person === null ? 0 : 1,
      );
      return { row, tell };
    });
  }

  async end(row: number, e: End): Promise<void> {
    const error = await this.clean(e.error, 500);
    const upstream = await this.clean(e.upstream || null, 600);
    // An error can repeat what someone searched for.
    this.rows(
      `UPDATE log SET ms = ?2, outcome = ?3, error = CASE WHEN bare = 1 AND kind = 'tool' THEN NULL ELSE ?4 END,
         upstream = ?5, bad = ?6, person = coalesce(?7, person) WHERE id = ?1`,
      row, e.ms, e.outcome, error, upstream, e.bad, e.person,
    );
  }

  /** Drop what is too old, and come back when the next entry is. */
  async tidy(now = Date.now()) {
    this.rows("DELETE FROM log WHERE at < ?", now - LOG_DAYS * DAY);
    this.rows("DELETE FROM log WHERE id <= (SELECT max(id) FROM log) - ?", MOST_ROWS);
    this.rows("DELETE FROM log_days WHERE day < ?", Math.floor((now + SGT) / DAY) - LOG_DAYS);
    const [{ first }] = this.rows<{ first: number | null }>("SELECT min(at) AS first FROM log");
    this.armed = first !== null;
    if (first !== null) await this.storage.setAlarm(Math.max(now + 3600_000, first + LOG_DAYS * DAY + 1000));
  }

  /** People whose name or handle has these words in it. */
  private find(name: string) {
    const part = name.replace(/^@/, "").toLowerCase();
    return this.rows<{ id: number }>("SELECT id FROM people WHERE instr(lower(name), ?1) OR instr(lower(coalesce(handle, '')), ?1) LIMIT 20", part).map((p) => p.id);
  }

  read(f: Filter): { entries: Entry[]; total: number; bad: number; lost: number } {
    const now = Date.now();
    const where = ["l.at >= ?"];
    const values: (string | number)[] = [Math.max(f.since ?? 0, now - LOG_DAYS * DAY)];
    const add = (text: string, ...more: (string | number)[]) => {
      where.push(text);
      values.push(...more);
    };
    if (f.person !== undefined) {
      const ids = typeof f.person === "number" ? [f.person] : /^\d+$/.test(f.person) ? [Number(f.person)] : this.find(f.person);
      add(`l.person IN (${ids.map(() => "?").join(", ")})`, ...ids);
    }
    if (f.until !== undefined) add("l.at <= ?", f.until);
    if (f.action) add("instr(lower(l.action), ?)", f.action.toLowerCase());
    if (f.kind) add("l.kind = ?", f.kind);
    if (f.request) add("l.request = ?", f.request.toLowerCase());
    const broke = `(l.outcome IS NULL AND l.at < ${now - UNFINISHED})`;
    if (f.bad) add(`(l.bad = 1 OR ${broke})`);
    const from = `FROM log l LEFT JOIN people p ON p.id = l.person WHERE ${where.join(" AND ")}`;
    const [{ total, bad }] = this.rows<{ total: number; bad: number }>(`SELECT count(*) AS total, coalesce(sum(l.bad = 1 OR ${broke}), 0) AS bad ${from}`, ...values);
    const entries = this.rows<Entry>(
      `SELECT l.id, l.request, l.at, l.person, p.name, p.handle, l.kind, l.action, l.args, l.ms, l.error, l.upstream,
         coalesce(l.outcome, CASE WHEN ${broke} THEN 'broke off' ELSE 'still running' END) AS outcome
       ${from} AND l.id < ? ORDER BY l.id DESC LIMIT ?`,
      ...values, f.before ?? Number.MAX_SAFE_INTEGER, f.limit,
    );
    const [{ lost }] = this.rows<{ lost: number }>("SELECT coalesce(sum(lost), 0) AS lost FROM log_days");
    return { entries, total, bad, lost };
  }
}

/** 2026-12-27 23:43:05, in Singapore. */
export const sgStamp = (ms: number) => new Date(ms + SGT).toISOString().slice(0, 19).replace("T", " ");
