// Runs the built Worker in Cloudflare's own runtime. LTA, Google and Telegram are replaced by SAMPLE DATA
// shaped like their documented answers: no real key, person or arrival is used here.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { convertV4MiniflareOptions, Miniflare, Response as MfResponse } from "miniflare";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const ORIGIN = "https://sg-connector.example.workers.dev";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const CLAUDE = "https://claude.example/oauth/client.json"; // stands in for Claude's published identity
const KEYS = { LTA_ACCOUNT_KEY: "sample-lta", TELEGRAM_BOT_TOKEN: "1:sample-bot", GOOGLE_MAPS_API_KEY: "sample-maps" };
const derive = (use) => createHash("sha256").update(`${use}:${KEYS.TELEGRAM_BOT_TOKEN}`).digest("hex").slice(0, 48);

const lta = []; // calls to LTA
const google = []; // calls to Google
const sent = []; // what the bot sent
let ltaMode = "ok";

const bus = (min, over = {}) => ({
  OriginCode: "10009", DestinationCode: "10009",
  EstimatedArrival: new Date(Date.now() + min * 60_000 + 20_000 + 8 * 3600_000).toISOString().slice(0, 19) + "+08:00",
  Monitored: 1, Latitude: "1.3040", Longitude: "103.8318", VisitNumber: "1", Load: "SEA", Feature: "WAB", Type: "DD", ...over,
});
const none = { OriginCode: "", DestinationCode: "", EstimatedArrival: "", Monitored: 0, Latitude: "", Longitude: "", VisitNumber: "", Load: "", Feature: "", Type: "" };
const STOPS = 5203; // about as many as Singapore has

function fakeLta(url, request) {
  lta.push({ url: url.pathname + url.search, key: request.headers.get("AccountKey") });
  if (ltaMode === "badkey") return new MfResponse("<html>Unauthorized</html>", { status: 401 });
  if (ltaMode === "down") return new MfResponse("oops", { status: 500 });
  if (ltaMode === "html") return new MfResponse("<html>maintenance</html>");
  if (url.pathname.endsWith("/v3/BusArrival")) {
    const stop = url.searchParams.get("BusStopCode");
    const only = url.searchParams.get("ServiceNo");
    const all = stop !== "09048" ? [] : [
      { ServiceNo: "36", Operator: "TTS", NextBus: bus(10), NextBus2: bus(30, { Monitored: 0, Load: "SDA" }), NextBus3: none },
      { ServiceNo: "7", Operator: "SMRT", NextBus: bus(-3), NextBus2: none, NextBus3: none },
    ];
    return MfResponse.json({ BusStopCode: stop, Services: all.filter((s) => !only || s.ServiceNo === only) });
  }
  const skip = Number(url.searchParams.get("$skip"));
  const value = [];
  for (let i = skip; i < Math.min(skip + 500, STOPS); i++) {
    value.push(
      i === STOPS - 1 ? { BusStopCode: "09048", RoadName: "St. Andrew's Ave Nth", Description: "Aft Orchard Fire Stn", Latitude: 1.3040, Longitude: 103.8318 }
      : i === 7 ? { BusStopCode: "03509", RoadName: "Bayfront Ave", Description: "Bayfront Stn - Sands", Latitude: 1.2839, Longitude: 103.8591 }
      : { BusStopCode: String(50000 + i), RoadName: "Sample Rd", Description: `Blk ${i}`, Latitude: 1.4 + i / 1e6, Longitude: 103.9 },
    );
  }
  return MfResponse.json({ value });
}

