import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { test } from "node:test";
import { Pool } from "pg";
import { createDatabase, createPool, migrate } from "../dist/database.js";
import { createGrants } from "../dist/identity.js";
import { Problem } from "../dist/protocol.js";
import { createDemoServer } from "../dist/server.js";

const local = process.env.DEMO_DATABASE_URL;
const owner = () => randomBytes(32).toString("hex");

async function fixture(
  t,
  forward = () => assert.fail("Unexpected product call"),
) {
  const base = createPool(local);
  const schema = "admission_" + randomUUID().replaceAll("-", "");
  await base.query("CREATE SCHEMA " + schema);
  const makePool = () =>
    new Pool({ connectionString: local, options: "-c search_path=" + schema });
  const first = makePool();
  const second = makePool();
  const servers = [];
  t.after(async () => {
    try {
      await Promise.all(
        servers.map(
          (server) => new Promise((resolve) => server.close(resolve)),
        ),
      );
      await Promise.all([first.end(), second.end()]);
      await base.query("DROP SCHEMA " + schema + " CASCADE");
    } finally {
      await base.end();
    }
  });
  await migrate(first);
  const grants = createGrants(owner(), randomUUID(), "admission-test");
  const auth = async (header) => {
    const subject = header?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
    if (!subject) throw new Problem(401, "AUTHENTICATION_REQUIRED");
    return subject;
  };
  const clients = { forward };
  const databases = [createDatabase(first), createDatabase(second)];
  for (const db of databases) {
    const server = createDemoServer(db, auth, grants, clients);
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }

  function send(
    path,
    {
      subject,
      key,
      data,
      ip = "127.0.0.2",
      replica = 0,
      spoof,
      method = "POST",
      grant,
    } = {},
  ) {
    return new Promise((resolve, reject) => {
      const headers = { Connection: "close" };
      if (subject) headers.Authorization = "Bearer " + subject;
      if (key) headers["Idempotency-Key"] = key;
      if (grant) headers["X-Demo-Grant"] = grant;
      if (spoof) {
        headers["X-Forwarded-For"] = spoof;
        headers.Forwarded = "for=" + spoof;
      }
      const body = data === undefined ? undefined : JSON.stringify(data);
      if (body) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = Buffer.byteLength(body);
      }
      const req = request(
        {
          method,
          hostname: "127.0.0.1",
          port: servers[replica].address().port,
          localAddress: ip,
          headers,
          path,
        },
        async (res) => {
          try {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            resolve({
              status: res.statusCode,
              retry: res.headers["retry-after"],
              expires: res.headers["x-demo-session-expires-at"],
              body: JSON.parse(Buffer.concat(chunks).toString()),
            });
          } catch (error) {
            reject(error);
          }
        },
      ).on("error", reject);
      req.setTimeout(5000, () =>
        req.destroy(new Error("Admission request timed out")),
      );
      req.end(body);
    });
  }

  return {
    db: databases[0],
    pool: first,
    grants,
    send,
    open: (options) => send("/v1/sessions", { key: randomUUID(), ...options }),
    reset: (id, expectedGeneration, resetId, options) =>
      send("/v1/sessions/" + id + "/reset", {
        ...options,
        data: { resetId, expectedGeneration },
      }),
  };
}

function throttled(result, code, maximum) {
  assert.equal(result.status, 429);
  assert.deepEqual(result.body, { code });
  if (maximum !== undefined)
    assert(
      Number.isInteger(Number(result.retry)) &&
        Number(result.retry) >= 1 &&
        Number(result.retry) <= maximum,
    );
}

