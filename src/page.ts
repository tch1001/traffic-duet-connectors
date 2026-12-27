const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `:root{color-scheme:light dark}
body{font:17px/1.5 system-ui,sans-serif;max-width:26rem;margin:12vh auto;padding:0 1.25rem}
h1{font-size:1.4rem;line-height:1.25}
label{display:block;font-weight:600;margin:1.5rem 0 .4rem}
input{font:inherit;width:100%;box-sizing:border-box;padding:.7rem;border:1px solid #8888;border-radius:.5rem}
.row{display:flex;gap:.75rem;margin-top:1.25rem}
button{font:inherit;padding:.65rem 1.2rem;border-radius:.5rem;border:1px solid #8888;background:none;color:inherit;cursor:pointer}
button.main{background:#0a5c46;border-color:#0a5c46;color:#fff;font-weight:600}`;

function page(title: string, body: string, status: number, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  if (!headers.has("X-Frame-Options")) headers.set("X-Frame-Options", "DENY");
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title><style>${STYLE}</style><main><h1>${escape(title)}</h1>${body}</main></html>`;
  return new Response(html, { status, headers });
}

export const messagePage = (title: string, text: string, status: number) => page(title, `<p>${escape(text)}</p>`, status);

export function connectPage(ask: { name: string; host: string; handle: string }, headers: Headers): Response {
  return page(
    "Connect buses and maps",
    `<p><strong>${escape(ask.name)}</strong> wants to use this connector as you. Access goes to <strong>${escape(ask.host)}</strong>.</p>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${escape(ask.handle)}">
<label for="code">Code from the Telegram bot</label>
<input id="code" name="code" type="text" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false">
<div class="row"><button class="main" name="decision" value="approve">Connect</button><button name="decision" value="deny">Cancel</button></div>
</form>`,
    200,
    headers,
  );
}
