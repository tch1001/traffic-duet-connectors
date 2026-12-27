// Puts the connector online and connects your bot. Fill in .env, then run:  node setup.mjs
// It is safe to run again, for example after adding another key. It never prints a key.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const KEYS = { TELEGRAM_BOT_TOKEN: "Telegram bot token", LTA_ACCOUNT_KEY: "LTA key", GOOGLE_MAPS_API_KEY: "Google Maps key" };
const file = join(here, ".env");
const env = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
const keys = Object.fromEntries(Object.keys(KEYS).map((k) => [k, (env[k] ?? "").trim()]).filter(([, v]) => v));
const token = keys.TELEGRAM_BOT_TOKEN;

const derive = (use) => createHash("sha256").update(`${use}:${token}`).digest("hex").slice(0, 48); // as in src/bot.ts
const hidden = [...Object.values(keys), ...(token ? [derive("webhook"), derive("owner")] : [])];
const scrub = (text) => hidden.reduce((t, k) => t.replaceAll(k, "[hidden]"), String(text));
const stop = (text) => {
  console.error(`Stopped: ${scrub(text)}`);
  process.exit(1);
};
process.on("uncaughtException", (e) => stop(e.message));

/** Run Wrangler, or npm. Anything secret goes in through its input, never on the command line. */
const wrangler = (args, input) => run("npx", ["--yes", "wrangler@4.177.0", ...args], input);
function run(command, args, input = "") {
  return new Promise((done, failed) => {
    const child = spawn(command, args, {
      cwd: here,
      env: { ...process.env, WRANGLER_HIDE_BANNER: "true", WRANGLER_SEND_METRICS: "false", CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", failed);
    child.on("close", (code) => (code === 0 ? done(out) : failed(new Error(`${command} ${args.join(" ")} did not work.\n${out}`))));
    child.stdin.on("error", () => {}); // it may close its input early
    child.stdin.end(input);
  });
}

async function telegram(method, body = {}) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => stop("Telegram could not be reached."));
  const answer = await res.json().catch(() => ({}));
  if (!answer.ok) stop(`Telegram refused ${method}: ${answer.description ?? res.status}. Check the bot token in .env.`);
  return answer.result;
}

if (parseInt(process.versions.node) < 22) stop("Node 22 or newer is needed.");
const bot = token && (await telegram("getMe")); // a wrong token stops here, before anything changes

if (!existsSync(join(here, "node_modules/@cloudflare/workers-oauth-provider"))) {
  console.log("Fetching the one library it uses...");
  await run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"]);
}
console.log("Putting the connector online...");
const url = /https:\/\/[a-z0-9.-]+\.workers\.dev/.exec(await wrangler(["deploy"]))?.[0];
if (!url) stop("The deploy worked, but it showed no workers.dev address.");
console.log(`Online at ${url}`);

if (hidden.length) {
  await wrangler(["secret", "bulk"], JSON.stringify(keys));
  for (const k of Object.keys(keys)) console.log(`Added: ${KEYS[k]}`);
}

if (token) {
  // Ask the connector itself how far things are. A new secret can take a moment to reach it.
  const knock = (secret) =>
    fetch(`${url}/telegram`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
      body: JSON.stringify({ setup: true }),
    }).catch(() => ({ status: 0 }));
  let answer;
  for (let i = 0; i < 20 && answer?.status !== 200; i++) {
    if (i) await new Promise((r) => setTimeout(r, 3000));
    answer = await knock(derive("webhook"));
  }
  if (answer.status !== 200) stop("The connector is online but does not answer yet. Run this again in a few minutes.");
  if ((await knock("wrong")).status !== 404) stop("The connector answered someone without the right secret. Do not use it.");
  const state = await answer.json();

  await telegram("setWebhook", { url: `${url}/telegram`, secret_token: derive("webhook"), allowed_updates: ["message", "edited_message", "callback_query"] });
  await telegram("setMyCommands", {
    commands: [
      { command: "start", description: "What this is, and getting in" },
      { command: "code", description: "Connect Claude" },
      { command: "location", description: "Share where you are with your Claude, or stop" },
      { command: "help", description: "What you can ask Claude" },
      { command: "usage", description: "What was used" },
      { command: "leave", description: "End your access and delete your data" },
    ],
  });
  if ((await telegram("getWebhookInfo")).url !== `${url}/telegram`) stop("Telegram did not keep the bot's address. Run this again.");
  console.log(`The bot is connected: @${bot.username}`);

  if (state.owner) console.log("It already has its owner.");
  else {
    // Only this link makes someone the owner, and only once. It is as good as a password until then.
    const link = `https://t.me/${bot.username}?start=${derive("owner")}`;
    const opened =
      process.platform === "darwin" &&
      !process.argv.includes("--show-link") &&
      (await new Promise((r) => execFile("open", [link], (e) => r(!e))));
    console.log(
      opened
        ? "Your owner link is open on this Mac: press Start in Telegram to make the bot yours. Until then nobody can use it.\nTo see the link instead, run: node setup.mjs --show-link"
        : `Open this link yourself and press Start to make the bot yours. Don't share it:\n${link}`,
    );
  }
}
const missing = Object.keys(KEYS).filter((k) => !keys[k]);
if (missing.length) console.log(`Still blank in .env: ${missing.map((k) => `${k} (${KEYS[k]})`).join(", ")}. Fill it in and run this again.`);