test(
  "the rolling peer limit is durable, ignores forwarded headers and permits idempotent replay",
  { timeout: 20_000 },
  async (t) => {
    const { db, pool, grants, open } = await fixture(t);
    const subject = owner();
    const key = randomUUID();
    assert.equal((await open({ key })).status, 401);
    const [first, replay] = await Promise.all([
      open({ subject, key }),
      open({ subject, key, replica: 1, spoof: "192.0.2.10" }),
    ]);
    assert.equal(first.status, 202);
    assert.equal(replay.body.sessionId, first.body.sessionId);
    const attempts = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        open({
          subject: owner(),
          replica: index % 2,
          spoof: "192.0.2." + (20 + index),
        }),
      ),
    );
    assert.equal(attempts.filter((result) => result.status === 202).length, 2);
    for (const rejected of attempts.filter((result) => result.status !== 202))
      throttled(rejected, "SESSION_RATE_LIMIT", 600);
    assert.equal(
      (await open({ subject, key, replica: 1 })).body.sessionId,
      first.body.sessionId,
    );
    assert.equal(
      (await open({ subject: owner(), ip: "127.0.0.3" })).status,
      202,
    );
    const admissions = await pool.query(
      "SELECT peer, count(*)::int AS count FROM demo_session_admission GROUP BY peer",
    );
    assert.deepEqual(
      admissions.rows.sort((a, b) => b.count - a.count),
      [
        { peer: grants.admissionPeer("127.0.0.2"), count: 3 },
        { peer: grants.admissionPeer("127.0.0.3"), count: 1 },
      ],
    );
    const old = await pool.query(
      "UPDATE demo_session_admission SET admitted_at = statement_timestamp() - interval '10 minutes' WHERE session_id = $1",
      [first.body.sessionId],
    );
    assert.equal(old.rowCount, 1);
    await db.expire();
    assert.equal(
      (
        await pool.query(
          "SELECT 1 FROM demo_session_admission WHERE session_id = $1",
          [first.body.sessionId],
        )
      ).rowCount,
      0,
    );
    assert.equal((await open({ subject: owner(), replica: 1 })).status, 202);
    assert.equal(
      (await open({ subject, key })).body.sessionId,
      first.body.sessionId,
    );
  },
);

test(
  "only accepted session activity renews the shared idle deadline up to the hard expiry",
  { timeout: 20_000 },
  async (t) => {
    let productCalls = 0;
    const { db, pool, open, send } = await fixture(
      t,
      (_product, _id, _generation, tail) => {
        productCalls++;
        return Response.json(
          {},
          { status: tail.startsWith("cart/") ? 422 : 200 },
        );
      },
    );
    const subject = owner();
    const key = randomUUID();
    const opened = await open({ subject, key });
    const id = opened.body.sessionId;
    const path = "/v1/sessions/" + id;
    const timestamps = async () =>
      (
        await pool.query(
          `SELECT expires_at, idle_expires_at, clock_timestamp() AS now
         FROM demo_session WHERE id = $1`,
          [id],
        )
      ).rows[0];
    const initial = await timestamps();
    assert.equal(initial.expires_at - initial.idle_expires_at, 90 * 60_000);
    assert.equal(opened.body.expiresAt, initial.idle_expires_at.toISOString());
    await pool.query(
      `UPDATE demo_session SET state = 'READY',
        idle_expires_at = clock_timestamp() + interval '45 seconds' WHERE id = $1`,
      [id],
    );
    const aged = await timestamps();
    assert.equal(
      (await send(path, { subject, method: "GET", replica: 1 })).status,
      200,
    );
    assert.equal((await open({ subject, key, replica: 1 })).body.sessionId, id);
    const issued = await send(path + "/grant", { subject });
    assert.equal(issued.status, 200);
    assert.equal(
      Date.parse(issued.body.expiresAt),
      Math.floor(aged.idle_expires_at.getTime() / 1000) * 1000,
    );
    const grant = issued.body.grant;
    const get = (tail, options = {}) =>
      send(path + "/" + tail, { subject, grant, method: "GET", ...options });
    assert.equal((await get("catalog", { grant: "forged" })).status, 403);
    assert.equal((await get("catalog", { subject: owner() })).status, 404);
    assert.equal((await get("scenarios")).status, 200);
    assert.equal((await get("assessments/" + randomUUID())).status, 200);
    assert.equal(
      (
        await send(path + "/cart/items/" + randomUUID(), {
          subject,
          grant,
          method: "PUT",
          data: { quantity: -1 },
        })
      ).status,
      422,
    );
    assert.equal(productCalls, 2);
    assert.deepEqual(
      (await timestamps()).idle_expires_at,
      aged.idle_expires_at,
    );

    const catalog = await get("catalog", { replica: 1 });
    assert.equal(catalog.status, 200);
    const active = await timestamps();
    assert(Date.parse(catalog.expires) - aged.now >= 30 * 60_000);
    assert.equal(catalog.expires, active.idle_expires_at.toISOString());
    assert.deepEqual(active.expires_at, initial.expires_at);

    await pool.query(
      "UPDATE demo_session SET expires_at = clock_timestamp() + interval '20 seconds' WHERE id = $1",
      [id],
    );
    const capped = await get("cart");
    const hard = (await timestamps()).expires_at;
    assert.equal(capped.expires, hard.toISOString());
    assert.equal(
      (await db.read(subject, id)).deadline_at.toISOString(),
      hard.toISOString(),
    );
    await pool.query("ALTER TABLE demo_session DROP COLUMN idle_expires_at");
    await migrate(pool);
    assert.deepEqual((await timestamps()).idle_expires_at, hard);
    await migrate(pool);
    assert.deepEqual((await timestamps()).idle_expires_at, hard);
  },
);

