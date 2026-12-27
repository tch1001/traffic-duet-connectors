import { AuthorizationError, CimdFetchError, OAuthProvider, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { handleTelegram, tellAboutLog } from "./bot";
import { checkCode, useCode } from "./db";
import { Trace } from "./log";
import { handleMcp } from "./mcp";
import { connectPage, messagePage } from "./page";
import { openStore, signInStore, Store, type Db } from "./store";

export { Store };

export interface Env {
  STORE: DurableObjectNamespace<Store>;
  DB: Db; // opened from STORE for each request
  OAUTH_KV: KVNamespace; // where the OAuth library keeps Claude's sign-ins: also in STORE
  OAUTH_PROVIDER: OAuthHelpers;
  TRACE: Trace; // what goes into the request log about this request
  SIGN_IN_LIMIT: RateLimit;
  LTA_ACCOUNT_KEY?: string; // secret
  TELEGRAM_BOT_TOKEN?: string; // secret
  GOOGLE_MAPS_API_KEY?: string; // secret, optional: without it there are only bus tools
}

const SCOPE = "transport:read";
const DAY = 24 * 3600;
// Only Claude's own callback may receive access, so nobody can send it elsewhere.
const CALLBACKS = new Set(["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"]);

async function authorize(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const trace = env.TRACE;
  try {
    if (request.method === "GET") {
      trace.begin("sign-in", "open the connect page");
      const auth = await oauth.parseAuthRequest(request);
      if (!CALLBACKS.has(auth.redirectUri)) {
        trace.refuse("Not Claude's address");
        return messagePage("Only Claude can connect", "This connector sends access to Claude and nowhere else.", 403);
      }
      const details = await oauth.describeConsent(auth);
      const consent = await oauth.beginConsent(auth);
      return connectPage({ name: details.clientName, host: details.redirectHost, handle: consent.handle }, consent.headers);
    }
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });

    const form = await request.formData();
    const handle = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") {
      trace.begin("sign-in", "cancel on the connect page");
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const code = String(form.get("code") ?? "").slice(0, 40);
    trace.begin("sign-in", "enter a connect code");
    const wrong = () => {
      trace.refuse("The code was wrong, used, cancelled or over a day old");
      return messagePage("That code is not right", "It may be mistyped, used or over a day old. Send /code to the Telegram bot for a new one, then go back.", 403);
    };
    if (!(await checkCode(env.DB, code))) return wrong();
    const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
    const person = await useCode(env.DB, code); // of two tries at once, only one gets it
    if (person === null) return wrong();
    trace.person = person;
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: String(person),
      metadata: {},
      scope: [SCOPE],
      props: { person },
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (e) {
    if (e instanceof AuthorizationError || e instanceof CimdFetchError) {
      trace.begin("sign-in", "connect page");
      trace.refuse(e.message);
      return messagePage("Could not connect", e instanceof AuthorizationError ? e.description : "The app asking could not be checked.", 400);
    }
    throw e;
  }
}

type Handler = ExportedHandler<Env> & Required<Pick<ExportedHandler<Env>, "fetch">>;
function makeProvider(origin: string) {
  return new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: {
      fetch: (request: Request, env: Env, ctx: ExecutionContext) =>
        handleMcp(request, env, ctx, (ctx as unknown as { props: { person: number } }).props.person),
    } as Handler,
    defaultHandler: {
      fetch(request: Request, env: Env, ctx: ExecutionContext) {
        const { pathname } = new URL(request.url);
        if (pathname === "/telegram") return handleTelegram(request, env, ctx);
        if (pathname === "/authorize") return authorize(request, env);
        if (pathname === "/") return messagePage("Singapore buses and maps", "This is a private connector for Claude.", 200);
        return new Response("Not found", { status: 404 });
      },
    } as Handler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientRegistrationCallback: ({ clientMetadata }) => {
      const uris = (clientMetadata as { redirect_uris?: unknown }).redirect_uris;
      const ok = Array.isArray(uris) && uris.length > 0 && uris.every((u) => CALLBACKS.has(String(u)));
      return ok ? undefined : { code: "invalid_redirect_uri", description: "Only Claude can connect here." };
    },
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [SCOPE, "offline_access"],
    requiredScopes: [SCOPE],
    resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: "Singapore buses and maps" },
    accessTokenTTL: DAY,
    refreshTokenTTL: 180 * DAY,
    refreshTokenIdleTTL: 180 * DAY, // stays connected as long as it is used now and then
  });
}

