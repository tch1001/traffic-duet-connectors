import { AuthorizationError, CimdFetchError, OAuthProvider, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { handleTelegram } from "./bot";
import { checkCode, useCode } from "./db";
import { handleMcp } from "./mcp";
import { connectPage, messagePage } from "./page";
import { openStore, signInStore, Store, type Db } from "./store";

export { Store };

export interface Env {
  STORE: DurableObjectNamespace<Store>;
  DB: Db; // opened from STORE for each request
  OAUTH_KV: KVNamespace; // where the OAuth library keeps Claude's sign-ins: also in STORE
  OAUTH_PROVIDER: OAuthHelpers;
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
  try {
    if (request.method === "GET") {
      const auth = await oauth.parseAuthRequest(request);
      if (!CALLBACKS.has(auth.redirectUri)) {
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
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const code = String(form.get("code") ?? "").slice(0, 40);
    const wrong = () => messagePage("That code is not right", "It may be mistyped, used or over a day old. Send /code to the Telegram bot for a new one, then go back.", 403);
    if (!(await checkCode(env.DB, code))) return wrong();
    const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
    const person = await useCode(env.DB, code); // of two tries at once, only one gets it
    if (person === null) return wrong();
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
    if (e instanceof AuthorizationError) return messagePage("Could not connect", e.description, 400);
    if (e instanceof CimdFetchError) return messagePage("Could not connect", "The app asking could not be checked.", 400);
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
      fetch(request: Request, env: Env) {
        const { pathname } = new URL(request.url);
        if (pathname === "/telegram") return handleTelegram(request, env);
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

export default {
  async fetch(request, env, ctx) {
    const { origin, pathname } = new URL(request.url);
    if (pathname === "/authorize" || pathname === "/oauth/register") {
      const { success } = await env.SIGN_IN_LIMIT.limit({ key: `ip:${request.headers.get("cf-connecting-ip")}` });
      if (!success) return messagePage("Too many tries", "Wait a minute, then try again.", 429);
    }
    let provider = providers.get(origin);
    if (!provider) providers.set(origin, (provider = makeProvider(origin)));
    const db = openStore(env.STORE);
    return provider.fetch(request, { ...env, DB: db, OAUTH_KV: signInStore(db) }, ctx);
  },
} satisfies ExportedHandler<Env>;
