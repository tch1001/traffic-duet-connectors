# travel-planner

A private connector for Claude, with live Singapore bus times and Google Maps, and a Telegram bot that decides who may
use it. All of it is one Cloudflare Worker, with its database inside. No computer at home needs to be on.

## Set it up

1. Copy `.env.example` to `.env` and paste your keys. A blank one can come later.
2. Run `node setup.mjs` (Node 22 or newer, signed in to Wrangler). It fetches one library, puts the Worker online,
   adds the keys as Cloudflare secrets, connects the bot, and opens your owner link. It never prints a key.
3. Press Start in Telegram. The bot is yours, and it sends you the address and code to add in Claude.

Run `node setup.mjs` again after changing the code or a key.

## Letting friends in

A friend opens the bot and asks for access. You get their name, handle and Telegram ID, with **Let in** and **Refuse**.

- `/people`: who has access. Tap a name for their usage, to turn Google Maps off for them, or to remove them.
- `/usage`: what everyone used today and in the last 7 days.
- `/tell ID message`: write to someone who has no handle.

Friends have `/code`, `/usage` and `/leave`, which ends their access and deletes their data.

## How access works

- Every request needs a sign-in, and each sign-in belongs to one Telegram ID. IDs never change, handles can.
- Connecting Claude takes a code from the bot. It works once, for 24 hours, and is stored only as a hash.
- Each request is recorded before it runs: who, which tool, when. What was searched for is not. Records go after 90 days.
- A friend can make 300 requests a day, 20 of them Google Maps (`src/db.ts`). You hear when someone reaches that.
- Removing someone works at once and signs their Claude out.
- Only Telegram can call the bot's address, and access is only ever sent to Claude's own address.

## Good to know

- Google's Maps Demo Key is for testing only, about 100 requests a day, and you answer for what others do with it.
  Maps is on for each friend you let in, and all of you share those requests. You can turn it off per person.
- LTA allows 10 million calls a day. The key must stay secret, and the data needs a credit line, which the bot shows.
- Campus shuttles and the MRT have no live times here.

`npm install` and `npm test` run the tests on made-up data, in Cloudflare's own runtime.
