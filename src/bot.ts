// The Telegram bot: people ask for access here, and the owner lets them in, removes them and sees what they use.
import {
  askAccess, claimOwner, forget, FRIEND_DAILY, getOwner, getPerson, listPeople, newCode, seen, setStatus, toggleMaps, usage,
  type Person, type Usage,
} from "./db";
import type { Env } from "./index";

type Buttons = { text: string; callback_data?: string; url?: string }[][];

async function tg(env: Env, method: string, body: object): Promise<boolean> {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  return res?.ok ?? false; // someone who blocked the bot can't be written to, and that must not stop the rest
}
// Always plain text, so a name can't smuggle in links or formatting.
export const say = (env: Env, chat: number, text: string, buttons?: Buttons) =>
  tg(env, "sendMessage", {
    chat_id: chat,
    text: text.slice(0, 4000),
    link_preview_options: { is_disabled: true },
    ...(buttons && { reply_markup: { inline_keyboard: buttons } }),
  });

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
/** Two secrets made from the bot token, so there is nothing more to set up or lose. setup.mjs makes the same two. */
const derive = async (env: Env, use: "webhook" | "owner") =>
  hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${use}:${env.TELEGRAM_BOT_TOKEN}`))).slice(0, 48);
function same(a: string, b: string) {
  const [x, y] = [a, b].map((s) => new TextEncoder().encode(s));
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y);
}

const clean = (s: unknown) =>
  String(s ?? "").replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").trim().slice(0, 40);
export const label = (p: Person) => `${p.name}${p.handle ? ` (@${p.handle})` : " (no handle)"}`;
const when = (ms: number) =>
  new Date(ms).toLocaleString("en-SG", { timeZone: "Asia/Singapore", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const TOOL_NAMES: Record<string, string> = { next_bus: "bus times", find_bus_stops: "stop searches" };
const total = (rows: Usage[]) => rows.reduce((t, r) => ({ day: t.day + r.day, week: t.week + r.week }), { day: 0, week: 0 });

function usageLines(rows: Usage[]) {
  if (!rows.length) return "Nothing used in the last 7 days.";
  const last = Math.max(...rows.map((r) => r.last));
  return [...rows.map((r) => `${TOOL_NAMES[r.tool] ?? `Maps: ${r.tool}`}: ${r.day} today, ${r.week} in 7 days`), `Last used ${when(last)}`].join("\n");
}

async function card(env: Env, p: Person): Promise<[string, Buttons]> {
  const head = `${label(p)}\nTelegram ID ${p.id}`;
  const write: Buttons = p.handle ? [[{ text: `Message @${p.handle}`, url: `https://t.me/${p.handle}` }]] : [];
  if (p.status === "asked") {
    return [`${head}\n\nAsks for access.`, [[{ text: "Let in", callback_data: `in:${p.id}` }, { text: "Refuse", callback_data: `out:${p.id}` }], ...write]];
  }
  if (p.status !== "in") return [`${head}\n\nHas no access.`, [[{ text: "Let in", callback_data: `in:${p.id}` }], ...write]];
  const text = `${head}\n\n${usageLines(await usage(env.DB, p.id))}\n\nGoogle Maps: ${p.maps ? "on" : "off"}`;
  if (p.owner) return [text, []];
  return [
    text + (p.handle ? "" : `\nTo write to them: /tell ${p.id} your message`),
    [[{ text: p.maps ? "Turn Maps off" : "Turn Maps on", callback_data: `maps:${p.id}` }, { text: "Remove", callback_data: `out:${p.id}` }], ...write],
  ];
}

async function sendCode(env: Env, origin: string, id: number, first: string) {
  const code = await newCode(env.DB, id);
  await say(
    env,
    id,
    `${first}\n\n1. In Claude, open Customize > Connectors > Add custom connector.\n2. Paste this address: ${origin}/mcp\n` +
      `3. Press Connect and type this code: ${code}\n\nThe code works once, for 24 hours. Send /code for a new one, and keep it to yourself: ` +
      `whatever is done with it counts as you.`,
  );
}

