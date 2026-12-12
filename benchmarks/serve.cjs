const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { join } = require("node:path");
const { createRequire } = require("node:module");
const { monitorEventLoopDelay } = require("node:perf_hooks");
const { writeFile } = require("node:fs/promises");

const [suite, arm, ec, fe, output] = process.argv.slice(2);
const api = (root, file) => require(join(root, "apps/api/dist", file));
const requireEC = createRequire(join(ec, "apps/api/package.json"));
const endpoint = "http://127.0.0.1:";
const queue = `SELECT order_id FROM benchmark_risk_link
  WHERE session_id = '00000000-0000-0000-0000-000000000000' AND generation = 0
    AND integration_id = 'synthetic' AND tenant_id = '00000000-0000-0000-0000-000000000042'
    AND next_at <= clock_timestamp()
  ORDER BY next_at, order_id LIMIT 4 FOR UPDATE SKIP LOCKED`;
const expected = [50, 150, 200, 300];
let db, cache, app, baseline;
const requests = { warm: 0, measure: 0, failed: 0, inFlight: 0, peak: 0 };
const database = { queries: 0, catalog: 0, inventory: 0 };
const cacheReads = { hits: 0, misses: 0 };
const decisions = {};
const providerStatuses = {};
const delay = monitorEventLoopDelay({ resolution: 10 });
let measurement;
let measuredUntil;
let coldMs;

async function handleQueue() {
  const result = await db.transaction((tx) => tx.raw(queue));
  const ids = result.rows.map(({ order_id }) => Number(order_id));
  assert.equal(ids.length, 4);
  assert(
    ids.every((id, index) => id % 50 === 0 && (!index || id > ids[index - 1])),
  );
}