test(
  "an idle session frees capacity, revokes its grant and cannot complete an in-progress reset",
  { timeout: 20_000 },
  async (t) => {
    const { db, pool, open, reset, send } = await fixture(t);
    const subject = owner();
    const key = randomUUID();
    const {
      body: { sessionId: id },
    } = await open({ subject, key });
    const path = "/v1/sessions/" + id;
    await pool.query("UPDATE demo_session SET state = 'READY' WHERE id = $1", [
      id,
    ]);
    const oldGrant = (await send(path + "/grant", { subject })).body.grant;
    const ready = await db.read(subject, id);
    const resetId = randomUUID();
    assert.equal((await reset(id, 1, resetId, { subject })).status, 202);
    const claim = await db.claim();
    assert.equal(claim.id, resetId);
    assert.equal(await db.recordActivity(ready), undefined);

    await pool.query(
      "UPDATE demo_session SET idle_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
      [id],
    );
    for (const ip of ["127.0.0.41", "127.0.0.42", "127.0.0.43", "127.0.0.44"])
      assert.equal((await open({ subject, ip, replica: 1 })).status, 202);
    assert.equal(
      (await send(path + "/grant", { subject, replica: 1 })).status,
      410,
    );
    assert.equal(
      (await send(path + "/cart", { subject, method: "GET", grant: oldGrant }))
        .status,
      410,
    );
    assert.equal(
      (await reset(id, 1, resetId, { subject, replica: 1 })).status,
      410,
    );
    assert.equal((await open({ subject, key })).body.state, "EXPIRED");
    assert.equal(await db.acknowledge(claim, "ecommerce", 1), false);
    await db.settle(claim, true);
    await db.expire();
    await db.expire();
    const expired = await db.read(subject, id);
    assert.equal(expired.state, "EXPIRED");
    assert.equal(expired.generation, 2);
    assert.equal(expired.membership_version, 3);
    assert.equal(
      await db.finishRun(ready, randomUUID(), true, {}).catch((e) => e.code),
      "RUN_NO_LONGER_ACTIVE",
    );

    await pool.query("DROP TABLE demo_expiry_delivery");
    await migrate(pool);
    await migrate(pool);
    const oldLease = await db.claimExpiry("ecommerce");
    assert.equal(oldLease.session_id, id);
    assert.equal(await db.claimExpiry("ecommerce"), undefined);
    const fraud = await db.claimExpiry("fraudEngine");
    assert.equal(fraud.session_id, id);
    await db.settleExpiry(fraud, true);
    await pool.query(
      "UPDATE demo_expiry_delivery SET next_attempt = clock_timestamp() WHERE session_id = $1 AND product = 'ecommerce'",
      [id],
    );
    const renewedLease = await db.claimExpiry("ecommerce");
    assert.notEqual(renewedLease.lease, oldLease.lease);
    await db.settleExpiry(oldLease, true);
    assert.deepEqual(
      (
        await pool.query(
          "SELECT delivered_at, lease FROM demo_expiry_delivery WHERE session_id = $1 AND product = 'ecommerce'",
          [id],
        )
      ).rows,
      [{ delivered_at: null, lease: renewedLease.lease }],
    );
    await db.settleExpiry(renewedLease, true);
    assert.equal(await db.claimExpiry("ecommerce"), undefined);
    assert.equal(await db.claimExpiry("fraudEngine"), undefined);
  },
);