async function end(env: Env, id: number) {
  // The database already refuses them. This also signs their Claude out.
  const { items } = await env.OAUTH_PROVIDER.listUserGrants(String(id));
  for (const grant of items) await env.OAUTH_PROVIDER.revokeGrant(grant.id, String(id));
}

async function onButton(env: Env, origin: string, query: any, me: Person) {
  const [action, target] = String(query.data ?? "").split(":");
  const id = Number(target);
  let note = "";

  if (action === "ask") {
    const owner = await getOwner(env.DB);
    if (!owner) note = "This bot has no owner yet.";
    else if (await askAccess(env.DB, me.id)) {
      const [text, buttons] = await card(env, { ...me, status: "asked" });
      await say(env, owner.id, text, buttons);
      note = "Sent. You'll get a message here when there is an answer.";
    } else note = me.status === "in" ? "You already have access. Send /code." : me.status === "asked" ? "Your request is waiting." : "You can't ask right now. Try again tomorrow.";
    await tg(env, "answerCallbackQuery", { callback_query_id: query.id, text: note });
    await say(env, me.id, note);
    return;
  }

  // Everything below is the owner's alone.
  const person = me.owner && Number.isSafeInteger(id) ? await getPerson(env.DB, id) : null;
  if (person && action === "in") {
    if (await setStatus(env.DB, id, "in")) {
      await sendCode(env, origin, id, "You're in. To connect Claude:");
      note = "Let in. They have their code.";
    }
  } else if (person && action === "out") {
    const asked = person.status === "asked";
    if (await setStatus(env.DB, id, "out")) {
      await end(env, id);
      await say(env, id, asked ? "Your request for access was not accepted." : "Your access has ended.");
      note = asked ? "Refused." : "Removed.";
    }
  } else if (person && action === "maps") {
    await toggleMaps(env.DB, id);
    note = "Changed. Their Claude may need to reconnect to notice.";
  }
  await tg(env, "answerCallbackQuery", { callback_query_id: query.id, ...(note && { text: note }) });
  if (!person) return;
  const [text, buttons] = await card(env, (await getPerson(env.DB, id))!);
  if (action === "show") await say(env, me.id, text, buttons);
  else if (query.message) {
    await tg(env, "editMessageText", { chat_id: me.id, message_id: query.message.message_id, text, reply_markup: { inline_keyboard: buttons } });
  }
}

