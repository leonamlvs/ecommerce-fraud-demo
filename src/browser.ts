import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { createIdentity } from "./identity.js";
import { loopback, object, Problem } from "./protocol.js";

const sessionCookie = "demo_session";
const pendingCookie = "demo_login";
const nonce = () => randomBytes(32).toString("base64url");
type Timed = { expiresAt: number };
type Login = Timed & { state: string; verifier: string };
type LoginSession = Timed & { access: string };

export function browserSession(
  config: {
    origin: string;
    issuer: string;
    clientId: string;
    secret: string;
  },
  auth: ReturnType<typeof createIdentity>,
) {
  const origin = loopback(config.origin, "http:");
  if (origin.href !== origin.origin + "/")
    throw new Error("Invalid browser origin");
  const redirect = origin.origin + "/oidc/callback";
  const pending = new Map<string, Login>();
  const sessions = new Map<string, LoginSession>();
  const assets = new Map([
    [
      "/",
      [
        "text/html; charset=utf-8",
        readFileSync(new URL("../web/index.html", import.meta.url)),
      ],
    ],
    [
      "/app.js",
      [
        "text/javascript; charset=utf-8",
        readFileSync(new URL("../web/app.js", import.meta.url)),
      ],
    ],
    [
      "/app.css",
      [
        "text/css; charset=utf-8",
        readFileSync(new URL("../web/app.css", import.meta.url)),
      ],
    ],
  ] as const);
  function cookie(req: IncomingMessage, key: string) {
    return req.headers.cookie?.match(
      new RegExp("(?:^|; )" + key + "=([A-Za-z0-9_-]{43})(?:;|$)"),
    )?.[1];
  }
  function issue(key: string, value: string, seconds: number) {
    return `${key}=${value}; Max-Age=${seconds}; Path=/; HttpOnly; SameSite=Lax`;
  }
  function requireOrigin(req: IncomingMessage) {
    if (req.headers.origin !== origin.origin)
      throw new Problem(403, "ORIGIN_REQUIRED");
  }
  function headers() {
    return {
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    };
  }
  function prune<T extends Timed>(entries: Map<string, T>) {
    for (const [id, entry] of entries)
      if (entry.expiresAt <= Date.now()) entries.delete(id);
  }
  function authorization(req: IncomingMessage) {
    if (req.headers.authorization) return req.headers.authorization;
    const id = cookie(req, sessionCookie);
    const stored = id && sessions.get(id);
    if (!stored || stored.expiresAt <= Date.now()) return undefined;
    if (req.method !== "GET" && req.method !== "HEAD") requireOrigin(req);
    return "Bearer " + stored.access;
  }

  return {
    authorization,
    async serve(req: IncomingMessage, res: ServerResponse, url: URL) {
      const asset = assets.get(url.pathname as "/" | "/app.js" | "/app.css");
      if (asset && req.method === "GET" && !url.search) {
        res
          .writeHead(200, { ...headers(), "Content-Type": asset[0] })
          .end(asset[1]);
        return true;
      }
      const redirectTo = (location: string, cookies: string[] = []) =>
        res
          .writeHead(303, {
            ...headers(),
            Location: location,
            "Set-Cookie": cookies,
          })
          .end();
      if (
        url.pathname === "/oidc/start" &&
        req.method === "GET" &&
        !url.search
      ) {
        prune(pending);
        if (pending.size >= 256) throw new Problem(429, "LOGIN_LIMIT");
        const id = nonce();
        const state = nonce();
        const verifier = nonce();
        pending.set(id, { state, verifier, expiresAt: Date.now() + 300_000 });
        const entry = new URL(config.issuer + "/protocol/openid-connect/auth");
        entry.search = new URLSearchParams({
          client_id: config.clientId,
          redirect_uri: redirect,
          response_type: "code",
          scope: "openid demo:visit",
          state,
          code_challenge_method: "S256",
          code_challenge: createHash("sha256")
            .update(verifier)
            .digest("base64url"),
        }).toString();
        redirectTo(entry.href, [issue(pendingCookie, id, 300)]);
        return true;
      }
      if (url.pathname === "/oidc/callback" && req.method === "GET") {
        const id = cookie(req, pendingCookie);
        const login = id && pending.get(id);
        if (id) pending.delete(id);
        const code = url.searchParams.get("code");
        if (
          !login ||
          login.expiresAt <= Date.now() ||
          url.searchParams.get("state") !== login.state ||
          url.searchParams.get("iss") !== config.issuer ||
          !code ||
          code.length > 2048
        )
          throw new Problem(400, "BROWSER_LOGIN_INVALID");

        prune(sessions);
        if (sessions.size >= 256) throw new Problem(429, "LOGIN_LIMIT");
        const response = await fetch(
          config.issuer + "/protocol/openid-connect/token",
          {
            method: "POST",
            signal: AbortSignal.timeout(4000),
            redirect: "error",
            body: new URLSearchParams({
              grant_type: "authorization_code",
              client_id: config.clientId,
              client_secret: config.secret,
              code,
              redirect_uri: redirect,
              code_verifier: login.verifier,
            }),
          },
        );
        const token: unknown = await response.json();
        if (
          !response.ok ||
          !object(token) ||
          typeof token.access_token !== "string" ||
          typeof token.expires_in !== "number" ||
          !Number.isInteger(token.expires_in) ||
          token.expires_in < 1
        )
          throw new Problem(401, "BROWSER_LOGIN_FAILED");
        await auth("Bearer " + token.access_token);
        const previous = cookie(req, sessionCookie);
        if (previous) sessions.delete(previous);
        const sessionId = nonce();
        const maxAge = Math.min(token.expires_in, 300);
        sessions.set(sessionId, {
          access: token.access_token,
          expiresAt: Date.now() + maxAge * 1000,
        });
        redirectTo("/", [
          issue(sessionCookie, sessionId, maxAge),
          issue(pendingCookie, "", 0),
        ]);
        return true;
      }
      if (
        url.pathname === "/oidc/session" &&
        req.method === "GET" &&
        !url.search
      ) {
        let authenticated = false;
        try {
          await auth(authorization(req));
          authenticated = true;
        } catch (error) {
          if (!(error instanceof Problem) || error.status !== 401) throw error;
        }
        res
          .writeHead(200, { ...headers(), "Content-Type": "application/json" })
          .end(JSON.stringify({ authenticated }));
        return true;
      }
      if (
        url.pathname === "/oidc/logout" &&
        req.method === "POST" &&
        !url.search
      ) {
        requireOrigin(req);
        const id = cookie(req, sessionCookie);
        if (id) sessions.delete(id);
        res
          .writeHead(204, {
            ...headers(),
            "Set-Cookie": issue(sessionCookie, "", 0),
          })
          .end();
        return true;
      }
      return false;
    },
  };
}