test(
  "scenario upgrades preserve D05, D08 and D09 executions",
  { timeout: 20_000 },
  async (t) => {
    const { db, pool, open } = await fixture(t);
    const subject = owner();
    const {
      body: { sessionId },
    } = await open({ subject });
    await pool.query(`
      ALTER TABLE demo_run DROP CONSTRAINT demo_run_scenario_arguments;
      ALTER TABLE demo_run DROP COLUMN decline_threshold;
      ALTER TABLE demo_run ADD CHECK (scenario_id = 'D05_ASSESSMENT');
    `);
    const id = randomUUID();
    const result = {
      metrics: {
        matchingReceipts: 5,
        distinctAssessments: 1,
        conflictingRequestRejected: true,
      },
      timeline: [],
    };
    await pool.query(
      `INSERT INTO demo_run (id,session_id,generation,client_key,scenario_id,status,deadline_at,result)
       VALUES ($1,$2,1,$3,'D05_ASSESSMENT','PASSED',statement_timestamp(),$4)`,
      [id, sessionId, randomUUID(), result],
    );
    await migrate(pool);
    await migrate(pool);
    const session = await db.read(subject, sessionId);
    const prior = await db.readRun(session, id);
    assert.equal(prior.scenario_id, "D05_ASSESSMENT");
    assert.equal(prior.decline_threshold, null);
    assert.equal(prior.status, "PASSED");
    assert.deepEqual(prior.result, result);

    await pool.query(`
      ALTER TABLE demo_run DROP CONSTRAINT demo_run_scenario_arguments;
      ALTER TABLE demo_run ADD CONSTRAINT demo_run_scenario_input CHECK (
        (scenario_id IN ('D05_ASSESSMENT','D08_POLICY_GOVERNANCE') AND decline_threshold IS NULL) OR
        (scenario_id = 'D09_POLICY_COMPARISON' AND decline_threshold IS NOT NULL
           AND decline_threshold BETWEEN 31 AND 100)
      );
    `);
    const comparison = randomUUID();
    await pool.query(
      `INSERT INTO demo_run (id,session_id,generation,client_key,scenario_id,decline_threshold,status,deadline_at)
       VALUES ($1,$2,1,$3,'D09_POLICY_COMPARISON',95,'EXPIRED',statement_timestamp())`,
      [comparison, sessionId, randomUUID()],
    );
    const governance = randomUUID();
    await pool.query(
      `INSERT INTO demo_run (id,session_id,generation,client_key,scenario_id,status,deadline_at)
       VALUES ($1,$2,1,$3,'D08_POLICY_GOVERNANCE','EXPIRED',statement_timestamp())`,
      [governance, sessionId, randomUUID()],
    );
    await migrate(pool);
    await migrate(pool);
    assert.equal((await db.readRun(session, comparison)).decline_threshold, 95);
    assert.equal(
      (await db.readRun(session, governance)).scenario_id,
      "D08_POLICY_GOVERNANCE",
    );
    assert.deepEqual((await db.readRun(session, id)).result, result);
  },
);

test(
  "retention removes one expired context and preserves recent and active sessions",
  { timeout: 20_000 },
  async (t) => {
    const { db, pool, open, send } = await fixture(t);
    const subject = owner();
    const key = randomUUID();
    const old = (await open({ subject, key })).body.sessionId;
    const recent = (await open({ subject })).body.sessionId;
    const active = (await open({ subject })).body.sessionId;
    await pool.query(
      `UPDATE demo_session SET expires_at = statement_timestamp() - interval '24 hours',
        idle_expires_at = statement_timestamp() - interval '25 hours' WHERE id = $1`,
      [old],
    );
    await pool.query(
      "UPDATE demo_session SET idle_expires_at = statement_timestamp() - interval '23 hours' WHERE id = $1",
      [recent],
    );
    await db.expire();
    await pool.query(
      `INSERT INTO demo_run (id, session_id, generation, client_key, scenario_id, status, deadline_at)
      VALUES ($1,$2,1,$3,'D05_ASSESSMENT','EXPIRED',clock_timestamp())`,
      [randomUUID(), old, randomUUID()],
    );
    await db.purgeExpired();
    await db.purgeExpired();
    await Promise.all(
      [
        "demo_session_admission",
        "demo_run",
        "demo_reset",
        "demo_expiry_delivery",
      ].map(async (table) => {
        const result = await pool.query(
          `SELECT session_id FROM ${table} WHERE session_id = $1`,
          [old],
        );
        assert.equal(result.rowCount, 0);
      }),
    );
    assert.equal(
      (await send("/v1/sessions/" + old, { subject, method: "GET" })).status,
      404,
    );
    assert.equal((await db.read(subject, recent)).state, "EXPIRED");
    assert.equal((await db.read(subject, active)).state, "PROVISIONING");
    assert.notEqual(
      (await open({ subject, key, ip: "127.0.0.42" })).body.sessionId,
      old,
    );
  },
);

