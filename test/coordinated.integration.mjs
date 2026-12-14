import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { request as proxyRequest, createServer } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { chromium } from "@playwright/test";
import { Pool } from "pg";
import { test } from "node:test";

const env = process.env;
const gateway = "http://127.0.0.1:" + env.DEMO_PORT;
const db = (name) => {
  assert.equal(new URL(env[name]).hostname, "127.0.0.1");
  return new Pool({ connectionString: env[name] });
};

async function eventually(value, testValue, duration = 12_000) {
  let last;
  const until = Date.now() + duration;
  do {
    last = await value();
    if (testValue(last)) return last;
    await pause(100);
  } while (Date.now() < until);
  assert.fail("Unexpected final observation: " + JSON.stringify(last));
}

async function signIn(browser, username, password) {
  const redirect = "http://127.0.0.1:9877/oidc/callback";
  const page = await browser.newPage();
  const verifier = randomBytes(48).toString("base64url");
  const state = randomUUID();
  await page.goto(
    env.DEMO_OIDC_ISSUER +
      "/protocol/openid-connect/auth?" +
      new URLSearchParams({
        client_id: env.DEMO_OIDC_CLIENT_ID,
        response_type: "code",
        redirect_uri: redirect,
        scope: "openid demo:visit",
        state,
        code_challenge_method: "S256",
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
      }),
  );
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(password);
  await page.locator("#kc-login").click();
  await page.waitForURL((url) => url.origin + url.pathname === redirect, {
    timeout: 8000,
  });
  const code = new URL(page.url()).searchParams;
  assert.equal(code.get("state"), state);
  assert(code.get("code"));
  const response = await fetch(
    env.DEMO_OIDC_ISSUER + "/protocol/openid-connect/token",
    {
      method: "POST",
      body: new URLSearchParams({
        client_id: env.DEMO_OIDC_CLIENT_ID,
        client_secret: env.DEMO_OIDC_CLIENT_SECRET,
        redirect_uri: redirect,
        grant_type: "authorization_code",
        code: code.get("code"),
        code_verifier: verifier,
      }),
    },
  );
  assert.equal(response.status, 200);
  const { access_token: token } = await response.json();
  assert(token);
  const inspected = await fetch(
    env.DEMO_OIDC_ISSUER + "/protocol/openid-connect/token/introspect",
    {
      method: "POST",
      body: new URLSearchParams({
        client_id: env.DEMO_OIDC_CLIENT_ID,
        client_secret: env.DEMO_OIDC_CLIENT_SECRET,
        token,
        token_type_hint: "access_token",
      }),
    },
  );
  assert.equal(inspected.status, 200);
  const claims = await inspected.json();
  assert.deepEqual(
    {
      active: claims.active,
      issuer: claims.iss === env.DEMO_OIDC_ISSUER,
      client: claims.client_id === env.DEMO_OIDC_CLIENT_ID,
      type: claims.typ,
      audience: (Array.isArray(claims.aud)
        ? claims.aud
        : [claims.aud]
      ).includes(env.DEMO_OIDC_CLIENT_ID),
      scope: claims.scope?.split(" ").includes("demo:visit"),
      subject:
        typeof claims.sub === "string" &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(claims.sub),
    },
    {
      active: true,
      issuer: true,
      client: true,
      type: "Bearer",
      audience: true,
      scope: true,
      subject: true,
    },
  );
  await page.close();
  return token;
}

async function request(
  origin,
  token,
  path,
  status,
  { data, method = "GET", key, grant } = {},
) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(data === undefined ? {} : { "Content-Type": "application/json" }),
      ...(key ? { "Idempotency-Key": key } : {}),
      ...(grant ? { "X-Demo-Grant": grant } : {}),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = await response.json();
  assert(
    (Array.isArray(status) ? status : [status]).includes(response.status),
    path + " returned " + response.status + " " + JSON.stringify(result),
  );
  return result;
}

async function controlToken(prefix) {
  const response = await fetch(
    env[prefix + "_ISSUER"] + "/protocol/openid-connect/token",
    {
      method: "POST",
      body: new URLSearchParams({
        client_id: env[prefix + "_CLIENT_ID"],
        client_secret: env[prefix + "_CLIENT_SECRET"],
        grant_type: "client_credentials",
        scope: "identity-audience demo:coordinate",
      }),
    },
  );
  assert.equal(response.status, 200);
  return (await response.json()).access_token;
}

const internal = "/internal/demo/coordinated/sessions/";
const payload = () => ({
  schemaVersion: 1,
  requestId: randomUUID(),
  externalOrderId: randomUUID(),
  orderVersion: 1,
  customerRef: "synthetic-visitor",
  totalMinor: 1200,
  currency: "BRL",
  payments: [
    {
      paymentId: "card-01",
      method: "CARD",
      amountMinor: 1200,
      instrumentRef: "synthetic-card-01",
    },
  ],
  context: { deviceRef: "synthetic-device-01", regionCode: "BR-SP" },
});

