// Runs setup.mjs with a stand-in for Wrangler and for the internet, and checks that no key ever shows.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";

const NPX = `#!/usr/bin/env node
const fs = require("fs"), args = process.argv.slice(4), input = args[0] === "secret" ? fs.readFileSync(0, "utf8") : "";
fs.appendFileSync(process.env.LOG, JSON.stringify({ args, input }) + "\\n");
if (process.env.FAIL === args[0]) { console.log("sorry: " + input); process.exit(1); }
if (args[0] === "deploy") console.log("Deployed\\n  https://sg-connector.sample.workers.dev\\n");`;
const NET = `import fs from "node:fs"; import { createHash } from "node:crypto";
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body), json = (b, status = 200) => new Response(JSON.stringify(b), { status });
  fs.appendFileSync(process.env.LOG, JSON.stringify({ url, body }) + "\\n");
  if (url.endsWith("/telegram")) {
    const right = createHash("sha256").update("webhook:1:sample-bot").digest("hex").slice(0, 48);
    return init.headers["x-telegram-bot-api-secret-token"] === right ? json({ owner: !!process.env.OWNED }) : json({}, 404);
  }
  if (!url.includes("/bot1:sample-bot/")) return json({ ok: false, description: "Unauthorized" }, 401);
  return json({ ok: true, result: { username: "sample_bot", url: "https://sg-connector.sample.workers.dev/telegram" } });
};`;

function run(dotenv, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "setup-"));
  copyFileSync(new URL("../setup.mjs", import.meta.url), join(dir, "setup.mjs"));
  if (dotenv !== null) writeFileSync(join(dir, ".env"), dotenv);
  writeFileSync(join(dir, "npx"), NPX, { mode: 0o755 });
  writeFileSync(join(dir, "npm"), `#!/usr/bin/env node\nrequire("fs").appendFileSync(process.env.LOG, JSON.stringify({ npm: process.argv.slice(2) }) + "\\n");`, { mode: 0o755 });
  writeFileSync(join(dir, "net.mjs"), NET);
  writeFileSync(join(dir, "log"), "");
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(join(dir, "net.mjs")).href, "setup.mjs", "--show-link"], {
    cwd: dir, encoding: "utf8", env: { ...process.env, PATH: dir + delimiter + process.env.PATH, LOG: join(dir, "log"), ...extra },
  });
  const log = readFileSync(join(dir, "log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { code: r.status, out: r.stdout + r.stderr, log };
}
const FULL = `# comment\nTELEGRAM_BOT_TOKEN=1:sample-bot\nLTA_ACCOUNT_KEY="sample-lta=="\nGOOGLE_MAPS_API_KEY= sample-maps \n`;
const noKeys = (text) => assert.doesNotMatch(text, /sample-(bot|lta|maps)/);

test("with every key: deploys, adds the keys, connects the bot and shows the owner link once", () => {
  const { code, out, log } = run(FULL);
  assert.equal(code, 0, out);
  noKeys(out);
  noKeys(JSON.stringify(log.map((l) => l.args ?? [])));
  assert.deepEqual(JSON.parse(log.find((l) => l.args?.[1] === "bulk").input), { TELEGRAM_BOT_TOKEN: "1:sample-bot", LTA_ACCOUNT_KEY: "sample-lta==", GOOGLE_MAPS_API_KEY: "sample-maps" });
  const hook = log.find((l) => l.url?.endsWith("/setWebhook")).body;
  assert.equal(hook.url, "https://sg-connector.sample.workers.dev/telegram");
  assert.match(hook.secret_token, /^[0-9a-f]{48}$/);
  assert.ok(!out.includes(hook.secret_token));
  assert.match(out, /https:\/\/t\.me\/sample_bot\?start=[0-9a-f]{48}/);
  assert.doesNotMatch(run(FULL, { OWNED: "1" }).out, /start=/);
});
test("blank or missing keys: still goes online, and names what is missing", () => {
  const some = run("TELEGRAM_BOT_TOKEN=1:sample-bot\nLTA_ACCOUNT_KEY=\nGOOGLE_MAPS_API_KEY=\n");
  assert.equal(some.code, 0, some.out);
  assert.match(some.out, /Still blank in \.env: LTA_ACCOUNT_KEY \(LTA key\), GOOGLE_MAPS_API_KEY/);
  const nothing = run(null);
  assert.equal(nothing.code, 0, nothing.out);
  assert.deepEqual(nothing.log.map((l) => l.args ?? l.npm[0]), ["install", ["deploy"]]);
});
test("when something fails it stops, and still shows no key", () => {
  for (const r of [run(FULL, { FAIL: "secret" }), run(FULL, { FAIL: "deploy" }), run(FULL.replace("1:sample-bot", "2:sample-bot"))]) {
    assert.equal(r.code, 1);
    assert.match(r.out, /Stopped/);
    noKeys(r.out);
  }
});
