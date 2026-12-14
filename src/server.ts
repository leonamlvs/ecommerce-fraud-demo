import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { browserSession } from "./browser.js";
import { ready, runView, view, type Database } from "./database.js";
import { type createGrants, type createIdentity } from "./identity.js";
import { type ProductClients } from "./products.js";
import { object, Problem, uuid, type Product } from "./protocol.js";
import {
  disputeFeedback,
  parseRun,
  policyComparison,
  policyGovernance,
  runAssessmentRetry,
  runDisputeFeedback,
  runPolicyComparison,
  runPolicyGovernance,
  scenarios,
} from "./playground.js";

const prefix = "/v1/sessions";
const expiresHeader = "X-Demo-Session-Expires-At";
function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(value));
}

function header(req: IncomingMessage, key: string) {
  const value = req.headers[key];
  return typeof value === "string" ? value : undefined;
}
const invalid = () => new Problem(400, "INVALID_REQUEST");

async function body(req: IncomingMessage) {
  if (
    header(req, "content-type")?.split(";")[0] !== "application/json" ||
    req.headers["content-encoding"]
  )
    throw new Problem(415, "JSON_REQUIRED");
  const parts: Buffer[] = [];
  let size = 0;
  for await (const data of req.iterator({ destroyOnReturn: false })) {
    const bytes = data as Buffer;
    size += bytes.length;
    if (size > 8192) throw new Problem(413, "REQUEST_TOO_LARGE");
    parts.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
  } catch {
    throw invalid();
  }
}

function routing(method: string, tail: string) {
  const match = tail.match(
    /^(?:catalog|cart|cart\/items\/([a-f0-9-]+)|assessments(?:\/([a-f0-9-]+))?)$/,
  );
  if (
    !match ||
    (match[1] && !uuid.test(match[1])) ||
    (match[2] && !uuid.test(match[2]))
  )
    return;
  if (method === "GET" && (tail === "catalog" || tail === "cart" || match[2]))
    return {
      product: (match[2] ? "fraudEngine" : "ecommerce") as Product,
      write: false,
    };
  if (method === "PUT" && match[1])
    return { product: "ecommerce" as const, write: true };
  if (method === "POST" && tail === "assessments")
    return { product: "fraudEngine" as const, write: true };
}