test(
  "distinct owners and peers share the ten-session cap while an account keeps its own smaller limit",
  { timeout: 20_000 },
  async (t) => {
    const { pool, open } = await fixture(t);
    const subject = owner();
    const account = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        open({
          subject,
          replica: index % 2,
          ip: "127.0.0." + (10 + index),
        }),
      ),
    );
    assert.equal(account.filter((result) => result.status === 202).length, 4);
    for (const rejected of account.filter((result) => result.status !== 202))
      throttled(rejected, "SESSION_LIMIT");
    const others = await Promise.all(
      Array.from({ length: 9 }, (_, index) =>
        open({
          subject: owner(),
          replica: index % 2,
          ip: "127.0.0." + (20 + index),
        }),
      ),
    );
    assert.equal(others.filter((result) => result.status === 202).length, 6);
    for (const rejected of others.filter((result) => result.status !== 202))
      throttled(rejected, "SESSION_CAPACITY");
    for (const table of [
      "demo_session",
      "demo_reset",
      "demo_session_admission",
    ])
      assert.equal(
        (await pool.query("SELECT count(*)::int AS count FROM " + table))
          .rows[0].count,
        10,
      );

    const expired = account.find((result) => result.status === 202).body
      .sessionId;
    await pool.query(
      "UPDATE demo_session SET expires_at = statement_timestamp() - interval '1 second' WHERE id = $1",
      [expired],
    );
    assert.equal(
      (await open({ subject: owner(), ip: "127.0.0.30" })).status,
      202,
    );
    throttled(
      await open({ subject: owner(), ip: "127.0.0.31" }),
      "SESSION_CAPACITY",
    );
  },
);

test(
  "reset cooldown tracks new intents, allows replay and stops at three resets per session",
  { timeout: 20_000 },
  async (t) => {
    const { pool, open, reset } = await fixture(t);
    const subject = owner();
    const {
      body: { sessionId: id },
    } = await open({ subject });
    const ready = () =>
      pool.query("UPDATE demo_session SET state = 'READY' WHERE id = $1", [id]);
    const age = (generation) =>
      pool.query(
        "UPDATE demo_reset SET requested_at = statement_timestamp() - interval '1 minute' WHERE session_id = $1 AND generation = $2",
        [id, generation],
      );
    await ready();
    const firstReset = randomUUID();
    const first = await reset(id, 1, firstReset, { subject });
    assert.equal(first.status, 202);
    assert.equal(first.body.resetGeneration, 2);
    assert.equal(
      (await reset(id, 1, firstReset, { subject, replica: 1 })).body
        .resetGeneration,
      2,
    );
    await ready();
    await pool.query(
      "UPDATE demo_reset SET next_attempt = statement_timestamp() - interval '2 minutes' WHERE session_id = $1 AND generation = 2",
      [id],
    );
    throttled(
      await reset(id, 2, randomUUID(), { subject, replica: 1 }),
      "RESET_RATE_LIMIT",
      60,
    );

    await age(2);
    const contenders = await Promise.all(
      [0, 1].map((replica) => reset(id, 2, randomUUID(), { subject, replica })),
    );
    assert.deepEqual(
      contenders.map((result) => result.status).sort(),
      [202, 409],
    );
    await ready();
    await age(3);
    assert.equal(
      (await reset(id, 3, randomUUID(), { subject })).body.resetGeneration,
      4,
    );
    await ready();
    await age(4);
    throttled(
      await reset(id, 4, randomUUID(), { subject }),
      "RESET_QUOTA_EXCEEDED",
    );
    assert.equal(
      (await reset(id, 1, firstReset, { subject, replica: 1 })).status,
      200,
    );
    await pool.query("ALTER TABLE demo_reset DROP COLUMN requested_at");
    await migrate(pool);
    const history = await pool.query(
      "SELECT generation, requested_at FROM demo_reset WHERE session_id = $1 ORDER BY generation",
      [id],
    );
    assert.deepEqual(
      history.rows.map(({ generation }) => generation),
      [1, 2, 3, 4],
    );
    assert(
      history.rows.every(({ requested_at }) => requested_at instanceof Date),
    );
    await migrate(pool);
    assert.deepEqual(
      (
        await pool.query(
          "SELECT generation, requested_at FROM demo_reset WHERE session_id = $1 ORDER BY generation",
          [id],
        )
      ).rows,
      history.rows,
    );
  },
);
