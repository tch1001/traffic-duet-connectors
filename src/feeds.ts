// LTA's other feeds, asked for from inside the database, where there is processor time to read them. Each answer is kept in
// memory for about as long as LTA takes to renew it, so that many questions cost one request.
import { askLta, type Lta, unreadable } from "./bus";
import type { Trace } from "./log";

const PAGE = 500;

export class Feeds {
  private kept = new Map<string, { until: number; value: Promise<any> }>();
  constructor(private key: () => string | undefined) {}

  /** What LTA has under "value". */
  get(path: string, seconds: number, trace: Trace): Promise<any> {
    return this.keep(path, seconds, () => this.ask(path, trace));
  }
  /** Every page of a list. LTA sends 500 rows at a time. */
  all(name: string, seconds: number, trace: Trace, most = 20): Promise<any[]> {
    return this.keep(name, seconds, async () => {
      const rows: any[] = [];
      for (let page = 0; page < most; page += 3) {
        const got = await Promise.all([0, 1, 2].map((i) => this.ask(`/${name}?$skip=${(page + i) * PAGE}`, trace)));
        for (const part of got) rows.push(...part);
        if (got[2].length < PAGE) break;
      }
      return rows;
    });
  }
  private async ask(path: string, trace: Trace) {
    const lta: Lta = { LTA_ACCOUNT_KEY: this.key(), TRACE: trace };
    const text = await askLta(lta, path);
    try {
      const { value } = JSON.parse(text);
      if (value && typeof value === "object") return value;
    } catch {}
    throw unreadable();
  }
  private keep(name: string, seconds: number, load: () => Promise<any>): Promise<any> {
    const now = Date.now();
    const found = this.kept.get(name);
    if (found && found.until > now) return found.value;
    for (const [old, { until }] of this.kept) if (until <= now) this.kept.delete(old);
    const value = load();
    this.kept.set(name, { until: now + seconds * 1000, value });
    value.catch(() => this.kept.delete(name)); // a failure is not worth keeping
    return value;
  }
}
