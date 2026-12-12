import { createDatabase, createPool } from "./database.js";
import { createGrants, createIdentity } from "./identity.js";
import { productClients, resetWorker } from "./products.js";
import { browserSession } from "./browser.js";
import { createDemoServer } from "./server.js";

function env(name: string) {
  const value = process.env[name];
  if (!value) throw new Error("Missing " + name);
  return value;
}

if (process.env.NODE_ENV === "production")
  throw new Error("The coordinator runs in local environments");
const port = Number(process.env.DEMO_PORT ?? 53008);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error("Invalid demo port");
const oidc = {
  issuer: env("DEMO_OIDC_ISSUER"),
  clientId: env("DEMO_OIDC_CLIENT_ID"),
  secret: env("DEMO_OIDC_CLIENT_SECRET"),
};
const auth = createIdentity(oidc.issuer, oidc.clientId, oidc.secret);
const browser =
  port === 9877
    ? browserSession({ ...oidc, origin: "http://127.0.0.1:9877" }, auth)
    : undefined;
const grants = createGrants(
  env("DEMO_GRANT_SECRET"),
  env("DEMO_FRAUD_TENANT_ID"),
  env("DEMO_INTEGRATION_ID"),
);
const configurations = (prefix: string) => ({
  origin: env(prefix + "_ORIGIN"),
  issuer: env(prefix + "_ISSUER"),
  clientId: env(prefix + "_CLIENT_ID"),
  secret: env(prefix + "_CLIENT_SECRET"),
});
const clients = productClients({
  ecommerce: configurations("EC"),
  fraudEngine: configurations("FE"),
});
const pool = createPool(env("DEMO_DATABASE_URL"));
pool.on("error", () => console.warn("Demo coordinator database unavailable"));
await pool.query(
  "SELECT 'demo_session'::regclass, 'demo_run'::regclass, 'demo_session_admission'::regclass, 'demo_expiry_delivery'::regclass",
);
const db = createDatabase(pool);
const server = createDemoServer(db, auth, grants, clients, browser);
const stop = resetWorker(db, clients);
server.listen(port, "127.0.0.1");
function shutdown() {
  server.close(() => {
    void stop().finally(() => pool.end());
  });
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