test(
  "integrated reset recovers an interrupted activation and fences sessions, jobs and grants",
  { timeout: 75_000 },
  async (t) => {
    const feDb = db("FE_ADMIN_DATABASE_URL");
    const ecDb = db("EC_ADMIN_DATABASE_URL");
    const demoDb = db("DEMO_DATABASE_URL");
    let coordinator;
    let workerSlots;
    let failActivation = false;
    let failPrepare = false;
    let failExpiry = false;
    const requests = [];
    const expiryFailures = [];
    const proxy = createServer((req, res) => {
      const path = req.url;
      if (path.includes("/reset/")) requests.push(path);
      if (failActivation && path.endsWith("/reset/activate")) {
        req.resume();
        return res.writeHead(503).end();
      }
      if (failPrepare && path.endsWith("/reset/prepare")) {
        req.resume();
        return res.writeHead(503).end();
      }
      if (failExpiry && path.endsWith("/expire")) {
        expiryFailures.push(path);
        req.resume();
        return res.writeHead(503).end();
      }
      const upstream = proxyRequest(
        new URL(path, env.FE_ORIGIN),
        { method: req.method, headers: req.headers },
        (response) => {
          res.writeHead(response.statusCode, response.headers);
          response.pipe(res);
        },
      );
      upstream.on("error", () => res.writeHead(503).end());
      req.pipe(upstream);
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const proxyOrigin = "http://127.0.0.1:" + proxy.address().port;
    const callback = createServer((_request, response) => {
      response
        .writeHead(200, {
          "Content-Type": "text/plain",
          "Cache-Control": "no-store",
        })
        .end("OIDC callback received");
    });
    callback.listen(9877, "127.0.0.1");
    await once(callback, "listening");
    const browser = await chromium.launch();
    async function stop() {
      if (!coordinator || coordinator.exitCode !== null) return;
      const ended = once(coordinator, "exit");
      coordinator.kill("SIGTERM");
      assert.equal((await ended)[0], 0);
    }
    async function start() {
      coordinator = spawn(process.execPath, ["dist/main.js"], {
        env: { ...env, FE_ORIGIN: proxyOrigin },
        stdio: "inherit",
      });
      await eventually(
        async () =>
          (await fetch(gateway + "/health/live").catch(() => undefined))
            ?.status,
        (s) => s === 200,
      );
    }
    t.after(async () => {
      if (workerSlots) {
        await workerSlots.query("ROLLBACK");
        workerSlots.release();
      }
      await stop();
      await browser.close();
      proxy.closeAllConnections();
      await new Promise((resolve) => proxy.close(resolve));
      callback.closeAllConnections();
      await new Promise((resolve) => callback.close(resolve));
      await Promise.all([feDb.end(), ecDb.end(), demoDb.end()]);
    });

    const [a, b, ecService, feService] = await Promise.all([
      signIn(browser, "synthetic-user", env.KEYCLOAK_SYNTHETIC_PASSWORD),
      signIn(browser, "synthetic-analyst-a", env.KEYCLOAK_OPERATOR_PASSWORD),
      controlToken("EC"),
      controlToken("FE"),
    ]);
    const get = (subject, path, status = 200) =>
      request(gateway, subject, path, status);
    const call = (subject, path, status, options) =>
      request(gateway, subject, path, status, options);
    const grant = async (subject, path) =>
      (await call(subject, path + "/grant", 200, { method: "POST" })).grant;
    await start();
    await get(undefined, "/v1/sessions/" + randomUUID(), 401);
    await get(feService, "/v1/sessions/" + randomUUID(), 401);

    // No delayed initial prepare can recreate a session after terminal expiry.
    const unopened = randomUUID();
    const earlyPrepare = {
      resetId: randomUUID(),
      generation: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    for (const [origin, token] of [
      [env.EC_ORIGIN, ecService],
      [env.FE_ORIGIN, feService],
    ]) {
      const endpoint = internal + unopened;
      await request(origin, undefined, endpoint + "/expire", 401, {
        method: "POST",
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        assert.deepEqual(
          await request(origin, token, endpoint + "/expire", 200, {
            method: "POST",
          }),
          { sessionId: unopened, state: "EXPIRED" },
        );
      }
      await request(origin, token, endpoint + "/reset/prepare", 410, {
        method: "POST",
        data: earlyPrepare,
      });
    }

    const createA = { method: "POST", key: randomUUID() };
    const [createdA, repeatedA, createdB] = await Promise.all([
      call(a, "/v1/sessions", [200, 202], createA),
      call(a, "/v1/sessions", [200, 202], createA),
      call(b, "/v1/sessions", 202, { method: "POST", key: randomUUID() }),
    ]);
    assert.equal(createdA.sessionId, repeatedA.sessionId);
    const first = "/v1/sessions/" + createdA.sessionId;
    const second = "/v1/sessions/" + createdB.sessionId;
    assert.notEqual(first, second);
    await Promise.all(
      [
        [a, first],
        [b, second],
      ].map(([user, path]) =>
        eventually(
          () => get(user, path),
          (x) => x.state === "READY",
        ),
      ),
    );
    await get(b, first, 404);
    const [grantA, grantB] = await Promise.all([
      grant(a, first),
      grant(b, second),
    ]);
    await call(a, first + "/catalog", 403, { grant: grantB });
    await call(a, first + "/catalog", 403, {
      grant: grantA.slice(0, -3) + "abc",
    });
    const firstCatalog = await call(a, first + "/catalog", 200, {
      grant: grantA,
    });
    const secondCatalog = await call(b, second + "/catalog", 200, {
      grant: grantB,
    });
    const storedCatalogSize = async (sessionId, generation) =>
      (
        await ecDb.query(
          "SELECT count(*)::int AS size FROM catalog_sku WHERE session_id=$1 AND generation=$2",
          [sessionId, generation],
        )
      ).rows[0].size;
    assert.equal(await storedCatalogSize(createdA.sessionId, 1), 8);
    assert.equal(await storedCatalogSize(createdB.sessionId, 1), 8);
    const catalogFacts = ({ items }) =>
      items.map(({ id: _id, ...facts }) => facts);
    assert.deepEqual(catalogFacts(firstCatalog), catalogFacts(secondCatalog));
    const seedItem = firstCatalog.items.find((item) => item.available >= 3);
    assert(seedItem);
    const otherSku = secondCatalog.items.find(
      (item) => item.code === seedItem.code,
    )?.id;
    const sku = seedItem.id;
    assert(otherSku && otherSku !== sku);
    const changeCart = (user, path, token, quantity, status = 200) =>
      call(
        user,
        path + "/cart/items/" + (path === first ? sku : otherSku),
        status,
        {
          grant: token,
          method: "PUT",
          data: { quantity },
        },
      );
    await changeCart(a, first, grantA, 3);
    const otherCart = await changeCart(b, second, grantB, 2);

    const scenario = "D05_ASSESSMENT";
    const governance = { scenarioId: "D08_POLICY_GOVERNANCE" };
    const dispute = { scenarioId: "D11_DISPUTE_FEEDBACK" };
    const comparisonScenario = "D09_POLICY_COMPARISON";
    const startRun = (
      user,
      path,
      grant,
      status,
      data = { scenarioId: scenario },
      key = randomUUID(),
    ) =>
      call(user, path + "/runs", status, { method: "POST", grant, data, key });
    assert.deepEqual(
      await call(a, first + "/scenarios", 200, { grant: grantA }),
      {
        scenarios: [
          { id: scenario, submissions: 5 },
          { id: governance.scenarioId },
          {
            id: comparisonScenario,
            size: 1000,
            minimumDecline: 31,
            maximumDecline: 100,
            defaultDecline: 70,
          },
          { id: dispute.scenarioId },
        ],
      },
    );
    await startRun(a, first, grantA, 400, { scenarioId: "UNKNOWN" });
    await startRun(a, first, grantA, 400, {
      scenarioId: scenario,
      submissions: 6,
    });

    const expiredRun = randomUUID();
    await demoDb.query(
      `INSERT INTO demo_run (id,session_id,generation,client_key,scenario_id,status,deadline_at)
      VALUES ($1,$2,1,$3,$4,'RUNNING',clock_timestamp()+interval '30 seconds')`,
      [expiredRun, createdA.sessionId, randomUUID(), scenario],
    );
    assert.equal(
      (await startRun(a, first, grantA, 429)).code,
      "RUN_IN_PROGRESS",
    );
    assert.equal(
      (
        await startRun(a, first, grantA, 429, {
          scenarioId: comparisonScenario,
          declineThreshold: 70,
        })
      ).code,
      "RUN_IN_PROGRESS",
    );
    await demoDb.query(
      "UPDATE demo_run SET deadline_at = clock_timestamp()-interval '1 second' WHERE id = $1",
      [expiredRun],
    );
    assert.equal(
      (await call(a, first + "/runs/" + expiredRun, 200, { grant: grantA }))
        .status,
      "EXPIRED",
    );

    const scenarioKey = randomUUID();
    const run = await startRun(
      a,
      first,
      grantA,
      201,
      { scenarioId: scenario },
      scenarioKey,
    );
    assert.equal(run.status, "PASSED");
    assert.deepEqual(run.result.metrics, {
      matchingReceipts: 5,
      distinctAssessments: 1,
      conflictingRequestRejected: true,
    });
    assert.deepEqual(
      run.result.timeline.map((event) => event.httpStatus),
      [202, 202, 202, 202, 202, 409],
    );
    assert.equal(
      (
        await feDb.query(
          `SELECT count(*)::int AS count FROM assessment_acceptance
      WHERE session_id = $1 AND generation = 1 AND external_order_id = $2`,
          [createdA.sessionId, run.runId],
        )
      ).rows[0].count,
      1,
    );
    assert.deepEqual(
      await startRun(
        a,
        first,
        grantA,
        200,
        { scenarioId: scenario },
        scenarioKey,
      ),
      run,
    );
    await call(b, second + "/runs/" + run.runId, 404, { grant: grantB });
    const compare = { scenarioId: comparisonScenario, declineThreshold: 70 };
    for (const declineThreshold of [30, 101, 70.5, "70"])
      await startRun(a, first, grantA, 400, { ...compare, declineThreshold });
    await startRun(a, first, grantA, 400, { ...compare, size: 10000 });
    assert.equal(
      (await startRun(a, first, grantA, 409, compare, scenarioKey)).code,
      "RUN_CONFLICT",
    );
    const directComparison =
      internal + createdA.sessionId + "/generations/1/policy-comparison";
    await request(env.FE_ORIGIN, undefined, directComparison, 401, {
      method: "POST",
      data: { declineThreshold: 70 },
    });
    await request(env.FE_ORIGIN, feService, directComparison, 400, {
      method: "POST",
      data: { declineThreshold: 70, aVersion: "override" },
    });
    const operationalFacts = async () =>
      (
        await feDb.query(
          `SELECT
        (SELECT count(*) FROM assessment_acceptance WHERE session_id=$1) AS assessments,
        (SELECT count(*) FROM simulation_run WHERE tenant_id=$2) AS reports,
        (SELECT count(*) FROM simulation_quota WHERE tenant_id=$2) AS quotas,
        (SELECT version FROM assessment_policy_active WHERE tenant_id=$2) AS policy`,
          [createdA.sessionId, env.DEMO_FRAUD_TENANT_ID],
        )
      ).rows[0];
    const beforeComparison = await operationalFacts();
    const comparisonKey = randomUUID();
    const baseline = await startRun(
      a,
      first,
      grantA,
      201,
      compare,
      comparisonKey,
    );
    assert.equal(baseline.status, "PASSED");
    assert.equal(baseline.declineThreshold, 70);
    assert.equal(baseline.result.comparison.seed, 42);
    assert.equal(baseline.result.comparison.size, 1000);
    assert.deepEqual(baseline.result.comparison.a.counts, {
      APPROVE: 386,
      REVIEW: 389,
      DECLINE: 225,
    });
    assert.deepEqual(baseline.result.comparison.b.confusionMatrix, {
      tp: 175,
      fp: 310,
      tn: 302,
      fn: 20,
    });
    assert.equal(baseline.result.comparison.a.distribution.length, 10);
    assert.equal(baseline.result.timeline[0].httpStatus, 200);
    assert.deepEqual(
      await startRun(a, first, grantA, 200, compare, comparisonKey),
      baseline,
    );
    assert.equal(
      (
        await startRun(
          a,
          first,
          grantA,
          409,
          { ...compare, declineThreshold: 95 },
          comparisonKey,
        )
      ).code,
      "RUN_CONFLICT",
    );
    const adjusted = await startRun(a, first, grantA, 201, {
      ...compare,
      declineThreshold: 95,
    });
    assert.equal(adjusted.status, "PASSED");
    assert.deepEqual(
      adjusted.result.comparison.a,
      baseline.result.comparison.a,
    );
    assert(
      adjusted.result.comparison.b.counts.DECLINE <
        baseline.result.comparison.b.counts.DECLINE,
    );
    assert.deepEqual(await operationalFacts(), beforeComparison);
    await call(b, second + "/runs/" + baseline.runId, 404, { grant: grantB });
    await startRun(a, first, grantA, 400, {
      ...governance,
      actor: "publisher",
    });
    const directGovernance =
      internal + createdA.sessionId + "/generations/1/policy-governance";
    await request(env.FE_ORIGIN, undefined, directGovernance, 401, {
      method: "POST",
      data: {},
    });
    await request(env.FE_ORIGIN, feService, directGovernance, 400, {
      method: "POST",
      data: { declineThreshold: 85 },
    });
    const governanceKey = randomUUID();
    const governed = await startRun(
      a,
      first,
      grantA,
      201,
      governance,
      governanceKey,
    );
    assert.equal(governed.status, "PASSED", JSON.stringify(governed.result));
    const report = governed.result.governance;
    assert.deepEqual(report.threshold, { before: 70, after: 85 });
    assert.equal(report.selfApprovalStatus, 403);
    assert.equal(report.pinned.before, "synthetic-policy-v2");
    assert.match(report.pinned.after, /^policy-/);
    assert.deepEqual(
      report.history.map(({ action, actor }) => [action, actor]),
      [
        ["CREATED", "author"],
        ["EDITED", "author"],
        ["SUBMITTED", "author"],
        ["APPROVED", "approver"],
        ["PUBLISHED", "publisher"],
      ],
    );
    assert.deepEqual(await operationalFacts(), beforeComparison);
    assert.deepEqual(
      await startRun(a, first, grantA, 200, governance, governanceKey),
      governed,
    );
    await call(b, second + "/runs/" + governed.runId, 404, { grant: grantB });
    await startRun(a, first, grantA, 400, { ...dispute, amountMinor: 999 });
    const disputeKey = randomUUID();
    const disputed = await startRun(a, first, grantA, 201, dispute, disputeKey);
    assert.equal(disputed.status, "PASSED", JSON.stringify(disputed.result));
    assert.deepEqual(disputed.result.feedback.decision, {
      value: "APPROVE",
      version: 1,
    });
    assert.deepEqual(
      disputed.result.feedback.snapshots.map(
        ({ disputes, lostDisputes, labeled, falseNegatives }) => [
          disputes,
          lostDisputes,
          labeled,
          falseNegatives,
        ],
      ),
      [
        [0, 0, 0, 0],
        [1, 0, 0, 0],
        [1, 1, 1, 1],
      ],
    );
    const directDispute =
      internal + createdA.sessionId + "/generations/1/dispute-feedback";
    const directInput = { method: "POST", data: { runId: disputed.runId } };
    await request(env.FE_ORIGIN, undefined, directDispute, 401, directInput);
    const replay = await request(
      env.FE_ORIGIN,
      feService,
      directDispute,
      200,
      directInput,
    );
    assert.equal(replay.decision.unchanged, true);
    const revisions = await feDb.query(
      `SELECT revision FROM feedback_revision WHERE session_id=$1 AND external_id=$2 ORDER BY revision`,
      [createdA.sessionId, disputed.runId],
    );
    assert.deepEqual(revisions.rows, [{ revision: 1 }, { revision: 2 }]);
    assert.deepEqual(
      await startRun(a, first, grantA, 200, dispute, disputeKey),
      disputed,
    );
    await call(b, second + "/runs/" + disputed.runId, 404, { grant: grantB });
    for (let count = 0; count < 20; count++) {
      await demoDb.query(
        `INSERT INTO demo_run (id,session_id,generation,client_key,scenario_id,status,deadline_at)
        VALUES ($1,$2,1,$3,$4,'EXPIRED',clock_timestamp())`,
        [randomUUID(), createdB.sessionId, randomUUID(), scenario],
      );
    }
    assert.equal(
      (await startRun(b, second, grantB, 429)).code,
      "RUN_QUOTA_EXCEEDED",
    );
    assert.equal(
      (await startRun(b, second, grantB, 429, compare)).code,
      "RUN_QUOTA_EXCEEDED",
    );

    const submit = (user, path, token, assessment) =>
      call(user, path + "/assessments", 202, {
        method: "POST",
        key: assessment.requestId,
        grant: token,
        data: assessment,
      });
    const bAssessment = payload();
    const bDecision = await submit(b, second, grantB, bAssessment);
    const readDecision = (user, path, token, id, status = 200) =>
      call(user, path + "/assessments/" + id, status, { grant: token });
    assert.equal(
      (
        await eventually(
          () => readDecision(b, second, grantB, bDecision.assessmentId),
          (result) => result.status === "COMPLETED",
        )
      ).decision,
      "APPROVE",
    );

    // Let the D05 assessment release its slot before holding slots for the reset case.
    const d05AssessmentId = run.result.timeline[0].assessmentId;
    assert(d05AssessmentId);
    await eventually(
      () => readDecision(a, first, grantA, d05AssessmentId),
      (result) => result.status === "COMPLETED",
    );

    // Hold worker slots so one genuinely accepted assessment is still pending when reset fences it.
    workerSlots = await feDb.connect();
    await workerSlots.query("BEGIN");
    await workerSlots.query(
      "SELECT position FROM assessment_worker_slot FOR UPDATE",
    );
    const old = await submit(a, first, grantA, payload());
    assert.equal(
      (await readDecision(a, first, grantA, old.assessmentId)).status,
      "RECEIVED",
    );

    failActivation = true;
    const reset = { resetId: randomUUID(), expectedGeneration: 1 };
    const startReset = await call(a, first + "/reset", 202, {
      method: "POST",
      data: reset,
    });
    assert.equal(startReset.generation, 2);
    await call(a, first + "/grant", 409, { method: "POST" });
    await changeCart(a, first, grantA, 4, 409);
    await eventually(
      () => get(a, first),
      (x) => x.state === "RESET_FAILED",
    );
    const snapshot = async () =>
      (
        await demoDb.query(
          "SELECT ec_phase,fe_phase,attempts FROM demo_reset WHERE session_id=$1 AND id=$2",
          [createdA.sessionId, reset.resetId],
        )
      ).rows[0];
    assert.deepEqual(await snapshot(), {
      ec_phase: 3,
      fe_phase: 2,
      attempts: 1,
    });
    assert.deepEqual(
      await call(b, second + "/cart", 200, { grant: grantB }),
      otherCart,
    );
    await request(
      env.EC_ORIGIN,
      ecService,
      internal + createdA.sessionId + "/generations/1/cart",
      409,
    );
    await request(
      env.FE_ORIGIN,
      feService,
      internal +
        createdA.sessionId +
        "/generations/1/assessments/" +
        old.assessmentId,
      409,
    );
    await request(
      env.FE_ORIGIN,
      feService,
      internal +
        createdA.sessionId +
        "/generations/2/assessments/" +
        old.assessmentId,
      409,
    );

    await stop();
    const beforeRestart = requests.length;
    failActivation = false;
    await start();
    const recovered = await eventually(
      () => get(a, first),
      (x) => x.state === "READY",
    );
    assert.equal(recovered.generation, 2);
    assert.deepEqual(await snapshot(), {
      ec_phase: 3,
      fe_phase: 3,
      attempts: 2,
    });
    assert.deepEqual(requests.slice(beforeRestart), [
      internal + createdA.sessionId + "/reset/activate",
    ]);
    assert.equal(
      (await call(a, first + "/reset", 200, { method: "POST", data: reset }))
        .resetGeneration,
      2,
    );
    await call(a, first + "/reset", 409, {
      method: "POST",
      data: { ...reset, expectedGeneration: 2 },
    });
    const fresh = await grant(a, first);
    const emptyCart = await call(a, first + "/cart", 200, { grant: fresh });
    assert.deepEqual(emptyCart.items, []);
    const recreatedCatalog = await call(a, first + "/catalog", 200, {
      grant: fresh,
    });
    assert.deepEqual(
      catalogFacts(recreatedCatalog),
      catalogFacts(firstCatalog),
    );
    assert.notEqual(
      recreatedCatalog.items.find((item) => item.code === seedItem.code)?.id,
      sku,
    );
    assert.equal(await storedCatalogSize(createdA.sessionId, 2), 8);
    await readDecision(a, first, fresh, old.assessmentId, 404);
    await call(a, first + "/runs/" + run.runId, 404, { grant: fresh });
    await call(a, first + "/runs/" + baseline.runId, 404, { grant: fresh });
    await call(a, first + "/runs/" + governed.runId, 404, { grant: fresh });
    await call(a, first + "/runs/" + disputed.runId, 404, { grant: fresh });
    await request(env.FE_ORIGIN, feService, directDispute, 409, directInput);
    await request(env.FE_ORIGIN, feService, directGovernance, 409, {
      method: "POST",
      data: {},
    });
    await request(env.FE_ORIGIN, feService, directComparison, 409, {
      method: "POST",
      data: { declineThreshold: 70 },
    });
    await call(a, first + "/cart", 403, { grant: grantA });

    await workerSlots.query("ROLLBACK");
    workerSlots.release();
    workerSlots = undefined;
    assert.deepEqual(
      (
        await feDb.query(
          "SELECT state,attempts,fence FROM assessment_execution WHERE assessment_id=$1",
          [old.assessmentId],
        )
      ).rows,
      [{ state: "FINISHED", attempts: 0, fence: null }],
    );
    assert.equal(
      (
        await feDb.query(
          "SELECT count(*)::int AS count FROM assessment_result WHERE assessment_id=$1",
          [old.assessmentId],
        )
      ).rows[0].count,
      0,
    );
    const next = await submit(a, first, fresh, payload());
    assert.equal(
      (
        await eventually(
          () => readDecision(a, first, fresh, next.assessmentId),
          (result) => result.status === "COMPLETED",
        )
      ).demoGenerationId,
      2,
    );
    assert.deepEqual(
      (
        await feDb.query(
          "SELECT pending,running FROM assessment_tenant_load WHERE tenant_id=$1",
          [env.DEMO_FRAUD_TENANT_ID],
        )
      ).rows,
      [{ pending: 0, running: 0 }],
    );

    await call(a, first + "/role", 200, {
      method: "PUT",
      grant: fresh,
      data: { role: "viewer" },
    });
    await call(a, first + "/cart", 403, { grant: fresh });
    const viewer = await grant(a, first);
    await call(a, first + "/cart", 200, { grant: viewer });
    await changeCart(a, first, viewer, 5, 403);
    await startRun(a, first, viewer, 403, compare);
    await startRun(a, first, viewer, 403, governance);
    await startRun(a, first, viewer, 403, dispute);
    await call(a, first + "/reset", 403, {
      method: "POST",
      data: { resetId: randomUUID(), expectedGeneration: 2 },
    });
    await call(a, first + "/role", 200, {
      method: "PUT",
      grant: viewer,
      data: { role: "participant" },
    });
    await call(a, first + "/cart", 403, { grant: viewer });

    await demoDb.query(
      "UPDATE demo_reset SET requested_at = clock_timestamp() - interval '1 minute' WHERE session_id = $1 AND generation = 2",
      [createdA.sessionId],
    );
    workerSlots = await feDb.connect();
    await workerSlots.query("BEGIN");
    await workerSlots.query(
      "SELECT position FROM assessment_worker_slot FOR UPDATE",
    );
    const participant = await grant(a, first);
    const pending = await submit(a, first, participant, payload());
    assert.equal(
      (await readDecision(a, first, participant, pending.assessmentId)).status,
      "RECEIVED",
    );
    failPrepare = true;
    failExpiry = true;
    const interrupted = { resetId: randomUUID(), expectedGeneration: 2 };
    await call(a, first + "/reset", 202, { method: "POST", data: interrupted });
    await eventually(
      () => get(a, first),
      (status) => status.state === "RESET_FAILED",
    );

    const localState = async (pool) =>
      (
        await pool.query(
          "SELECT state, current_generation, expires_at > clock_timestamp() AS before_absolute_deadline FROM demo_session_local WHERE session_id=$1",
          [createdA.sessionId],
        )
      ).rows[0];
    assert.deepEqual(await localState(ecDb), {
      state: "RESETTING",
      current_generation: "3",
      before_absolute_deadline: true,
    });
    assert.deepEqual(await localState(feDb), {
      state: "READY",
      current_generation: "2",
      before_absolute_deadline: true,
    });

    // Change only the coordinator's idle clock. Both products keep their absolute deadlines.
    const {
      rows: [{ expires_at: hardDeadline }],
    } = await demoDb.query(
      "UPDATE demo_session SET idle_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1 RETURNING expires_at",
      [createdA.sessionId],
    );
    assert.equal((await get(a, first)).state, "EXPIRED");
    await call(a, first + "/grant", 410, { method: "POST" });
    await call(a, first + "/reset", 410, {
      method: "POST",
      data: interrupted,
    });
    const delivery = async () =>
      (
        await demoDb.query(
          `SELECT product, delivered_at IS NOT NULL AS delivered
        FROM demo_expiry_delivery WHERE session_id=$1 ORDER BY product`,
          [createdA.sessionId],
        )
      ).rows;
    await eventually(
      delivery,
      (rows) =>
        rows.length === 2 &&
        rows[0].delivered &&
        !rows[1].delivered &&
        expiryFailures.length > 0,
    );
    assert.deepEqual(await localState(ecDb), {
      state: "EXPIRED",
      current_generation: "3",
      before_absolute_deadline: true,
    });
    assert.equal((await localState(feDb)).state, "READY");
    const pendingExecution = async () =>
      (
        await feDb.query(
          "SELECT state, attempts, fence FROM assessment_execution WHERE assessment_id=$1",
          [pending.assessmentId],
        )
      ).rows[0];
    assert.deepEqual(await pendingExecution(), {
      state: "RECEIVED",
      attempts: 0,
      fence: null,
    });

    await stop();
    failExpiry = false;
    failPrepare = false;
    await start();
    await eventually(
      delivery,
      (rows) => rows.length === 2 && rows.every(({ delivered }) => delivered),
    );
    assert.deepEqual(await localState(feDb), {
      state: "EXPIRED",
      current_generation: "2",
      before_absolute_deadline: true,
    });
    assert.deepEqual(await pendingExecution(), {
      state: "FINISHED",
      attempts: 0,
      fence: null,
    });
    assert.equal(
      (
        await feDb.query(
          "SELECT count(*)::int AS count FROM assessment_result WHERE assessment_id=$1",
          [pending.assessmentId],
        )
      ).rows[0].count,
      0,
    );
    assert.deepEqual(
      (
        await feDb.query(
          "SELECT pending,running FROM assessment_tenant_load WHERE tenant_id=$1",
          [env.DEMO_FRAUD_TENANT_ID],
        )
      ).rows,
      [{ pending: 0, running: 0 }],
    );
    for (const [origin, token, phase] of [
      [env.EC_ORIGIN, ecService, "seed"],
      [env.FE_ORIGIN, feService, "prepare"],
    ]) {
      await request(
        origin,
        token,
        internal + createdA.sessionId + "/reset/" + phase,
        410,
        {
          method: "POST",
          data: {
            resetId: interrupted.resetId,
            generation: 3,
            expiresAt: hardDeadline.toISOString(),
          },
        },
      );
    }
    await request(
      env.EC_ORIGIN,
      ecService,
      internal + createdA.sessionId + "/generations/3/cart",
      409,
    );
    await request(
      env.FE_ORIGIN,
      feService,
      internal +
        createdA.sessionId +
        "/generations/3/assessments/" +
        next.assessmentId,
      409,
    );
    assert.equal(
      (await readDecision(b, second, grantB, bDecision.assessmentId)).status,
      "COMPLETED",
    );
    assert.deepEqual(
      await call(b, second + "/cart", 200, { grant: grantB }),
      otherCart,
    );

    // The product integration tests fill the real quota. Move this disposable
    // session to the boundary to exercise the end-to-end HTTP contract.
    const quota = (generation, accepted) =>
      feDb.query(
        "UPDATE demo_assessment_usage SET accepted=$3 WHERE session_id=$1 AND generation=$2",
        [createdB.sessionId, generation, accepted],
      );
    assert.equal((await quota(1, 300)).rowCount, 1);
    const blocked = payload();
    const attempt = (status, data, key = data.requestId) =>
      call(b, second + "/assessments", status, {
        method: "POST",
        key,
        grant: grantB,
        data,
      });
    assert.deepEqual(await attempt(429, blocked), {
      code: "ASSESSMENT_GENERATION_QUOTA_EXCEEDED",
    });
    assert.deepEqual(await attempt(202, bAssessment, randomUUID()), bDecision);
    assert.equal((await quota(0, 900)).rowCount, 1);
    assert.deepEqual(await attempt(429, blocked), {
      code: "ASSESSMENT_SESSION_QUOTA_EXCEEDED",
    });
    assert.equal(
      (
        await feDb.query(
          "SELECT count(*)::int AS count FROM assessment_acceptance WHERE session_id=$1 AND external_order_id=$2",
          [createdB.sessionId, blocked.externalOrderId],
        )
      ).rows[0].count,
      0,
    );

    const retained = createdA.sessionId;
    const scopedRows = async () => {
      const [demo, ec, fe] = await Promise.all([
        demoDb.query("SELECT id FROM demo_session WHERE id=$1", [retained]),
        ecDb.query(
          "SELECT session_id FROM demo_session_local WHERE session_id=$1",
          [retained],
        ),
        feDb.query(
          "SELECT session_id FROM demo_session_local WHERE session_id=$1",
          [retained],
        ),
      ]);
      return [demo.rowCount, ec.rowCount, fe.rowCount];
    };
    assert.deepEqual(await scopedRows(), [1, 1, 1]);
    const retainedDeadline = new Date(
      Date.now() - 25 * 60 * 60_000,
    ).toISOString();
    await Promise.all([
      demoDb.query(
        "UPDATE demo_session SET expires_at=$2, idle_expires_at=$2 WHERE id=$1",
        [retained, retainedDeadline],
      ),
      ecDb.query(
        "UPDATE demo_session_local SET expires_at=$2, coordinated_expires_at=$2 WHERE session_id=$1",
        [retained, retainedDeadline],
      ),
      feDb.query(
        "UPDATE demo_session_local SET expires_at=$2, expired_at=$2 WHERE session_id=$1",
        [retained, retainedDeadline],
      ),
    ]);
    await eventually(
      scopedRows,
      (rows) => rows.every((count) => count === 0),
      18_000,
    );
    for (const [pool, tables] of [
      [demoDb, ["demo_run", "demo_reset", "demo_expiry_delivery"]],
      [
        ecDb,
        [
          "catalog_sku",
          "inventory",
          "cart",
          "catalog_cache_revision",
          "demo_coordinated_reset",
        ],
      ],
      [
        feDb,
        [
          "assessment_acceptance",
          "assessment_execution",
          "assessment_result",
          "assessment_snapshot",
          "outbox_delivery",
          "kafka_stream_counter",
          "review_case",
          "demo_assessment_usage",
          "demo_coordinated_reset",
        ],
      ],
    ]) {
      for (const table of tables) {
        const { rowCount } = await pool.query(
          `SELECT session_id FROM ${table} WHERE session_id=$1`,
          [retained],
        );
        assert.equal(rowCount, 0, table);
      }
    }
    for (const [origin, token] of [
      [env.EC_ORIGIN, ecService],
      [env.FE_ORIGIN, feService],
    ]) {
      await request(
        origin,
        token,
        internal + retained + "/reset/prepare",
        410,
        {
          method: "POST",
          data: {
            resetId: reset.resetId,
            generation: 1,
            expiresAt: retainedDeadline,
          },
        },
      );
    }
    await get(a, first, 404);
    assert.deepEqual(
      await call(b, second + "/cart", 200, { grant: grantB }),
      otherCart,
    );
    assert.equal(
      (await readDecision(b, second, grantB, bDecision.assessmentId)).status,
      "COMPLETED",
    );
  },
);
