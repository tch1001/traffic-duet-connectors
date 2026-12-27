// How new people get in: with the password, or with the invite link. The owner sets both in the bot, and with
// neither set nobody new gets in. This runs in the database, which has the processor time for a slow hash.
import type { Row, Statement } from "./store";

const TRIES = 5; // wrong passwords a day from one person
const TRIES_ALL = 50; // and from everyone together. The invite link still works after that
const MOST_PEOPLE = 50;
const ROUNDS = 100_000;
const DAY = 24 * 3600_000;
const SGT = 8 * 3600_000;
const dayOf = (now: number) => Math.floor((now + SGT) / DAY);

export const DOOR_TABLES = `
  CREATE TABLE IF NOT EXISTS guesses (person INTEGER NOT NULL, day INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (person, day)) WITHOUT ROWID;`;

export type Entered =
  | { result: "in" | "already" | "blocked" | "closed" | "full" }
  | { result: "wrong"; left: number }
  | { result: "locked" }
  | { result: "paused"; first: boolean };
export interface DoorState {
  password: number | null; // since when
  link: string | null; // the code in the invite link
}
interface Kept {
  salt: string;
  hash: string;
  mark: string; // one byte of a quick hash, so that most words can be ruled out without the slow one
}

const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b as ArrayBuffer)].map((x) => x.toString(16).padStart(2, "0")).join("");
const random = (bytes: number) => hex(crypto.getRandomValues(new Uint8Array(bytes)));
const bytes = (text: string) => new TextEncoder().encode(text);
/** Phones like to start with a capital, so capitals make no difference. */
const plain = (password: string) => password.trim().normalize("NFKC").toLowerCase();
const markOf = async (word: string, salt: string) => hex(await crypto.subtle.digest("SHA-256", bytes(`${salt}:${word}`))).slice(0, 2);
async function slow(word: string, salt: string) {
  const key = await crypto.subtle.importKey("raw", bytes(word), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: bytes(salt), iterations: ROUNDS }, key, 256));
}
function same(a: string, b: string) {
  const [x, y] = [bytes(a), bytes(b)];
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y);
}

/** What is wrong with a new password, or null. No spaces or quotes, so that it can be told apart from other words. */
export function badPassword(password: string): string | null {
  const word = plain(password);
  if (word.length < 6) return "Too short: use at least 6 letters or digits.";
  if (word.length > 64) return "Too long: use at most 64.";
  if (!/^[\p{L}\p{N}!#$%&*+\-.?@_~^]+$/u.test(word)) return "Use one word: letters, digits and signs such as - _ . ! but no spaces or quotes.";
  return null;
}

export class Door {
  constructor(
    private rows: (...statement: Statement) => Row[],
    private atOnce: <T>(work: () => T) => T,
  ) {}
  private kept(): (Kept & { at: number }) | null {
    const [found] = this.rows("SELECT value, at FROM meta WHERE key = 'password'");
    return found ? { ...(JSON.parse(String(found.value)) as Kept), at: Number(found.at) } : null;
  }

  state(): DoorState {
    const [link] = this.rows("SELECT value FROM meta WHERE key = 'invite'");
    return { password: this.kept()?.at ?? null, link: link ? String(link.value) : null };
  }

  async setPassword(password: string): Promise<string | null> {
    const problem = badPassword(password);
    if (problem) return problem;
    const word = plain(password);
    const salt = random(16);
    const value = JSON.stringify({ salt, hash: await slow(word, salt), mark: await markOf(word, salt) } satisfies Kept);
    this.atOnce(() => {
      this.rows("INSERT OR REPLACE INTO meta VALUES ('password', ?, ?)", value, Date.now());
      this.rows("DELETE FROM guesses");
      // It may have been typed somewhere before it became the password.
      for (const field of ["args", "error"]) this.rows(`UPDATE log SET ${field} = '[hidden]' WHERE instr(lower(${field}), ?)`, word);
    });
    return null;
  }
  clearPassword() {
    this.rows("DELETE FROM meta WHERE key = 'password'");
  }
  newLink(): string {
    const code = random(20); // 40 letters, which the log always takes out
    this.rows("INSERT OR REPLACE INTO meta VALUES ('invite', ?, ?)", code, Date.now());
    return code;
  }
  clearLink() {
    this.rows("DELETE FROM meta WHERE key = 'invite'");
  }

  /** For the log, which must never hold it. */
  async isPassword(text: string): Promise<boolean> {
    const word = plain(text);
    const kept = word.length >= 6 && word.length <= 64 ? this.kept() : null;
    return !!kept && (await markOf(word, kept.salt)) === kept.mark && same(await slow(word, kept.salt), kept.hash);
  }

  private admit(person: number): Entered {
    const [{ n }] = this.rows("SELECT count(*) AS n FROM people WHERE status = 'in'");
    if (Number(n) >= MOST_PEOPLE) return { result: "full" };
    const [done] = this.rows(
      "UPDATE people SET status = 'in', maps = 1, asked_at = ?2 WHERE id = ?1 AND status IN ('new', 'asked') RETURNING id", person, Date.now(),
    );
    return { result: done ? "in" : "blocked" };
  }
  /** Those who are in, and those who were removed, get no answer about whether a password or link is right. */
  private standing(person: number): Entered | null {
    const [found] = this.rows("SELECT status FROM people WHERE id = ?", person);
    if (found?.status === "in") return { result: "already" };
    if (!found || found.status === "out") return { result: "blocked" };
    return null;
  }

  enterByLink(person: number, code: string): Entered {
    return this.atOnce(() => {
      const no = this.standing(person);
      if (no) return no;
      const { link } = this.state();
      return link && same(link, code) ? this.admit(person) : { result: "closed" };
    });
  }

  async enterByPassword(person: number, guess: string, now = Date.now()): Promise<Entered> {
    const day = dayOf(now);
    const kept = this.kept();
    // Each try is counted before it is checked, so that many at once can't get past the limit.
    const before = this.atOnce((): Entered | null => {
      const no = this.standing(person);
      if (no) return no;
      if (!kept) return { result: "closed" };
      const [{ mine, everyone }] = this.rows("SELECT coalesce(sum(CASE WHEN person = ? THEN n END), 0) AS mine, coalesce(sum(n), 0) AS everyone FROM guesses WHERE day = ?", person, day);
      if (Number(mine) >= TRIES) return { result: "locked" };
      if (Number(everyone) >= TRIES_ALL) {
        const [told] = this.rows("INSERT INTO meta VALUES ('guess_alert', '', ?1) ON CONFLICT DO UPDATE SET at = ?1 WHERE at < ?1 RETURNING at", day);
        return { result: "paused", first: !!told };
      }
      this.rows("INSERT INTO guesses VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET n = n + 1", person, day);
      return null;
    });
    if (before) return before;
    const right = same(await slow(plain(guess).slice(0, 64), kept!.salt), kept!.hash);
    return this.atOnce(() => {
      if (right && this.kept()?.hash === kept!.hash) {
        this.rows("UPDATE guesses SET n = n - 1 WHERE person = ? AND day = ?", person, day);
        return this.standing(person) ?? this.admit(person);
      }
      const [mine] = this.rows("SELECT n FROM guesses WHERE person = ? AND day = ?", person, day);
      return { result: "wrong", left: Math.max(0, TRIES - Number(mine?.n ?? 0)) };
    });
  }

  tidy(now: number): Statement {
    return ["DELETE FROM guesses WHERE day < ?", dayOf(now)];
  }
}