async function fakeGoogle(request) {
  const body = await request.json();
  google.push({ body, key: request.headers.get("x-goog-api-key") });
  const result = body.method === "tools/list"
    ? { tools: [{ name: "compute_routes", description: "sample", inputSchema: { type: "object", properties: {} } }] }
    : { content: [{ type: "text", text: "sample route: 5 min walk" }] };
  // Google may answer as a stream, so the test does too
  return new MfResponse(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

const start = (bindings) => new Miniflare(convertV4MiniflareOptions({
  modules: true, scriptPath: "dist/index.js", compatibilityDate: "2026-12-01", compatibilityFlags: ["global_fetch_strictly_public"],
  durableObjects: { STORE: { className: "Store", useSQLite: true } }, bindings,
  ratelimits: { SIGN_IN_LIMIT: { namespace_id: "7183", simple: { limit: 20, period: 60 } } },
  async outboundService(request) {
    const url = new URL(request.url);
    if (url.host === "datamall2.mytransport.sg") return fakeLta(url, request);
    if (url.host === "mapstools.googleapis.com") return fakeGoogle(request);
    if (url.host === "api.telegram.org") {
      assert.ok(url.pathname.startsWith(`/bot${KEYS.TELEGRAM_BOT_TOKEN}/`));
      sent.push({ method: url.pathname.split("/").pop(), ...(await request.json()) });
      return MfResponse.json({ ok: true, result: {} });
    }
    if (request.url === CLAUDE) {
      return MfResponse.json({ client_id: CLAUDE, client_name: "Claude", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
    }
    return new MfResponse("blocked in tests", { status: 502 });
  },
}));

let mf;
let ip = 1; // a new address per call, so the limit on tries is only hit by its own test
const send = (path, init = {}) => mf.dispatchFetch(ORIGIN + path, { redirect: "manual", ...init, headers: { "cf-connecting-ip": `10.0.0.${ip++}`, ...init.headers } });
before(() => { mf = start(KEYS); });
after(() => mf.dispose());

// ---- people writing to the bot

const OWNER = { id: 100, first_name: "Owner", username: "owner_sample" };
const PRIYA = { id: 200, first_name: "Priya", username: "priya_sample" };
const NOHANDLE = { id: 300, first_name: "Sam\u202e", last_name: "Tan" };
const hook = (update, secret = derive("webhook")) => send("/telegram", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(update) });
async function writes(from, text, chat = { id: from.id, type: "private" }) {
  const n = sent.length;
  const res = await hook({ update_id: 1, message: { message_id: 1, from, chat, text } });
  assert.equal(res.status, 200, await res.text());
  return sent.slice(n);
}
async function taps(from, data) {
  const n = sent.length;
  const res = await hook({ update_id: 2, callback_query: { id: "q", from, data, message: { message_id: 9, chat: { id: from.id, type: "private" } } } });
  assert.equal(res.status, 200, await res.text());
  return sent.slice(n);
}
const codeIn = (messages) => messages.map((m) => /type this code: (\S+)/.exec(m.text ?? "")?.[1]).find(Boolean);

// ---- Claude connecting

const b64 = (b) => b.toString("base64url");
async function openPage(clientId = CLAUDE) {
  const verifier = b64(randomBytes(32));
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: CALLBACK, state: "s1", scope: "transport:read offline_access", resource: `${ORIGIN}/mcp`, code_challenge_method: "S256", code_challenge: b64(createHash("sha256").update(verifier).digest()) });
  const res = await send(`/authorize?${q}`);
  const html = await res.text();
  return { res, html, verifier, clientId, handle: html.match(/name="handle" value="([^"]+)"/)?.[1], cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] };
}
const submit = (page, fields) => send("/authorize", { method: "POST", headers: { cookie: page.cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ handle: page.handle, decision: "approve", ...fields }).toString() });
const token = (params) => send("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString() });
async function signIn(code, clientId = CLAUDE) {
  const page = await openPage(clientId);
  assert.equal(page.res.status, 200, page.html);
  const back = await submit(page, { code });
  assert.equal(back.status, 302, await back.clone().text());
  const to = new URL(back.headers.get("location"));
  assert.equal(to.origin + to.pathname, CALLBACK);
  const res = await token({ grant_type: "authorization_code", code: to.searchParams.get("code"), client_id: clientId, redirect_uri: CALLBACK, code_verifier: page.verifier, resource: `${ORIGIN}/mcp` });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}
async function connect(access) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
    fetch: (u, init) => mf.dispatchFetch(String(u), init), requestInit: { headers: { Authorization: `Bearer ${access}` } },
  }));
  return client;
}
const call = (client, name, args) => client.callTool({ name, arguments: args });
const rpc = (access, method, params = {}) => send("/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${access}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });

let owner, priya, priyaTokens;

test("nobody gets in without signing in", async () => {
  assert.equal((await send("/mcp", { method: "POST", body: "{}" })).status, 401);
  const bad = await rpc("made:up:token", "tools/list");
  assert.equal(bad.status, 401);
  assert.match(bad.headers.get("www-authenticate"), /resource_metadata="https:\/\/sg-connector\.example\.workers\.dev\/\.well-known\/oauth-protected-resource\/mcp"/);
  const as = await (await send("/.well-known/oauth-authorization-server")).json();
  assert.equal(as.client_id_metadata_document_supported, true);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.equal(lta.length + google.length, 0);
});

test("only Telegram can reach the bot's address", async () => {
  assert.equal((await hook({ message: { from: OWNER, chat: { id: 100, type: "private" }, text: "/start" } }, "wrong")).status, 404);
  assert.equal((await hook({ setup: true }, "")).status, 404);
  assert.equal((await send("/telegram")).status, 404);
  assert.equal(sent.length, 0);
});

test("a stranger who finds the bot first can't become its owner", async () => {
  assert.match((await writes(PRIYA, "/start"))[0].text, /no owner yet/);
  assert.match((await writes(PRIYA, `/start ${"0".repeat(48)}`))[0].text, /no owner yet/);
  assert.match((await taps(PRIYA, "ask")).at(-1).text, /no owner yet/);
  assert.deepEqual(await (await hook({ setup: true })).json(), { owner: false, keys: { lta: true, maps: true } });
  const hello = await writes(OWNER, `/start ${derive("owner")}`);
  assert.match(hello[0].text, /yours now/);
  owner = await connect((await signIn(codeIn(hello))).access_token);
  assert.match((await writes(PRIYA, `/start ${derive("owner")}`))[0].text, /already has an owner/);
});

test("a friend asks, waits, and gets in only when the owner says so", async () => {
  const about = (await writes(PRIYA, "/start"))[0];
  assert.match(about.text, /Owner can see: your Telegram name, handle and ID, which tools you use and when\. What you search for is not recorded/);
  assert.equal(about.reply_markup.inline_keyboard[0][0].callback_data, "ask");
  const asked = await taps(PRIYA, "ask");
  const request = asked.find((m) => m.chat_id === OWNER.id);
  assert.match(request.text, /Priya \(@priya_sample\)\nTelegram ID 200/);
  assert.equal(codeIn(asked), undefined);
  assert.equal((await taps(PRIYA, "ask")).filter((m) => m.chat_id === OWNER.id).length, 0, "asking twice does not write to the owner twice");
  assert.equal(codeIn(await writes(PRIYA, "/code")), undefined, "no code while waiting");

  for (const data of ["in:200", "maps:200", "out:100", "show:100"]) await taps(PRIYA, data); // a friend can't press the owner's buttons
  assert.equal(codeIn(await writes(PRIYA, "/code")), undefined);

  const yes = await taps(OWNER, "in:200");
  const theirs = yes.find((m) => m.chat_id === PRIYA.id);
  assert.match(theirs.text, /You're in/);
  priyaTokens = await signIn(codeIn(yes));
  priya = await connect(priyaTokens.access_token);
});

test("codes work once, only the newest, and not when wrong", async () => {
  const first = codeIn(await writes(PRIYA, "/code"));
  const second = codeIn(await writes(PRIYA, "/code"));
  const page = await openPage();
  assert.match(page.html, /Access goes to <strong>claude\.ai</);
  for (const code of ["", "wrong", first]) assert.equal((await submit(page, { code })).status, 403);
  assert.equal((await submit(page, { code: second.toLowerCase().replace("-", " ") })).status, 302, "typed loosely is fine");
  assert.equal((await submit(await openPage(), { code: second })).status, 403, "used");
  assert.equal((await submit({ ...(await openPage()), cookie: "" }, { code: codeIn(await writes(PRIYA, "/code")) })).status, 400, "another browser");
  assert.match((await submit(await openPage(), { decision: "deny" })).headers.get("location"), /error=access_denied/);
});

test("only Claude's address can register or receive access", async () => {
  const reg = (uris) => send("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: uris, token_endpoint_auth_method: "none" }) });
  assert.equal((await reg([CALLBACK, "https://evil.example/cb"])).status, 400);
  const ok = await reg([CALLBACK]);
  assert.equal(ok.status, 201);
  assert.ok((await signIn(codeIn(await writes(OWNER, "/code")), (await ok.json()).client_id)).access_token);
});

test("bus times, advice and stop search", async () => {
  const r = await call(priya, "next_bus", { stop_code: "09048", service: "36", walk_minutes: 5 });
  assert.match(r.content[0].text, /^No rush: the 36 comes in 10 minutes, so leave in 4 minutes\. The one after comes in 30 minutes\. At least one/);
  assert.equal(r.structuredContent.advice.verdict, "no_rush");
  assert.deepEqual(lta.at(-1), { url: "/ltaodataservice/v3/BusArrival?BusStopCode=09048&ServiceNo=36", key: KEYS.LTA_ACCOUNT_KEY });
  const all = (await call(priya, "next_bus", { stop_code: "09048" })).structuredContent.services;
  assert.deepEqual(all.map((s) => [s.service, s.arrivals.length]), [["7", 0], ["36", 2]], "a bus that left 3 minutes ago is dropped");
  assert.match((await call(priya, "next_bus", { stop_code: "09048", service: "999" })).content[0].text, /Aft Orchard Fire Stn.*may not stop there/);
  assert.match((await call(priya, "next_bus", { stop_code: "99999" })).content[0].text, /no stop numbered 99999/);

  const top = async (args) => (await call(priya, "find_bus_stops", args)).structuredContent.stops[0];
  assert.equal((await top({ text: "after Orchard fire station" })).code, "09048");
  assert.equal((await top({ text: "street andrews avenue north" })).code, "09048");
  assert.equal((await top({ text: "Bayfront" })).code, "03509");
  assert.equal((await top({ text: "Blk 12" })).name, "Blk 12", "whole words come first");
  const near = await top({ latitude: 1.3041, longitude: 103.8318 });
  assert.deepEqual([near.code, near.metres], ["09048", 11]);
  assert.equal(await top({ text: "x".repeat(80) }), undefined);
  assert.equal(await top({ text: "100% _ ' OR 1=1" }), undefined);
  assert.equal(lta.filter((c) => c.url.includes("/BusStops")).length, 12, "the stop list is fetched once and kept");

  for (const [name, args] of [["find_bus_stops", {}], ["next_bus", { stop_code: "12&x" }], ["next_bus", { stop_code: "09048", service: "1&2" }], ["next_bus", { stop_code: "09048", walk_minutes: "5" }]]) {
    assert.equal((await call(priya, name, args)).isError, true, JSON.stringify(args));
  }
  for (const [mode, words] of [["badkey", /key may be wrong/], ["down", /error \(500\)/], ["html", /could not be read/]]) {
    ltaMode = mode;
    const bad = await call(priya, "next_bus", { stop_code: "09048" });
    assert.match(bad.content[0].text, words);
    assert.ok(!JSON.stringify(bad).includes(KEYS.LTA_ACCOUNT_KEY));
  }
  ltaMode = "ok";
});

test("friends have Google Maps from the start, until the owner turns it off", async () => {
  const names = async (c) => (await c.listTools()).tools.map((t) => t.name);
  assert.deepEqual(await names(owner), ["next_bus", "find_bus_stops", "compute_routes"]);
  assert.deepEqual(await names(priya), ["next_bus", "find_bus_stops", "compute_routes"]);
  const args = { origin: { address: "Secret Place" }, destination: { address: "Bayfront" } };
  assert.match((await call(owner, "compute_routes", args)).content[0].text, /sample route/);
  assert.deepEqual(google.at(-1).body.params, { name: "compute_routes", arguments: args });
  assert.equal(google.at(-1).key, KEYS.GOOGLE_MAPS_API_KEY);
  await taps(OWNER, "maps:200"); // off
  assert.deepEqual(await names(priya), ["next_bus", "find_bus_stops"]);
  const n = google.length;
  assert.match((await call(priya, "compute_routes", args)).content[0].text, /not turned on for you/);
  await assert.rejects(call(owner, "made_up_tool", {}), /no such tool/);
  assert.equal(google.length, n, "neither reached Google");
  await taps(OWNER, "maps:200"); // on again
  assert.equal((await call(priya, "compute_routes", args)).isError, undefined);
  for (let i = 0; i < 19; i++) await call(priya, "compute_routes", args);
  assert.match((await call(priya, "compute_routes", args)).content[0].text, /today's limit for Google Maps/);
  assert.ok(sent.some((m) => m.chat_id === OWNER.id && /Priya \(@priya_sample\) has reached today's limit/.test(m.text)));
});

test("the owner sees who used what, and never what they searched for", async () => {
  const lines = (await writes(OWNER, "/usage"))[0].text;
  assert.match(lines, /Priya \(@priya_sample\): \d+ today, \d+ in 7 days, 20 of them Maps/);
  await writes({ ...PRIYA, username: "new_handle" }, "/usage");
  const card = (await taps(OWNER, "show:200")).find((m) => m.method === "sendMessage");
  assert.match(card.text, /@new_handle\)\nTelegram ID 200/, "same person after a handle change");
  assert.match(card.text, /bus times: \d+ today/);
  assert.match(card.text, /Maps: compute_routes: 20 today/);
  assert.equal(card.reply_markup.inline_keyboard[1][0].url, "https://t.me/new_handle");
  const store = await mf.getDurableObjectNamespace("STORE");
  const [calls] = await store.getByName("main").run([["SELECT DISTINCT person, tool, kind FROM calls"]]);
  assert.ok(!/Secret Place|09048|Bayfront/.test(JSON.stringify(calls.rows)));
});

test("a daily limit stops a friend, not the owner", async () => {
  const store = (await mf.getDurableObjectNamespace("STORE")).getByName("main");
  await store.run([["WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) INSERT INTO calls SELECT 200, ?, 'next_bus', 'bus' FROM n", Date.now()]]);
  const n = lta.length;
  assert.match((await call(priya, "next_bus", { stop_code: "09048" })).content[0].text, /used today's 300 requests/);
  assert.equal(lta.length, n);
  assert.equal((await call(owner, "next_bus", { stop_code: "09048" })).isError, undefined);
  await store.run([["DELETE FROM calls WHERE person = 200"]]);
});

test("a removed friend is out at once and stays out", async () => {
  assert.equal((await rpc(priyaTokens.access_token, "tools/list")).status, 200);
  const spare = codeIn(await writes(PRIYA, "/code"));
  assert.ok((await taps(OWNER, "out:200")).some((m) => m.chat_id === 200 && /has ended/.test(m.text)));
  assert.equal((await rpc(priyaTokens.access_token, "tools/list")).status, 401);
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: priyaTokens.refresh_token, client_id: CLAUDE })).status, 400);
  assert.equal((await submit(await openPage(), { code: spare })).status, 403);
  assert.equal(codeIn(await writes(PRIYA, "/code")), undefined);
  assert.equal((await taps(PRIYA, "ask")).filter((m) => m.chat_id === OWNER.id).length, 0, "can't ask again the same day");
});

test("no handle, groups, /tell and /leave", async () => {
  assert.equal((await writes(NOHANDLE, "/start", { id: -5, type: "group" })).length, 0);
  assert.match((await taps(NOHANDLE, "ask")).find((m) => m.chat_id === 100).text, /^Sam Tan \(no handle\)\nTelegram ID 300/, "odd characters are taken out of names");
  await taps(OWNER, "in:300");
  assert.ok((await writes(OWNER, "/tell 300 please slow down")).some((m) => m.chat_id === 300 && m.text === "Owner says: please slow down"));
  assert.ok(!(await writes(NOHANDLE, "/tell 100 hi")).some((m) => m.chat_id === 100));
  assert.match((await writes(NOHANDLE, "/leave"))[0].text, /deleted/);
  const store = (await mf.getDurableObjectNamespace("STORE")).getByName("main");
  assert.equal((await store.run([["SELECT * FROM people WHERE id = 300"]]))[0].rows.length, 0);
});

test("tokens renew, and too many tries are stopped", async () => {
  const t = await signIn(codeIn(await writes(OWNER, "/code")));
  const again = await token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: CLAUDE });
  assert.equal((await rpc((await again.json()).access_token, "ping")).status, 200);
  let last;
  for (let i = 0; i < 24; i++) last = await send("/authorize", { headers: { "cf-connecting-ip": "10.9.9.9" } });
  assert.equal(last.status, 429);
});

test("with keys missing it refuses, or says plainly what is missing", async () => {
  const keep = mf;
  try {
    mf = start({});
    assert.equal((await rpc("x", "tools/list")).status, 401);
    assert.equal((await hook({ setup: true })).status, 404);
    assert.equal((await submit(await openPage(), { code: "ABCDE-FGHJK" })).status, 403);
    await mf.dispose();
    mf = start({ TELEGRAM_BOT_TOKEN: KEYS.TELEGRAM_BOT_TOKEN, GOOGLE_MAPS_API_KEY: KEYS.GOOGLE_MAPS_API_KEY });
    const client = await connect((await signIn(codeIn(await writes(OWNER, `/start ${derive("owner")}`)))).access_token);
    assert.match((await call(client, "next_bus", { stop_code: "09048" })).content[0].text, /LTA key has not been added/);
    assert.match((await call(client, "compute_routes", {})).content[0].text, /sample route/);
  } finally {
    await mf.dispose();
    mf = keep;
  }
});
