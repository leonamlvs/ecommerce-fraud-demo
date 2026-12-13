import {
  products,
  stages,
  type Product,
  type Stage,
  loopback,
  object,
  Problem,
} from "./protocol.js";
import type { Claim, Database } from "./database.js";

export type ServiceConfig = {
  origin: string;
  issuer: string;
  clientId: string;
  secret: string;
};

function service(config: ServiceConfig) {
  const origin = loopback(config.origin, "http:");
  const issuer = loopback(config.issuer, "http:");
  if (
    origin.pathname !== "/" ||
    origin.search ||
    issuer.search ||
    origin.username ||
    origin.password ||
    issuer.username ||
    issuer.password ||
    !/^\/realms\/[\w-]+$/.test(issuer.pathname) ||
    !config.clientId ||
    !config.secret
  )
    throw new Error("Invalid coordinator product configuration");
  let token: { value: string; refreshAt: number } | undefined;
  let acquiring: Promise<string> | undefined;
  const authenticate = async () => {
    const response = await fetch(
      issuer.href + "/protocol/openid-connect/token",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(2200),
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.secret,
          grant_type: "client_credentials",
          scope: "identity-audience demo:coordinate",
        }),
      },
    );
    if (!response.ok) throw new Problem(503, "PRODUCT_IDENTITY_UNAVAILABLE");
    const info: unknown = await response.json();
    if (
      !object(info) ||
      typeof info.access_token !== "string" ||
      typeof info.expires_in !== "number"
    )
      throw new Problem(503, "PRODUCT_IDENTITY_UNAVAILABLE");
    token = {
      value: info.access_token,
      refreshAt: Date.now() + 1000 * Math.max(0, info.expires_in - 10),
    };
    return token.value;
  };
  return async (path: string, method: string, data?: unknown, key?: string) => {
    const access =
      token && token.refreshAt > Date.now()
        ? token.value
        : await (acquiring ??= authenticate().finally(() => {
            acquiring = undefined;
          }));
    const headers = new Headers({ Authorization: "Bearer " + access });
    if (key) headers.set("Idempotency-Key", key);
    if (data !== undefined) headers.set("Content-Type", "application/json");
    const response = await fetch(
      new URL("/internal/demo/coordinated/sessions/" + path, origin),
      {
        method,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(4000),
        body: data === undefined ? undefined : JSON.stringify(data),
      },
    );
    if (response.status === 401 && token?.value === access) token = undefined;
    return response;
  };
}

export function productClients(config: Record<Product, ServiceConfig>) {
  const clients = {
    ecommerce: service(config.ecommerce),
    fraudEngine: service(config.fraudEngine),
  };
  return {
    async expire(product: Product, sessionId: string) {
      const response = await clients[product](sessionId + "/expire", "POST");
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Problem(503, "PRODUCT_EXPIRY_UNAVAILABLE");
      }
      const result: unknown = await response.json();
      if (
        !object(result) ||
        result.sessionId !== sessionId ||
        result.state !== "EXPIRED"
      )
        throw new Problem(503, "INVALID_PRODUCT_RECEIPT");
    },
    forward(
      product: Product,
      sessionId: string,
      generation: number,
      suffix: string,
      method: string,
      data?: unknown,
      key?: string,
    ) {
      return clients[product](
        sessionId + "/generations/" + generation + "/" + suffix,
        method,
        data,
        key,
      );
    },
    async phase(product: Product, claim: Claim, phase: Stage) {
      const {
        session_id: sessionId,
        id: resetId,
        generation,
        expires_at,
      } = claim;
      const response = await clients[product](
        sessionId + "/reset/" + phase,
        "POST",
        {
          resetId,
          generation,
          expiresAt: expires_at.toISOString(),
        },
      );
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Problem(503, "PRODUCT_PHASE_UNAVAILABLE");
      }
      const result: unknown = await response.json();
      if (
        !object(result) ||
        result.sessionId !== sessionId ||
        result.resetId !== resetId ||
        result.generation !== generation ||
        result.phase !== phase
      )
        throw new Problem(503, "INVALID_PRODUCT_RECEIPT");
    },
  };
}
export type ProductClients = ReturnType<typeof productClients>;

function poll(cycle: () => Promise<void>, interval = 250) {
  let current: Promise<void> | undefined;
  const timer = setInterval(() => {
    current ??= cycle()
      .catch(() => console.warn("Demo coordinator will retry"))
      .finally(() => {
        current = undefined;
      });
  }, interval);
  return async () => {
    clearInterval(timer);
    await current;
  };
}

export function resetWorker(db: Database, service: ProductClients) {
  async function cycle() {
    const claim = await db.claim();
    if (!claim) return;
    try {
      for (const [index, stage] of stages.entries()) {
        for (const product of products) {
          const progress =
            product === "ecommerce" ? claim.ec_phase : claim.fe_phase;
          if (progress > index) continue;
          await service.phase(product, claim, stage);
          if (!(await db.acknowledge(claim, product, index + 1))) return;
        }
      }
      await db.settle(claim, true);
    } catch {
      await db.settle(claim, false);
    }
  }

  const workers = [
    poll(db.expire),
    poll(db.purgeExpired, 5000),
    poll(cycle),
    ...products.map((product) =>
      poll(async () => {
        const claim = await db.claimExpiry(product);
        if (!claim) return;
        try {
          await service.expire(product, claim.session_id);
        } catch {
          await db.settleExpiry(claim, false);
          return;
        }
        await db.settleExpiry(claim, true);
      }),
    ),
  ];
  return async () => {
    await Promise.all(workers.map((stop) => stop()));
  };
}
