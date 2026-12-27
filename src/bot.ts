// The Telegram bot: people get in here with the password or the invite link, and the owner sees what they do and can remove them.
import {
  cancelCode, claimOwner, claimTelling, codeUntil, forget, FRIEND_DAILY, getOwner, getPerson, listPeople, listRemoved, markTold, newCode, seen, setStatus,
  toggleMaps, usage, type Person, type Usage,
} from "./db";
import type { Entered } from "./door";
import { ToolError } from "./bus";
import { runTool } from "./mcp";
import type { Env } from "./index";
import { LOG_DAYS, sgStamp, type Entry } from "./log";

type Buttons = { text: string; callback_data?: string; url?: string }[][];

const botName = async (env: Env) => {
  const res = await env.TRACE.fetch("telegram getMe", `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getMe`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
  const name = ((await res?.json().catch(() => null)) as { result?: { username?: string } } | null)?.result?.username;
  return name && /^\w+$/.test(name) ? name : null;
};
async function tg(env: Env, method: string, body: object): Promise<boolean> {
  const res = await env.TRACE.fetch(`telegram ${method}`, `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  if (res && !res.ok) env.TRACE.note(String(((await res.json().catch(() => ({}))) as { description?: unknown }).description ?? ""));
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

const signIns = async (env: Env, id: number) => (await env.OAUTH_PROVIDER.listUserGrants(String(id))).items;

async function card(env: Env, p: Person): Promise<[string, Buttons]> {
  const head = `${label(p)}\nTelegram ID ${p.id}`;
  const write: Buttons = p.handle ? [[{ text: `Message @${p.handle}`, url: `https://t.me/${p.handle}` }]] : [];
  if (p.status === "asked") {
    return [`${head}\n\nAsks for access.`, [[{ text: "Let in", callback_data: `in:${p.id}` }, { text: "Refuse", callback_data: `out:${p.id}` }], ...write]];
  }
  if (p.status !== "in") return [`${head}\n\nHas no access.`, [[{ text: "Let in", callback_data: `in:${p.id}` }], ...write]];
  const until = await codeUntil(env.DB, p.id);
  const claudes = (await signIns(env, p.id)).length;
  const text =
    `${head}\n\n${usageLines(await usage(env.DB, p.id))}\n\nGoogle Maps: ${p.maps ? "on" : "off"}\n` +
    `Claude: ${claudes ? `signed in${claudes > 1 ? ` ${claudes} times` : ""}` : "not signed in"}\n` +
    `Connect code: ${until ? `one unused, until ${sgStamp(until).slice(0, 16)}` : "none waiting"}`;
  const look: Buttons = [[{ text: "Recent requests", callback_data: `log:${p.id}` }, { text: "Problems", callback_data: `bad:${p.id}` }]];
  if (p.owner) return [text, look];
  return [
    text + (p.handle ? "" : `\nTo write to them: /tell ${p.id} your message`),
    [
      ...look,
      [{ text: "Send a new code", callback_data: `code:${p.id}` }, ...(until ? [{ text: "Cancel the code", callback_data: `nocode:${p.id}` }] : [])],
      ...(claudes ? [[{ text: "Sign their Claude out", callback_data: `signout:${p.id}` }]] : []),
      [{ text: p.maps ? "Turn Maps off" : "Turn Maps on", callback_data: `maps:${p.id}` }, { text: "Remove", callback_data: `out:${p.id}` }],
      ...write,
    ],
  ];
}

const PAGE = 8;
function entryLines(e: Entry) {
  const who = e.person === null ? "Not signed in" : (e.name ?? `Removed, ID ${e.person}`);
  const short = (t: string, most: number) => (t.length > most ? `${t.slice(0, most)}…` : t);
  return [
    `${sgStamp(e.at).slice(5)}  ${who}`,
    short(`${e.action}${e.args && e.args !== "{}" ? ` ${e.args}` : ""}`, 180),
    `${e.outcome}${e.ms === null ? "" : `, ${e.ms} ms`}${e.upstream ? `. ${short(e.upstream, 100)}` : ""}`,
    ...(e.error ? [short(e.error, 160)] : []),
    ...(e.outcome === "ok" ? [] : [`Request ${e.request}`]),
  ].join("\n");
}
/** The log, a few entries at a time: of one person, or of everyone (0). */
async function sendLog(env: Env, chat: number, person: number, bad: boolean, before?: number) {
  const { entries, total, bad: problems } = await env.DB.logRead({ ...(person && { person }), bad, before, limit: PAGE });
  const last = entries.at(-1)?.id;
  const kind = bad ? "bad" : "log";
  const head = before ? "Earlier:" : bad ? `${total} ${total === 1 ? "problem" : "problems"} in the last ${LOG_DAYS} days.` : `${total} requests in the last ${LOG_DAYS} days, ${problems} with a problem.`;
  await say(env, chat, [head, ...entries.map(entryLines)].join("\n\n"), [
    [
      ...(entries.length === PAGE ? [{ text: "Earlier", callback_data: `${kind}:${person}:${last}` }] : []),
      { text: bad ? "All requests" : "Problems only", callback_data: `${bad ? "log" : "bad"}:${person}` },
    ],
  ]);
}

async function sendCode(env: Env, origin: string, id: number, first: string) {
  const code = await newCode(env.DB, id);
  return say(
    env,
    id,
    `${first}\n\n1. In Claude, open Customize > Connectors > Add custom connector.\n2. Paste this address: ${origin}/mcp\n` +
      `3. Press Connect and type this code: ${code}\n\nThe code works once, for 24 hours. Send /code for a new one, and keep it to yourself: ` +
      `whatever is done with it counts as you.`,
  );
}

/** Sign their Claude out, everywhere. They can connect again only with a new code. */
async function signOut(env: Env, id: number) {
  for (const grant of await signIns(env, id)) await env.OAUTH_PROVIDER.revokeGrant(grant.id, String(id));
}

/** What is recorded, in the words people see before they get in. */
const recorded = (boss: string) =>
  `What ${boss} can see: your Telegram name, handle and ID, what you write to this bot, and everything you ask through this connector: ` +
  `when, with which tool, and what you searched for, such as bus stops, places and routes. ${boss} may read it with an AI assistant to find ` +
  `problems. Those details are deleted after ${LOG_DAYS} days, and the count of what you used after 90. Send /leave to end your access and delete all of it at once.`;

/** For those let in before requests were recorded. What they ask is only kept once this has reached them. */
export async function tellAboutLog(env: Env, id: number) {
  if (!(await claimTelling(env.DB, id))) return; // told meanwhile, or gone
  const boss = (await getOwner(env.DB))?.name ?? "The owner";
  const sent = await say(env, id, `A change to this connector: what you search for is now recorded, which it was not before.\n\n${recorded(boss)}`);
  await markTold(env.DB, id, sent ? 1 : 0); // not reached: try again at their next request
}

async function onButton(env: Env, origin: string, query: any, me: Person) {
  const data = String(query.data ?? "").slice(0, 64);
  const [action, target, before] = data.split(":");
  const id = Number(target);
  let note = "";
  env.TRACE.begin("button", action, { person: me.id, args: data, about: me.owner && id && id !== me.id ? id : null });

  if (action === "ask" || action === "ask2") {
    // These buttons hang under older texts, from before there was a password.
    await tg(env, "answerCallbackQuery", { callback_query_id: query.id });
    return about(env, me);
  }

  // Everything below is the owner's alone.
  if (!me.owner) env.TRACE.refuse("Only the owner can use this button");
  if (me.owner && (action === "log" || action === "bad") && Number.isSafeInteger(id)) {
    await tg(env, "answerCallbackQuery", { callback_query_id: query.id });
    return sendLog(env, me.id, id, action === "bad", Number(before) || undefined);
  }
  if (me.owner && (action === "pw" || action === "link")) {
    if (action === "pw") await env.DB.clearPassword();
    else if (target === "new") await env.DB.newLink();
    else await env.DB.clearLink();
    await tg(env, "answerCallbackQuery", { callback_query_id: query.id, text: target === "new" ? "Made. Any older link has stopped working." : "Turned off." });
    return action === "pw" ? passwordCard(env, me) : linkCard(env, me);
  }
  const person = me.owner && Number.isSafeInteger(id) ? await getPerson(env.DB, id) : null;
  if (person && action === "in") {
    if (await setStatus(env.DB, id, "in")) {
      const sent = await sendCode(env, origin, id, "You're in. To connect Claude:");
      note = sent ? "Let in. They have their code." : "Let in, but the bot can't write to them. They may have blocked it.";
    }
  } else if (person && action === "out") {
    const asked = person.status === "asked";
    if (await setStatus(env.DB, id, "out")) {
      await signOut(env, id); // the database already refuses them
      await say(env, id, asked ? "Your request for access was not accepted." : "Your access has ended.");
      note = asked ? "Refused." : "Removed.";
    }
  } else if (person && action === "maps") {
    await toggleMaps(env.DB, id);
    note = "Changed. Their Claude may need to reconnect to notice.";
  } else if (person?.status === "in" && action === "code") {
    const sent = await sendCode(env, origin, id, `${me.name} sent you a new code. To connect Claude:`);
    if (!sent) await cancelCode(env.DB, id);
    note = sent ? "Sent. Only this newest code works." : "Not sent: the bot can't write to them. They may have blocked it.";
  } else if (person && action === "nocode") {
    note = (await cancelCode(env.DB, id)) ? "Cancelled. It no longer works." : "There was no unused code.";
  } else if (person && action === "signout") {
    await signOut(env, id);
    await say(env, id, "Your Claude was signed out of this connector. You still have access: send /code to connect again.");
    note = "Signed out. They can connect again with a new code.";
  }
  await tg(env, "answerCallbackQuery", { callback_query_id: query.id, ...(note && { text: note }) });
  if (!person) return;
  const [text, buttons] = await card(env, (await getPerson(env.DB, id))!);
  if (action === "show") await say(env, me.id, text, buttons);
  else if (query.message) {
    await tg(env, "editMessageText", { chat_id: me.id, message_id: query.message.message_id, text, reply_markup: { inline_keyboard: buttons } });
  }
}

const PUBLIC = new Set(["start", "code", "usage", "leave", "help", "password"]);
const OWNER_COMMANDS: [string, string][] = [
  ["people", "Who has access: usage, codes, sign-ins"],
  ["usage", "What everyone used"],
  ["log", "Everyone's latest requests"],
  ["problems", "What failed or was refused"],
  ["password", "Set, change or turn off the password for friends"],
  ["invite", "The link that lets a friend straight in"],
  ["code", "Connect your own Claude"],
  ["tell", "ID message: write to someone through the bot"],
];
/** Telegram's own menu: the owner's, which only they see, and everyone else's. */
async function menus(env: Env, me: Person) {
  const list = (commands: [string, string][]) => commands.map(([command, description]) => ({ command, description }));
  await tg(env, "setMyCommands", { commands: list(OWNER_COMMANDS), scope: { type: "chat", chat_id: me.id } });
  await tg(env, "setMyCommands", {
    commands: list([["start", "What this is, and getting in"], ["code", "Connect Claude"], ["usage", "What you used"], ["leave", "End your access and delete your data"]]),
  });
}
/** What the owner can do. */
async function ownerHelp(env: Env, me: Person, first = "") {
  await say(env, me.id, `${first}${OWNER_COMMANDS.map(([command, what]) => (command === "tell" ? "/tell ID message: write to someone through the bot" : `/${command}: ${what}`)).join("\n")}\n\n` +
    `Your own Claude can read the log too: ask it to look into a problem with this connector.`);
  await menus(env, me);
}

async function passwordCard(env: Env, me: Person, first = "") {
  const { password } = await env.DB.doorState();
  await say(
    env, me.id,
    `${first}${password
      ? `A password is set, since ${sgStamp(password).slice(0, 16)}. Friends open this bot, type it, and are in. It can't be shown here.\n\nTo change it: /password newpassword\nPeople who are already in stay in.`
      : "No password is set, so nobody can get in with one.\n\nTo set one: /password yourpassword"}\n\nAnyone who knows the password can get in, and you hear about each one.`,
    password ? [[{ text: "Turn the password off", callback_data: "pw:off" }]] : undefined,
  );
}
async function linkCard(env: Env, me: Person) {
  const { link } = await env.DB.doorState();
  const name = link && (await botName(env));
  if (link && !name) return void (await say(env, me.id, "Telegram did not answer. Send /invite again in a moment."));
  await say(
    env, me.id,
    link
      ? `Your invite link. A friend opens it, presses Start, and is in, without typing the password:\n\nhttps://t.me/${name}?start=${link}\n\nAnyone who gets hold of it can use it too. You hear about each one, and you can replace it at any time.`
      : "There is no invite link. With one, a friend opens it, presses Start, and is in, without typing the password.",
    [[{ text: link ? "Replace the link" : "Make a link", callback_data: "link:new" }, ...(link ? [{ text: "Turn it off", callback_data: "link:off" }] : [])]],
  );
}

/** What happens at the door, for the password and the link alike. */
async function welcome(env: Env, origin: string, me: Person, how: "password" | "invite link", came: Entered) {
  const owner = await getOwner(env.DB);
  const boss = owner?.name ?? "the owner";
  if (came.result === "in") {
    // With the link this is the first they read, so what is recorded comes before their code.
    const sent = await sendCode(env, origin, me.id, me.told === 1 ? "You're in. To connect Claude:" : `You're in.\n\n${recorded(boss)}\n\nTo connect Claude:`);
    if (sent && me.told !== 1) await markTold(env.DB, me.id);
    if (owner) {
      const [text, buttons] = await card(env, (await getPerson(env.DB, me.id))!);
      await say(env, owner.id, `New: joined with the ${how}.\n\n${text}`, buttons);
    }
    return;
  }
  if (came.result === "already") return void (await say(env, me.id, "You already have access. Send /code to connect Claude."));
  env.TRACE.refuse({ blocked: "They were removed", closed: `No such ${how}`, full: "As many people as fit are in", wrong: "Wrong password", locked: "Too many wrong passwords from them today", paused: "Too many wrong passwords from everyone today" }[came.result]);
  if (came.result === "paused" && came.first && owner) {
    await say(env, owner.id, "There were 50 wrong passwords today, so nobody can get in with the password until midnight. The invite link still works. Someone may be guessing: /problems shows who, and /password sets a longer one.");
  }
  if (came.result === "full" && owner) await say(env, owner.id, `${label(me)} had the right ${how}, but 50 people are in, which is the most. Remove someone in /people first.`);
  const words: Record<Exclude<Entered["result"], "in" | "already">, string> = {
    blocked: `You can't join this bot. If you think that's wrong, ask ${boss}.`,
    closed: how === "password" ? "Nobody new can get in with a password right now." : `This invite link no longer works. Ask ${boss} for a new one, or type the password if you have it.`,
    full: `There is no room for more people right now. ${boss} has been told.`,
    wrong: `That's not the password. ${came.result === "wrong" && came.left ? `You can try ${came.left} more ${came.left === 1 ? "time" : "times"} today.` : "That was your last try today."}`,
    locked: "That's too many wrong passwords. Try again tomorrow.",
    paused: "The password can't be used right now. Try again tomorrow.",
  };
  await say(env, me.id, words[came.result]);
}

async function onMessage(env: Env, origin: string, text: string, me: Person, messageId: number) {
  const [, command = "", rest = ""] = /^\/(\w+)(?:@\w+)?\s*([\s\S]*)$/.exec(text) ?? [];
  const about_ = command === "tell" && me.owner ? Number(/^\d+/.exec(rest)?.[0]) || null : null;
  // Whatever someone types who isn't in yet may be a try at the password, so it never reaches the log.
  const outside = me.status !== "in";
  const guess = outside && (command === "password" ? rest.trim() : command ? "" : text.trim());
  env.TRACE.begin("message", guess && !/\s/.test(guess) ? "a try at the password" : command && (!outside || PUBLIC.has(command)) ? `/${command}` : command ? "/other" : "text", {
    person: me.id, args: outside ? null : command === "start" || (command === "password" && rest !== "off") ? rest && "[hidden]" : command ? rest || null : text, about: about_,
  });
  const wipe = () => tg(env, "deleteMessage", { chat_id: me.id, message_id: messageId }); // so the password doesn't stay in the chat

  if (command === "start" && rest && same(rest.trim(), await derive(env, "owner"))) {
    if (await claimOwner(env.DB, me.id)) {
      await ownerHelp(env, me, "This bot is yours now. Nobody else can get in until you set a password or make an invite link:\n\n");
      await sendCode(env, origin, me.id, "To connect your own Claude:");
    } else {
      if (!me.owner) env.TRACE.refuse("Someone else used the owner link");
      await say(env, me.id, me.owner ? "This bot is already yours." : "This bot already has an owner.");
    }
    return;
  }
  if (command === "start" && /^[0-9a-f]{40}$/.test(rest.trim()) && (await getOwner(env.DB))) {
    return welcome(env, origin, me, "invite link", await env.DB.enterByLink(me.id, rest.trim()));
  }
  if (command === "password" && me.owner) {
    if (!rest) await passwordCard(env, me);
    else if (rest.trim().toLowerCase() === "off") {
      await env.DB.clearPassword();
      await passwordCard(env, me, "Turned off.\n\n");
    } else {
      const gone = await wipe();
      const problem = await env.DB.setPassword(rest);
      const weak = rest.trim().length < 10 ? "It is short, so it could be guessed: a longer one is safer.\n\n" : "";
      if (problem) {
        env.TRACE.refuse(problem);
        await say(env, me.id, `Not changed. ${problem}`);
      } else await passwordCard(env, me, `Done.${gone ? " I deleted your message, so the password isn't left in this chat." : " Please delete your message yourself, so the password isn't left in this chat."}\n${weak || "\n"}`);
    }
    return menus(env, me);
  }
  if (command === "invite" && me.owner) {
    await linkCard(env, me);
    return menus(env, me);
  }
  if (command === "code" && me.status === "in") return sendCode(env, origin, me.id, "To connect Claude:");
  if (me.owner) {
    if (command === "people") {
      const people = await listPeople(env.DB);
      const buttons = [...people, ...(await listRemoved(env.DB))].map((p) => [
        { text: `${p.status === "asked" ? "Waiting: " : p.status === "out" ? "Removed: " : ""}${label(p)}`.slice(0, 60), callback_data: `show:${p.id}` },
      ]);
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
    } else if (command === "log" || command === "problems") await sendLog(env, me.id, 0, command === "problems");
    else await ownerHelp(env, me);
    return;
  }
  if (command === "usage" && me.status === "in") return void (await say(env, me.id, `${usageLines(await usage(env.DB, me.id))}\n\nYour limit is ${FRIEND_DAILY} requests a day.`));
  if (command === "leave") {
    if (me.status === "in") await signOut(env, me.id);
    await env.TRACE.noted(); // so that this request goes as well
    await forget(env.DB, me.id);
    if (me.status === "out") return void (await say(env, me.id, "Your name, your usage and what was recorded of your requests have been deleted here. Only your Telegram ID is kept, because you were removed."));
    return void (await say(env, me.id, "Your access has ended. Your name, your usage and what was recorded of your requests have been deleted here."));
  }
  if (guess && (await getOwner(env.DB))) {
    // Several words are a question, not a password. Nothing is said about them, and they don't count as a try.
    if (/\s/.test(guess) || guess.length > 64) return about(env, me);
    await wipe();
    return welcome(env, origin, me, "password", await env.DB.enterByPassword(me.id, guess));
  }
  return about(env, me);
}

async function about(env: Env, me: Person) {
  const owner = await getOwner(env.DB);
  if (!owner) return void (await say(env, me.id, "This bot has no owner yet. If it's yours, open the owner link that the setup script made on your computer, and press Start."));
  const text =
    `This connects Claude to live Singapore bus times and Google Maps.\n\n${recorded(owner.name)}\n\n` +
    `Bus data is from LTA DataMall, under the Singapore Open Data Licence: https://data.gov.sg/open-data-licence`;
  const { password, link } = await env.DB.doorState();
  const door =
    me.status === "in" ? "/code: connect Claude\n/usage: what you used"
    : me.status === "out" ? "You can't join this bot."
    : password ? `To get in, type the password that ${owner.name} gave you.`
    : link ? `To get in, open the invite link that ${owner.name} gave you.`
    : "Nobody new can get in right now.";
  const sent = await say(env, me.id, `${text}\n\n${door}`);
  if (sent && me.told !== 1) await markTold(env.DB, me.id);
}

export async function handleTelegram(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const given = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (request.method !== "POST" || !env.TELEGRAM_BOT_TOKEN || !same(given, await derive(env, "webhook"))) {
    env.TRACE.refuse("The secret was not Telegram's. setup.mjs also tries this once, to see that it is refused");
    return new Response("Not found", { status: 404 });
  }
  const update: any = await request.json();
  // setup.mjs asks how far things are. Only it and Telegram know the secret checked above.
  if (update.setup && typeof update.try === "string") {
    // check.mjs tries the tools on the real feeds. They only read, and say nothing about people.
    env.TRACE.begin("sign-in", `check.mjs tries ${update.try}`);
    return Response.json(await runTool(env, ctx, update.try, update.args ?? {}).then(({ text }) => ({ text }), (e) => (env.TRACE.fail(e instanceof Error ? e.message : e), { problem: e instanceof ToolError ? e.message : `It broke: ${e instanceof Error ? e.message : e}` })));
  }
  if (update.setup) {
    env.TRACE.begin("sign-in", "setup.mjs checks the bot address");
    return Response.json({ owner: !!(await getOwner(env.DB)), keys: { lta: !!env.LTA_ACCOUNT_KEY, maps: !!env.GOOGLE_MAPS_API_KEY } });
  }
  const from = update.callback_query?.from ?? update.message?.from;
  const chat = update.callback_query?.message?.chat ?? update.message?.chat;
  // Private chats only, so nothing about people is ever posted to a group.
  if (!from || from.is_bot || chat?.type !== "private") return new Response();
  if (!(await env.SIGN_IN_LIMIT.limit({ key: `tg:${from.id}` })).success) {
    env.TRACE.begin(update.callback_query ? "button" : "message", "too many in a minute", { person: from.id });
    env.TRACE.refuse("More than 20 in a minute, so it was not answered");
    return new Response();
  }

  const name = clean(`${from.first_name ?? ""} ${from.last_name ?? ""}`) || "No name";
  const handle = /^\w{3,32}$/.test(from.username ?? "") ? from.username : null;
  const me = await seen(env.DB, from.id, name, handle);
  const origin = new URL(request.url).origin;
  if (update.callback_query) await onButton(env, origin, update.callback_query, me);
  else if (typeof update.message.text === "string") await onMessage(env, origin, update.message.text, me, update.message.message_id);
  else env.TRACE.begin("message", "not text, so not answered", { person: me.id });
  return new Response();
}
