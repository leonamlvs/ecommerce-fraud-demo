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

async function fixture(t) {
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
  const clients = {
    forward() {
      assert.fail("Admission should never call a product");
    },
  };
  const databases = [createDatabase(first), createDatabase(second)];
  for (const db of databases) {
    const server = createDemoServer(db, auth, grants, clients);
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }

  function send(
    path,
    { subject, key, data, ip = "127.0.0.2", replica = 0, spoof } = {},
  ) {
    return new Promise((resolve, reject) => {
      const headers = { Connection: "close" };
      if (subject) headers.Authorization = "Bearer " + subject;
      if (key) headers["Idempotency-Key"] = key;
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
          method: "POST",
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
