import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isIP, isIPv4 } from "node:net";
import { type Session } from "./database.js";
import { loopback, object, Problem, uuid } from "./protocol.js";

export function createIdentity(
  issuer: string,
  clientId: string,
  secret: string,
) {
  const endpoint = loopback(issuer, "http:");
  if (
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    !/^\/realms\/[\w-]+$/.test(endpoint.pathname) ||
    !clientId ||
    !secret
  )
    throw new Error("Invalid demo OIDC configuration");
  return async (header: string | undefined) => {
    const token = header?.match(/^Bearer ([A-Za-z0-9._~-]{1,8192})$/i)?.[1];
    if (!token) throw new Problem(401, "AUTHENTICATION_REQUIRED");
    const claims: unknown = await fetch(
      issuer + "/protocol/openid-connect/token/introspect",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(2200),
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: secret,
          token,
          token_type_hint: "access_token",
        }),
      },
    )
      .then(async (response) => {
        if (!response.ok) throw new Error("Introspection failed");
        return response.json();
      })
      .catch(() => {
        throw new Problem(503, "IDENTITY_UNAVAILABLE");
      });
    if (
      !object(claims) ||
      claims.active !== true ||
      claims.iss !== issuer ||
      claims.client_id !== clientId ||
      claims.typ !== "Bearer" ||
      typeof claims.sub !== "string" ||
      !/^[\x21-\x7e]{1,255}$/.test(claims.sub) ||
      typeof claims.exp !== "number" ||
      claims.exp <= Math.floor(Date.now() / 1000) ||
      (claims.nbf !== undefined &&
        (typeof claims.nbf !== "number" ||
          claims.nbf > Math.floor(Date.now() / 1000))) ||
      !(Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(
        clientId,
      )
    ) {
      throw new Problem(401, "AUTHENTICATION_REQUIRED");
    }
    if (
      typeof claims.scope !== "string" ||
      !claims.scope.split(" ").includes("demo:visit")
    )
      throw new Problem(403, "VISITOR_SCOPE_REQUIRED");
    return createHash("sha256")
      .update(JSON.stringify([issuer, claims.sub]))
      .digest("hex");
  };
}

type Binding = { audience: string; tenant: string; integration: string };
export function createGrants(
  secret: string,
  tenant: string,
  integration: string,
) {
  if (!/^[a-fA-F0-9]{64}$/.test(secret) || !uuid.test(tenant) || !integration)
    throw new Error("Invalid demo grant configuration");
  const binding: Binding = {
    audience: "local-demo-gateway",
    tenant,
    integration,
  };
  const key = Buffer.from(secret, "hex");
  const sign = (payload: string) =>
    createHmac("sha256", key).update(payload).digest();
  return {
    admissionPeer(address: string | undefined) {
      if (!address || !isIP(address))
        throw new Problem(503, "PEER_UNAVAILABLE");
      const v4 = address.startsWith("::ffff:") && address.slice(7);
      const peer = v4 && isIPv4(v4) ? v4 : address;
      return sign("demo-session-admission\0" + peer).toString("hex");
    },
    issue(session: Session) {
      const expires = Math.min(
        Math.floor(session.deadline_at.getTime() / 1000),
        Math.floor(Date.now() / 1000) + 60,
      );
      const payload = Buffer.from(
        JSON.stringify({
          ...binding,
          subject: session.owner,
          session: session.id,
          generation: session.generation,
          role: session.role,
          version: session.membership_version,
          expires,
        }),
      ).toString("base64url");
      return {
        grant: payload + "." + sign(payload).toString("base64url"),
        expiresAt: new Date(expires * 1000).toISOString(),
      };
    },
    require(grant: string | undefined, session: Session) {
      const match = grant?.match(
        /^([A-Za-z0-9_-]{1,2048})\.([A-Za-z0-9_-]{43})$/,
      );
      if (
        !match?.[1] ||
        !match[2] ||
        !timingSafeEqual(sign(match[1]), Buffer.from(match[2], "base64url"))
      )
        throw new Problem(403, "GRANT_INVALID");
      let value: unknown;
      try {
        value = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"));
      } catch {
        throw new Problem(403, "GRANT_INVALID");
      }
      if (
        !object(value) ||
        value.audience !== binding.audience ||
        value.tenant !== binding.tenant ||
        value.integration !== binding.integration ||
        value.subject !== session.owner ||
        value.session !== session.id ||
        value.generation !== session.generation ||
        value.role !== session.role ||
        value.version !== session.membership_version ||
        typeof value.expires !== "number" ||
        value.expires <= Math.floor(Date.now() / 1000)
      )
        throw new Problem(403, "GRANT_REVOKED");
    },
  };
}
