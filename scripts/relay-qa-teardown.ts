/**
 * Playwright rejects a route's fetch or fulfill whose page, context or browser closes under it, and
 * context.on("close") fires only once the close is done, too late for a fulfill that fails during it.
 */
import type { APIResponse, Browser, BrowserContext, Page, Route } from "playwright-core";

const closing = new WeakSet<Browser | BrowserContext | Page>();

export async function closeMarked(target: Browser | BrowserContext | Page): Promise<void> {
  closing.add(target);
  await target.close();
}

export async function fulfillHostedShell(route: Route, answer: Response | APIResponse, accountService = "https://account.ovis.sh"): Promise<void> {
  const status = typeof answer.status === "function" ? answer.status() : answer.status;
  const headers = typeof answer.headers === "function" ? { ...answer.headers() } : Object.fromEntries(answer.headers);
  const rawBody = "arrayBuffer" in answer ? Buffer.from(await answer.arrayBuffer()) : await answer.body();
  let body: Buffer | string = rawBody;
  if ((headers["content-type"] ?? "").includes("text/html")) {
    let html = rawBody.toString("utf8");
    if (html.includes('name="ovis-account-service"')) {
      html = html.replace(/<meta\s+name="ovis-account-service"\s+content="[^"]*"\s*\/?>/i, `<meta name="ovis-account-service" content="${accountService}" />`);
    } else if (html.includes("</head>")) {
      html = html.replace("</head>", `<meta name="ovis-account-service" content="${accountService}" /></head>`);
    }
    body = html;
  }
  const csp = headers["content-security-policy"];
  if (csp && !csp.includes(accountService)) {
    headers["content-security-policy"] = csp.replace(/connect-src ([^;]*)/, `connect-src $1 ${accountService}`);
  }
  await route.fulfill({ status, headers, body });
}

export async function fetchFakeAccount(
  fake: { fetch(request: Request): Promise<Response> },
  request: { url(): string; method(): string; headers(): Record<string, string>; postDataBuffer(): Buffer | null },
  appOrigin: string,
): Promise<Response> {
  const url = new URL(request.url());
  const redirect = `${appOrigin}/`;
  const fakeRedirect = "https://app.ovis.sh/";
  if (url.pathname.startsWith("/v1/signin/") && url.searchParams.get("redirect_uri") === redirect) {
    url.searchParams.set("redirect_uri", fakeRedirect);
  }
  let body = request.postDataBuffer();
  if (body !== null && url.pathname === "/v1/token") {
    try {
      const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
      if (parsed["redirect_uri"] === redirect) {
        parsed["redirect_uri"] = fakeRedirect;
        body = Buffer.from(JSON.stringify(parsed), "utf8");
      }
    } catch { /* leave non-JSON bodies untouched */ }
  }
  const answer = await fake.fetch(new Request(url.href, {
    method: request.method(),
    headers: request.headers(),
    ...(body === null ? {} : { body: new Uint8Array(body) }),
  }));
  const location = answer.headers.get("location");
  if (location === null || !location.startsWith(fakeRedirect)) return answer;
  const rewritten = new Headers(answer.headers);
  rewritten.set("location", `${appOrigin}${location.slice("https://app.ovis.sh".length)}`);
  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: rewritten });
}

export function whileOpen(context: BrowserContext, handler: (route: Route) => Promise<void>): (route: Route) => Promise<void> {
  return async (route) => {
    try {
      await handler(route);
    } catch (error) {
      const page = route.request().frame().page();
      const browser = context.browser();
      if (!(page.isClosed() || closing.has(page) || closing.has(context) || (browser !== null && closing.has(browser)))) throw error;
    }
  };
}