// The address is only known once deployed, so build the provider from the first request to each origin.
const providers = new Map<string, ReturnType<typeof makeProvider>>();

// What the OAuth library answers by itself, without the handlers above.
const STEPS: Record<string, string> = {
  "/mcp": "a request without a valid sign-in",
  "/oauth/token": "sign-in",
  "/oauth/register": "register an app",
  "/authorize": "connect page",
  "/telegram": "bot address",
};

/** Finish the log entry once the answer is on its way. Nothing in here may reach the person who asked. */
async function writeDown(env: Env, pathname: string, signedIn: boolean, form: Promise<string> | null, answer: Response | null, status: number) {
  const trace = env.TRACE;
  if (trace.silent) return;
  if (!trace.begun) {
    // Anyone on the internet can cause these, so only so many are kept.
    if (status >= 400 && !(await env.SIGN_IN_LIMIT.limit({ key: "log" })).success) return;
    const body = (await answer?.text().catch(() => "")) ?? "";
    let action = STEPS[pathname];
    if (pathname === "/oauth/token") {
      const grant = /(?:^|&)grant_type=(\w+)/.exec((await form?.catch(() => "")) ?? "")?.[1];
      action = grant === "refresh_token" ? "renew a sign-in" : grant === "authorization_code" ? "finish a sign-in" : action;
      const person = status < 400 ? /"access_token":"(\d+):/.exec(body)?.[1] : undefined;
      if (person) trace.person = Number(person);
    }
    if (pathname === "/mcp" && !signedIn) action = "first contact, sent to sign in"; // how every new connection starts
    else if (status >= 400 && !trace.explained) {
      const [, error] = /"error":"([^"]{1,80})"/.exec(body) ?? [];
      const [, more] = /"error_description":"([^"]{1,200})"/.exec(body) ?? [];
      trace.refuse([status, error, more].filter(Boolean).join(" "));
    }
    trace.begin("sign-in", action);
  }
  const started = await trace.end();
  if (started?.tell && trace.person !== null) await tellAboutLog(env, trace.person);
}

export default {
  async fetch(request, given, ctx) {
    const { origin, pathname } = new URL(request.url);
    const db = openStore(given.STORE);
    const env: Env = { ...given, DB: db, OAUTH_KV: signInStore(db), TRACE: new Trace(db) };
    const form = pathname === "/oauth/token" && request.method === "POST" ? request.clone().text() : null;
    let res: Response;
    try {
      res = await answer(request, env, ctx, origin, pathname);
    } catch (e) {
      env.TRACE.fail(e);
      env.TRACE.begin("sign-in", STEPS[pathname] ?? "page");
      res = messagePage("Something went wrong here", `Try again in a moment. If it stays, tell the owner this request number: ${env.TRACE.request}`, 500);
    }
    if (pathname in STEPS) {
      const own = !env.TRACE.begun && res.body && (res.status >= 400 || form) ? res.clone() : null;
      ctx.waitUntil(writeDown(env, pathname, request.headers.has("authorization"), form, own, res.status).catch(() => {}));
    }
    return res;
  },
} satisfies ExportedHandler<Env>;

async function answer(request: Request, env: Env, ctx: ExecutionContext, origin: string, pathname: string): Promise<Response> {
  if (pathname === "/authorize" || pathname === "/oauth/register") {
    const { success } = await env.SIGN_IN_LIMIT.limit({ key: `ip:${request.headers.get("cf-connecting-ip")}` });
    if (!success) return messagePage("Too many tries", "Wait a minute, then try again.", 429);
  }
  let provider = providers.get(origin);
  if (!provider) providers.set(origin, (provider = makeProvider(origin)));
  return provider.fetch(request, env, ctx);
}