async function setupQueue() {
  await db.raw("DROP INDEX IF EXISTS benchmark_risk_pending");
  if (arm === "index") {
    await db.raw(`CREATE INDEX benchmark_risk_pending
      ON benchmark_risk_link (session_id, generation, next_at, order_id) WHERE next_at IS NOT NULL`);
  }
  await db.raw("ANALYZE benchmark_risk_link");
  const ids = (await db.raw(queue)).rows.map(({ order_id }) =>
    Number(order_id),
  );
  assert.deepEqual(ids, expected);
  const plans = await db.transaction(async (tx) => {
    const read = (
      await tx.raw("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + queue)
    ).rows[0];
    await tx.raw("SAVEPOINT write_probe");
    const write = (
      await tx.raw(`EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON)
      UPDATE benchmark_risk_link SET next_at = clock_timestamp() + interval '6 seconds'
      WHERE order_id IN (50, 100, 150, 200)`)
    ).rows[0];
    await tx.raw("ROLLBACK TO SAVEPOINT write_probe");
    return { read, write };
  });
  const bytes = (
    await db.raw("SELECT pg_indexes_size('benchmark_risk_link') AS bytes")
  ).rows[0].bytes;
  await writeFile(
    output + ".plans.json",
    JSON.stringify({ ...plans, indexBytes: Number(bytes) }),
  );
}

async function setupCatalog() {
  const { trace } = requireEC("@opentelemetry/api");
  const { createApp } = api(ec, "app.js");
  const { createStorefrontStore } = api(ec, "storefront/store.js");
  if (arm === "redis") {
    cache = api(ec, "storefront/catalog-cache.js").createCatalogCache(
      process.env.BENCH_REDIS_URL,
      "bench-" + process.pid,
    );
    for (let retries = 0; !cache.available() && retries < 60; retries++)
      await new Promise((done) => setTimeout(done, 50));
    assert(cache.available());
    const get = cache.get.bind(cache);
    cache.get = async (...args) => {
      const result = await get(...args);
      cacheReads[result ? "hits" : "misses"]++;
      return result;
    };
  }
  const config = {
    checkReadiness: async () => {},
    logger: requireEC("pino")({ level: "silent" }),
    tracer: trace.getTracer("catalog-benchmark"),
  };
  const testApp = createApp({
    ...config,
    storefront: createStorefrontStore(db, "standalone", cache),
  });
  app = testApp.listen(31603, "127.0.0.1");
  await once(app, "listening");
  const started = performance.now();
  baseline = await catalog();
  coldMs = performance.now() - started;
  assert.equal(baseline.items.length, 6);
  assert(baseline.items.every(({ available }) => available >= 0));
  assert.deepEqual(await catalog(), baseline);
  cacheReads.hits = cacheReads.misses = 0;
}

async function catalog() {
  const response = await fetch(endpoint + "31603/v1/catalog?limit=6");
  assert.equal(response.status, 200);
  return response.json();
}

function evaluator() {
  const { evaluateSnapshot } = api(fe, "assessments/evaluation.js");
  const { demoTenants } = api(fe, "assessments/policy-v1.js");
  const { providerPipelineVersion, providerPolicy } = api(
    fe,
    "assessments/policy-v2.js",
  );
  const { assessmentLimits } = api(fe, "persistence/assessment-work.js");
  const choices = [
    "synthetic-normal",
    "synthetic-bureau-adverse",
    "synthetic-normal",
    "synthetic-bureau-rate-limited",
  ];
  return async (index, measured) => {
    const snapshot = {
      assessment_id: "e5c011c4-57de-4ede-93dc-77dcc37f3a02",
      request_id: "synthetic-request",
      external_order_id: "synthetic-order",
      order_version: "1",
      tenant_id: demoTenants.a,
      session_id: "00000000-0000-0000-0000-000000000000",
      generation: "0",
      orders_last_hour: index === 2 ? "6" : "1",
      pipeline_version: providerPipelineVersion,
      provider_concurrency: Number(arm),
      policy_version: providerPolicy.version,
      policy_definition: providerPolicy.definition,
      traceparent: null,
      payload: {
        schemaVersion: 1,
        requestId: "synthetic-request",
        externalOrderId: "synthetic-order",
        orderVersion: 1,
        currency: "BRL",
        totalMinor: 1500,
        customerRef: choices[index],
        payments: [
          {
            paymentId: "synthetic-payment",
            method: "CARD",
            amountMinor: 1500,
            instrumentRef:
              index === 1 ? "synthetic-risk-blocked" : "synthetic-card-1",
          },
        ],
        context: { deviceRef: "synthetic-device-01" },
      },
    };
    const result = await evaluateSnapshot(snapshot, {
      expiresAt: performance.now() + assessmentLimits.evaluationMs,
      signal: AbortSignal.timeout(assessmentLimits.evaluationMs),
      attempt: 1,
      canStart: async () => true,
    });
    const decision = result.outcome.decision ?? result.outcome.status;
    assert.equal(decision, ["APPROVE", "DECLINE", "REVIEW", "ERROR"][index]);
    assert.equal(result.providers.length, 3);
    assert.equal(
      result.providers.filter(({ status }) => status === "RATE_LIMITED").length,
      Number(index === 3),
    );
    if (measured) {
      decisions[decision] = (decisions[decision] ?? 0) + 1;
      for (const { status } of result.providers)
        providerStatuses[status] = (providerStatuses[status] ?? 0) + 1;
    }
  };
}

async function main() {
  if (suite !== "B03")
    db = requireEC("knex")({
      client: "pg",
      connection: process.env.BENCH_DB_URL,
      pool: { min: 0, max: 12 },
    });
  db?.on("query", ({ sql }) => {
    if (!measurement) return;
    database.queries++;
    database.catalog += Number(sql.includes('"catalog_product" as "product"'));
    database.inventory += Number(sql.includes('"inventory"'));
  });
  if (suite === "B01") await setupQueue();
  if (suite === "B02") await setupCatalog();
  const run =
    suite === "B03"
      ? evaluator()
      : suite === "B01"
        ? handleQueue
        : async () => assert.deepEqual(await catalog(), baseline);

  delay.enable();
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, endpoint + "31602");
    if (path.pathname === "/ready") return res.writeHead(204).end();
    if (path.pathname !== "/sample") return res.writeHead(404).end();
    const measured = req.headers["x-benchmark-phase"] === "measure";
    if (measured && !measurement) {
      measurement = {
        cpu: process.cpuUsage(),
        start: performance.now(),
        rss: process.memoryUsage.rss(),
      };
      cacheReads.hits = cacheReads.misses = 0;
      delay.reset();
    }
    requests.inFlight++;
    if (measured) requests.peak = Math.max(requests.peak, requests.inFlight);
    try {
      await run(Number(path.searchParams.get("case")), measured);
      requests[measured ? "measure" : "warm"]++;
      res.writeHead(204).end();
    } catch (error) {
      requests.failed++;
      console.error(error.message);
      res.writeHead(500).end();
    } finally {
      if (measured)
        measuredUntil = {
          seconds: (performance.now() - measurement.start) / 1000,
          cpu: process.cpuUsage(measurement.cpu),
          rss: process.memoryUsage.rss(),
          eventLoopP95Ms: delay.percentile(95) / 1e6,
        };
      requests.inFlight--;
    }
  });
  server.listen(31602, "127.0.0.1");
  await once(server, "listening");
  const stop = async () => {
    await new Promise((resolve) => server.close(resolve));
    delay.disable();
    if (app) {
      app.closeIdleConnections();
      await new Promise((resolve) => app.close(resolve));
    }
    cache?.close();
    await db?.destroy();
    await writeFile(
      output + ".server.json",
      JSON.stringify(
        {
          suite,
          arm,
          requests,
          database,
          cacheReads,
          decisions,
          providerStatuses,
          coldMs,
          catalogDigest:
            baseline &&
            createHash("sha256").update(JSON.stringify(baseline)).digest("hex"),
          measurement: measuredUntil,
        },
        null,
        2,
      ),
    );
  };
  process.once(
    "SIGTERM",
    () =>
      void stop().catch((error) => {
        console.error(error);
        process.exitCode = 1;
      }),
  );
}
main().catch(async (error) => {
  console.error(error);
  cache?.close();
  app?.close();
  await db?.destroy();
  process.exitCode = 1;
});
