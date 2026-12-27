// Tries every tool of the connector that is online, on the real feeds: node check.mjs [tool]
// It reads the bot token from .env to prove who asks, and prints no key.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const TRIES = {
  next_bus: { stop_code: "09048" },
  find_bus_stops: { text: "Orchard" },
  bus_info: { from_stop: "09048", to_stop: "03509" },
  train_status: [{ station: "Orchard" }, { line: "Circle Line" }, {}],
  nearby_transport: [
    { station: "Bayfront", kinds: ["car_parks", "taxis", "taxi_stands", "bicycle_parking"] },
    { kinds: ["road_incidents", "floods"] },
  ],
  my_location: {}, // nobody asks, so nobody's location: this only shows that it answers
  stop_live_location: {},
  compute_routes: { origin: { address: "Orchard MRT Station" }, destination: { address: "Marina Bay Sands" }, travelMode: "TRANSIT" },
};
const keys = parseEnv(readFileSync(new URL(".env", import.meta.url), "utf8"));
const token = (keys.TELEGRAM_BOT_TOKEN ?? "").trim();
const hidden = [...Object.values(keys).map((k) => k.trim()).filter(Boolean)];
const clean = (text) => hidden.reduce((t, k) => t.replaceAll(k, "[hidden]"), String(text));
const telegram = async (method) => (await fetch(`https://api.telegram.org/bot${token}/${method}`, { signal: AbortSignal.timeout(10_000) })).json();

try {
  const { url } = (await telegram("getWebhookInfo")).result;
  const secret = createHash("sha256").update(`webhook:${token}`).digest("hex").slice(0, 48); // as in src/bot.ts
  const only = process.argv[2];
  if (only && !TRIES[only]) throw new Error(`No such tool here. There are ${Object.keys(TRIES).join(", ")}.`);
  let bad = 0;
  for (const [tool, args] of Object.entries(TRIES)) {
    if (only && tool !== only) continue;
    for (const a of [args].flat()) {
      const from = Date.now();
      const res = await fetch(url, {
        method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
        body: JSON.stringify({ setup: true, try: tool, args: a }), signal: AbortSignal.timeout(40_000),
      });
      const { text, problem } = res.ok ? await res.json() : { problem: `the connector answered ${res.status}` };
      if (problem) bad++;
      const lines = clean(text ?? problem).split("\n");
      console.log(`${problem ? "NO " : "ok "} ${tool} ${JSON.stringify(a)} (${Date.now() - from} ms)\n${lines.slice(0, only ? 400 : 6).map((l) => `     ${l}`).join("\n")}`);
    }
  }
  if (bad) process.exitCode = 1;
} catch (e) {
  console.error(clean(e instanceof Error ? e.message : e));
  process.exitCode = 1;
}