export function createDemoServer(
  db: Database,
  auth: ReturnType<typeof createIdentity>,
  grants: ReturnType<typeof createGrants>,
  clients: ProductClients,
  browser?: ReturnType<typeof browserSession>,
) {
  return createServer(
    { requestTimeout: 10_000, headersTimeout: 5000 },
    (req, res) => {
      void (async () => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const method = req.method ?? "";
        if (
          url.origin === "http://127.0.0.1" &&
          !url.hash &&
          (await browser?.serve(req, res, url))
        )
          return;
        if (url.origin !== "http://127.0.0.1" || url.search || url.hash)
          throw invalid();
        if (url.pathname === "/health/live" && method === "GET")
          return json(res, 200, { status: "ok" });
        const subject = await auth(
          browser ? browser.authorization(req) : header(req, "authorization"),
        );
        if (url.pathname === prefix && method === "POST") {
          const key = header(req, "idempotency-key") ?? "";
          if (!uuid.test(key)) throw invalid();
          const session = await db.create(
            subject,
            key,
            grants.admissionPeer(req.socket.remoteAddress),
          );
          return json(
            res,
            session.state === "READY" ? 200 : 202,
            view(session),
          );
        }
        const route = /^\/v1\/sessions\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
        if (!route?.[1] || !uuid.test(route[1]))
          throw new Problem(404, "NOT_FOUND");
        const sessionId = route[1];
        const tail = route[2];
        if (tail === "reset" && method === "POST") {
          const input = await body(req);
          if (
            !object(input) ||
            Object.keys(input).length !== 2 ||
            typeof input.resetId !== "string" ||
            !uuid.test(input.resetId) ||
            typeof input.expectedGeneration !== "number" ||
            !Number.isInteger(input.expectedGeneration) ||
            input.expectedGeneration < 1 ||
            input.expectedGeneration >= 2147483647
          )
            throw invalid();
          const status = await db.reset(
            subject,
            sessionId,
            input.resetId,
            input.expectedGeneration,
          );
          return json(res, status.state === "READY" ? 200 : 202, status);
        }
        const session = await db.read(subject, sessionId);
        if (tail === undefined && method === "GET")
          return json(res, 200, view(session));
        ready(session);
        if (tail === "grant" && method === "POST")
          return json(res, 200, grants.issue(session));
        grants.require(header(req, "x-demo-grant"), session);
        if (tail === "scenarios" && method === "GET")
          return json(res, 200, { scenarios });
        const runId = tail?.match(/^runs\/([a-f0-9-]+)$/)?.[1];
        if (runId && uuid.test(runId) && method === "GET")
          return json(res, 200, runView(await db.readRun(session, runId)));
        if (tail === "runs" && method === "POST") {
          if (session.role !== "participant")
            throw new Problem(403, "ROLE_FORBIDDEN");
          const input = parseRun(await body(req));
          const key = header(req, "idempotency-key") ?? "";
          if (!uuid.test(key) || !input) throw invalid();
          const started = await db.startRun(session, key, input);
          const { run } = started;
          if (!started.created)
            return json(
              res,
              run.status === "RUNNING" ? 202 : 200,
              runView(run),
            );
          const scope = {
            sessionId,
            generation: session.generation,
            runId: run.id,
          };
          async function canContinue() {
            const current = await db.read(subject, sessionId);
            return (
              !current.expired &&
              current.state === "READY" &&
              current.membership_version === session.membership_version &&
              current.generation === session.generation &&
              (await db.readRun(session, run.id)).status === "RUNNING"
            );
          }
          let outcome;
          switch (input.scenarioId) {
            case policyComparison:
              outcome = await runPolicyComparison(
                clients,
                scope,
                input.declineThreshold,
              );
              break;
            case policyGovernance:
              outcome = await runPolicyGovernance(clients, scope);
              break;
            case disputeFeedback:
              outcome = await runDisputeFeedback(clients, scope, canContinue);
              break;
            default:
              outcome = await runAssessmentRetry(clients, scope, canContinue);
          }
          const { passed, ...result } = outcome;
          const finished = await db.finishRun(session, run.id, passed, result);
          res.setHeader(expiresHeader, started.deadline.toISOString());
          return json(res, 201, runView(finished));
        }
        if (tail === "role" && method === "PUT") {
          const input = await body(req);
          if (
            !object(input) ||
            Object.keys(input).length !== 1 ||
            (input.role !== "participant" && input.role !== "viewer")
          )
            throw invalid();
          return json(
            res,
            200,
            view(
              await db.switchRole(
                subject,
                sessionId,
                session.generation,
                session.membership_version,
                input.role,
              ),
            ),
          );
        }
        const target = routing(method, tail ?? "");
        if (!target || !tail) throw new Problem(404, "NOT_FOUND");
        if (target.write && session.role !== "participant")
          throw new Problem(403, "ROLE_FORBIDDEN");
        const key = header(req, "idempotency-key");
        if (method === "POST" && (!key || !uuid.test(key))) throw invalid();
        const input = target.write ? await body(req) : undefined;
        // Recheck after reading a mutating request body. The products check generation under their own transaction as well.
        if (target.write)
          grants.require(
            header(req, "x-demo-grant"),
            ready(await db.read(subject, sessionId)),
          );
        const response = await clients.forward(
          target.product,
          sessionId,
          session.generation,
          tail,
          method,
          input,
          key,
        );
        if ([401, 403].includes(response.status) || response.status >= 500) {
          await response.body?.cancel();
          throw new Problem(503, "PRODUCT_UNAVAILABLE");
        }
        const value: unknown = await response.json();
        if (
          response.ok &&
          (target.write || tail === "catalog" || tail === "cart")
        ) {
          const deadline = await db.recordActivity(session);
          if (deadline) res.setHeader(expiresHeader, deadline.toISOString());
        }
        return json(res, response.status, value);
      })().catch((error: unknown) => {
        if (res.destroyed || res.headersSent) return;
        const problem =
          error instanceof Problem
            ? error
            : new Problem(503, "DEMO_UNAVAILABLE");
        if (problem.status === 401) res.setHeader("WWW-Authenticate", "Bearer");
        if (problem.retryAfter !== undefined)
          res.setHeader("Retry-After", String(problem.retryAfter));
        json(res, problem.status, { code: problem.code });
      });
    },
  );
}