async function onMessage(env: Env, origin: string, text: string, me: Person) {
  const [, command = "", rest = ""] = /^\/(\w+)(?:@\w+)?\s*([\s\S]*)$/.exec(text) ?? [];

  if (command === "start" && rest && same(rest.trim(), await derive(env, "owner"))) {
    if (await claimOwner(env.DB, me.id)) {
      await say(env, me.id, "This bot is yours now. When someone asks for access, you decide here.\n\n/people: who has access\n/usage: what everyone used\n/code: connect your own Claude\n/tell ID message: write to someone through the bot");
      await sendCode(env, origin, me.id, "To connect your own Claude:");
    } else await say(env, me.id, me.owner ? "This bot is already yours." : "This bot already has an owner.");
    return;
  }
  if (command === "code" && me.status === "in") return sendCode(env, origin, me.id, "To connect Claude:");
  if (me.owner) {
    if (command === "people") {
      const people = await listPeople(env.DB);
      const buttons = people.map((p) => [{ text: `${p.status === "asked" ? "Waiting: " : ""}${label(p)}`.slice(0, 60), callback_data: `show:${p.id}` }]);
      await say(env, me.id, `${people.length - 1 || "No"} other${people.length === 2 ? " person" : " people"}. Tap a name for their usage and settings.`, buttons);
    } else if (command === "usage") {
      const rows = await usage(env.DB);
      const people = new Map((await listPeople(env.DB)).map((p) => [p.id, p]));
      const lines = [...new Set(rows.map((r) => r.person))].map((id) => {
        const mine = rows.filter((r) => r.person === id);
        const { day, week } = total(mine);
        const maps = total(mine.filter((r) => !(r.tool in TOOL_NAMES))).week;
        const p = people.get(id);
        return `${p ? label(p) : `Removed, ID ${id}`}: ${day} today, ${week} in 7 days${maps ? `, ${maps} of them Maps` : ""}`;
      });
      await say(env, me.id, lines.join("\n") || "Nobody has used it in the last 7 days.");
    } else if (command === "tell") {
      const [, id, words] = /^(\d+)\s+([\s\S]+)$/.exec(rest) ?? [];
      const person = id ? await getPerson(env.DB, Number(id)) : null;
      const sent = person && (await say(env, person.id, `${me.name} says: ${words}`));
      await say(env, me.id, sent ? `Sent to ${label(person)}.` : "Not sent. Use /tell ID message, with an ID from /people. They may have blocked the bot.");
    } else await say(env, me.id, "/people: who has access\n/usage: what everyone used\n/code: connect your own Claude\n/tell ID message: write to someone through the bot");
    return;
  }
  if (command === "usage" && me.status === "in") return void (await say(env, me.id, `${usageLines(await usage(env.DB, me.id))}\n\nYour limit is ${FRIEND_DAILY} requests a day.`));
  if (command === "leave") {
    if (me.status === "in") await end(env, me.id);
    await forget(env.DB, me.id);
    return void (await say(env, me.id, "Your access has ended, and your name and usage have been deleted here."));
  }
  const owner = await getOwner(env.DB);
  if (!owner) return void (await say(env, me.id, "This bot has no owner yet. If it's yours, open the owner link that the setup script made on your computer, and press Start."));
  const boss = owner.name;
  const about =
    `This connects Claude to live Singapore bus times.\n\nWhat ${boss} can see: your Telegram name, handle and ID, which tools you use and when. ` +
    `What you search for is not recorded. Send /leave to end your access and delete all of that.\n\n` +
    `Bus data is from LTA DataMall, under the Singapore Open Data Licence: https://data.gov.sg/open-data-licence`;
  if (me.status === "in") await say(env, me.id, `${about}\n\n/code: connect Claude\n/usage: what you used`);
  else if (me.status === "asked") await say(env, me.id, `Your request is waiting for ${boss}.`);
  else await say(env, me.id, about, [[{ text: "Ask for access", callback_data: "ask" }]]);
}

export async function handleTelegram(request: Request, env: Env): Promise<Response> {
  const given = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (request.method !== "POST" || !env.TELEGRAM_BOT_TOKEN || !same(given, await derive(env, "webhook"))) {
    return new Response("Not found", { status: 404 });
  }
  const update: any = await request.json();
  // setup.mjs asks how far things are. Only it and Telegram know the secret checked above.
  if (update.setup) {
    return Response.json({ owner: !!(await getOwner(env.DB)), keys: { lta: !!env.LTA_ACCOUNT_KEY, maps: !!env.GOOGLE_MAPS_API_KEY } });
  }
  const from = update.callback_query?.from ?? update.message?.from;
  const chat = update.callback_query?.message?.chat ?? update.message?.chat;
  // Private chats only, so nothing about people is ever posted to a group.
  if (!from || from.is_bot || chat?.type !== "private") return new Response();
  if (!(await env.SIGN_IN_LIMIT.limit({ key: `tg:${from.id}` })).success) return new Response();

  const name = clean(`${from.first_name ?? ""} ${from.last_name ?? ""}`) || "No name";
  const handle = /^\w{3,32}$/.test(from.username ?? "") ? from.username : null;
  const me = await seen(env.DB, from.id, name, handle);
  const origin = new URL(request.url).origin;
  if (update.callback_query) await onButton(env, origin, update.callback_query, me);
  else if (typeof update.message.text === "string") await onMessage(env, origin, update.message.text, me);
  return new Response();
}
