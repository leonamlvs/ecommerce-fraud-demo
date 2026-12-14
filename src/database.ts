import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import {
  assessmentRetry,
  disputeFeedback,
  policyComparison,
  policyComparisonLimits,
  policyGovernance,
  type RunInput,
  type RunResult,
} from "./playground.js";
import {
  loopback,
  Problem,
  products,
  type Product,
  type Role,
  type State,
} from "./protocol.js";

export function createPool(value: string) {
  const url = loopback(value, "postgresql:");
  if (url.search || url.pathname !== "/demo")
    throw new Error("The coordinator requires its own demo database");
  return new Pool({
    connectionString: url.href,
    statement_timeout: 3500,
    connectionTimeoutMillis: 2500,
  });
}

export async function migrate(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('demo-schema',0))",
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS demo_session (
        id uuid PRIMARY KEY,
        owner text NOT NULL CHECK (owner ~ '^[0-9a-f]{64}$'),
        create_key uuid NOT NULL,
        generation integer NOT NULL CHECK (generation >= 1),
        state text NOT NULL CHECK (state IN ('PROVISIONING','READY','RESETTING','RESET_FAILED','EXPIRED')),
        role text NOT NULL DEFAULT 'participant' CHECK (role IN ('participant','viewer')),
        membership_version integer NOT NULL DEFAULT 1 CHECK (membership_version >= 1),
        expires_at timestamptz NOT NULL,
        UNIQUE(owner, create_key)
      );
      CREATE INDEX IF NOT EXISTS demo_sessions_by_owner ON demo_session (owner, expires_at);
      ALTER TABLE demo_session ADD COLUMN IF NOT EXISTS idle_expires_at timestamptz;
      UPDATE demo_session SET idle_expires_at = least(expires_at, statement_timestamp() + interval '30 minutes')
        WHERE idle_expires_at IS NULL;
      ALTER TABLE demo_session ALTER COLUMN idle_expires_at SET NOT NULL;
      CREATE INDEX IF NOT EXISTS demo_session_deadlines
        ON demo_session (least(expires_at, idle_expires_at)) WHERE state <> 'EXPIRED';
      CREATE INDEX IF NOT EXISTS demo_session_retention
        ON demo_session (least(expires_at, idle_expires_at), id) WHERE state = 'EXPIRED';
      DROP INDEX IF EXISTS demo_live_sessions;
      CREATE TABLE IF NOT EXISTS demo_session_admission (
        session_id uuid PRIMARY KEY REFERENCES demo_session(id) ON DELETE CASCADE,
        peer text NOT NULL CHECK (peer ~ '^[0-9a-f]{64}$'),
        admitted_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS demo_session_admission_peer ON demo_session_admission (peer, admitted_at);
      CREATE INDEX IF NOT EXISTS demo_session_admission_expiry ON demo_session_admission (admitted_at);
      CREATE TABLE IF NOT EXISTS demo_reset (
        session_id uuid NOT NULL REFERENCES demo_session(id),
        id uuid NOT NULL,
        generation integer NOT NULL CHECK (generation >= 1),
        ec_phase integer NOT NULL DEFAULT 0 CHECK (ec_phase BETWEEN 0 AND 3),
        fe_phase integer NOT NULL DEFAULT 0 CHECK (fe_phase BETWEEN 0 AND 3),
        attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
        lease uuid,
        lease_until timestamptz,
        next_attempt timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY(session_id, id),
        UNIQUE(session_id, generation),
        CHECK ((lease IS NULL) = (lease_until IS NULL))
      );
      ALTER TABLE demo_reset ADD COLUMN IF NOT EXISTS requested_at timestamptz;
      UPDATE demo_reset SET requested_at = least(next_attempt, clock_timestamp()) WHERE requested_at IS NULL;
      ALTER TABLE demo_reset ALTER COLUMN requested_at SET DEFAULT clock_timestamp(),
        ALTER COLUMN requested_at SET NOT NULL;
      CREATE INDEX IF NOT EXISTS demo_reset_work ON demo_reset (next_attempt) WHERE attempts < 5;
      CREATE TABLE IF NOT EXISTS demo_run (
        id uuid PRIMARY KEY,
        session_id uuid NOT NULL REFERENCES demo_session(id),
        generation integer NOT NULL CHECK (generation >= 1),
        client_key uuid NOT NULL,
        scenario_id text NOT NULL,
        status text NOT NULL CHECK (status IN ('RUNNING','PASSED','FAILED','EXPIRED')),
        started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        deadline_at timestamptz NOT NULL,
        result jsonb,
        UNIQUE(session_id, generation, client_key),
        CHECK ((status IN ('PASSED','FAILED')) = (result IS NOT NULL))
      );
      ALTER TABLE demo_run ADD COLUMN IF NOT EXISTS decline_threshold smallint;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_constraint
          WHERE conrelid = 'demo_run'::regclass AND conname = 'demo_run_scenario_arguments') THEN
          ALTER TABLE demo_run DROP CONSTRAINT IF EXISTS demo_run_scenario_id_check;
          ALTER TABLE demo_run DROP CONSTRAINT IF EXISTS demo_run_scenario_configuration;
          ALTER TABLE demo_run DROP CONSTRAINT IF EXISTS demo_run_scenario_input;
          ALTER TABLE demo_run ADD CONSTRAINT demo_run_scenario_arguments CHECK (
            (scenario_id IN ('${assessmentRetry}', '${policyGovernance}', '${disputeFeedback}') AND decline_threshold IS NULL) OR
            (scenario_id = '${policyComparison}' AND decline_threshold IS NOT NULL
              AND decline_threshold BETWEEN ${policyComparisonLimits.minimumDecline} AND ${policyComparisonLimits.maximumDecline})
          );
        END IF;
      END $$;
      CREATE UNIQUE INDEX IF NOT EXISTS demo_run_active ON demo_run(session_id) WHERE status = 'RUNNING';
      CREATE TABLE IF NOT EXISTS demo_expiry_delivery (
        session_id uuid NOT NULL REFERENCES demo_session(id),
        product text NOT NULL CHECK (product IN ('ecommerce', 'fraudEngine')),
        next_attempt timestamptz NOT NULL DEFAULT clock_timestamp(),
        lease uuid,
        delivered_at timestamptz,
        PRIMARY KEY (session_id, product),
        CHECK (delivered_at IS NULL OR lease IS NULL)
      );
      CREATE INDEX IF NOT EXISTS demo_expiry_delivery_pending
        ON demo_expiry_delivery (product, next_attempt, session_id) WHERE delivered_at IS NULL;
    `);
    await client.query(
      `INSERT INTO demo_expiry_delivery (session_id, product)
       SELECT id, destination.product FROM demo_session CROSS JOIN unnest($1::text[]) AS destination(product)
       WHERE state = 'EXPIRED' AND expires_at > statement_timestamp()
       ON CONFLICT DO NOTHING`,
      [products],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

type Session = {
  id: string;
  owner: string;
  generation: number;
  state: State;
  role: Role;
  membership_version: number;
  deadline_at: Date;
  expired: boolean;
};
type Operation = {
  session_id: string;
  id: string;
  generation: number;
  ec_phase: number;
  fe_phase: number;
  attempts: number;
};
export type Claim = Operation & { expires_at: Date; lease: string };
type ExpiryClaim = { session_id: string; product: Product; lease: string };
export type { Session };

type Run = {
  id: string;
  generation: number;
  scenario_id: string;
  decline_threshold: number | null;
  status: "RUNNING" | "PASSED" | "FAILED" | "EXPIRED";
  started_at: Date;
  deadline_at: Date;
  result: RunResult | null;
};

export function runView(run: Run) {
  return {
    runId: run.id,
    generation: run.generation,
    scenarioId: run.scenario_id,
    ...(run.decline_threshold === null
      ? {}
      : { declineThreshold: run.decline_threshold }),
    status: run.status,
    startedAt: run.started_at,
    deadlineAt: run.deadline_at,
    result: run.result,
  };
}

const deadline = (prefix = "") =>
  `least(${prefix}expires_at, ${prefix}idle_expires_at)`;
const selection = `*, ${deadline()} AS deadline_at, ${deadline()} <= clock_timestamp() AS expired`;
const renewIdle = `idle_expires_at = least(expires_at,
  greatest(idle_expires_at, clock_timestamp() + interval '30 minutes'))`;
const inProgress = "('PROVISIONING','RESETTING','RESET_FAILED')";

function required<T>(row: T | undefined): T {
  if (!row) throw new Problem(404, "SESSION_NOT_FOUND");
  return row;
}

function live(session: Session) {
  if (session.expired || session.state === "EXPIRED")
    throw new Problem(410, "SESSION_EXPIRED");
  return session;
}

export function ready(session: Session) {
  live(session);
  if (session.state !== "READY") throw new Problem(409, "SESSION_NOT_READY");
  return session;
}

export function view(session: Session) {
  return {
    sessionId: session.id,
    generation: session.generation,
    role: session.role,
    state: session.expired ? "EXPIRED" : session.state,
    expiresAt: session.deadline_at.toISOString(),
  };
}

export function createDatabase(pool: Pool) {
  async function transaction<T>(effect: (client: PoolClient) => Promise<T>) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await effect(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async function owned(
    client: Pool | PoolClient,
    subject: string,
    sessionId: string,
    lock = false,
  ) {
    return required(
      (
        await client.query<Session>(
          lock
            ? `WITH locked AS MATERIALIZED (
                SELECT * FROM demo_session WHERE owner = $1 AND id = $2 FOR UPDATE
              ) SELECT ${selection} FROM locked`
            : `SELECT ${selection} FROM demo_session WHERE owner = $1 AND id = $2`,
          [subject, sessionId],
        )
      ).rows[0],
    );
  }
  async function newOperation(
    client: PoolClient,
    sessionId: string,
    resetId: string,
    generation: number,
  ) {
    await client.query(
      "INSERT INTO demo_reset (session_id,id,generation) VALUES ($1,$2,$3)",
      [sessionId, resetId, generation],
    );
  }
  async function resumeExhausted(client: PoolClient, session: Session) {
    if (!session.expired && session.state === "RESET_FAILED") {
      await client.query(
        `
        UPDATE demo_reset SET attempts = 0, lease = NULL, lease_until = NULL
        WHERE session_id = $1 AND generation = $2 AND attempts = 5
          AND next_attempt <= clock_timestamp()
          AND (lease_until IS NULL OR lease_until <= clock_timestamp())
      `,
        [session.id, session.generation],
      );
    }
  }
  return {
    read: (subject: string, sessionId: string) =>
      owned(pool, subject, sessionId),
    recordActivity(session: Session) {
      return transaction(async (client) => {
        const current = await owned(client, session.owner, session.id, true);
        if (
          current.expired ||
          current.state !== "READY" ||
          current.generation !== session.generation ||
          current.membership_version !== session.membership_version
        )
          return;
        const {
          rows: [updated],
        } = await client.query<Session>(
          `UPDATE demo_session SET ${renewIdle}
          WHERE id = $1 AND ${deadline()} > clock_timestamp() RETURNING ${selection}`,
          [session.id],
        );
        return updated?.deadline_at;
      });
    },
    create(subject: string, key: string, peer: string) {
      return transaction(async (client) => {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('demo-session-admission',0))",
        );
        const prior = (
          await client.query<Session>(
            `SELECT ${selection} FROM demo_session WHERE owner = $1 AND create_key = $2`,
            [subject, key],
          )
        ).rows[0];
        if (prior) {
          const existing = await owned(client, subject, prior.id, true);
          if (existing.generation === 1)
            await resumeExhausted(client, existing);
          return existing;
        }
        const limits = required(
          (
            await client.query<{ owner_full: boolean; global_full: boolean }>(
              `SELECT count(*) FILTER (WHERE owner = $1) >= 4 AS owner_full,
              count(*) >= 10 AS global_full FROM demo_session
              WHERE state <> 'EXPIRED' AND ${deadline()} > statement_timestamp()`,
              [subject],
            )
          ).rows[0],
        );
        if (limits.owner_full) throw new Problem(429, "SESSION_LIMIT");
        if (limits.global_full) throw new Problem(429, "SESSION_CAPACITY");
        const rate = (
          await client.query<{ retry_after: number }>(
            `SELECT greatest(1, ceil(extract(epoch FROM
               min(admitted_at) + interval '10 minutes' - statement_timestamp())))::integer AS retry_after
             FROM demo_session_admission WHERE peer = $1
               AND admitted_at > statement_timestamp() - interval '10 minutes'
             HAVING count(*) >= 3`,
            [peer],
          )
        ).rows[0];
        if (rate)
          throw new Problem(429, "SESSION_RATE_LIMIT", rate.retry_after);
        const id = randomUUID();
        const session = required(
          (
            await client.query<Session>(
              `INSERT INTO demo_session (id,owner,create_key,generation,state,expires_at,idle_expires_at)
           VALUES ($1,$2,$3,1,'PROVISIONING',
             date_trunc('milliseconds', statement_timestamp()) + interval '2 hours',
             date_trunc('milliseconds', statement_timestamp()) + interval '30 minutes')
           RETURNING ${selection}`,
              [id, subject, key],
            )
          ).rows[0],
        );
        await client.query(
          "INSERT INTO demo_session_admission (session_id, peer) VALUES ($1, $2)",
          [id, peer],
        );
        await newOperation(client, id, randomUUID(), 1);
        return session;
      });
    },
    reset(
      subject: string,
      sessionId: string,
      resetId: string,
      expectedGeneration: number,
    ) {
      return transaction(async (client) => {
        const session = live(await owned(client, subject, sessionId, true));
        if (session.role !== "participant")
          throw new Problem(403, "ROLE_FORBIDDEN");
        const previous = (
          await client.query<Operation>(
            "SELECT * FROM demo_reset WHERE session_id = $1 AND id = $2",
            [sessionId, resetId],
          )
        ).rows[0];
        if (previous) {
          if (previous.generation !== expectedGeneration + 1)
            throw new Problem(409, "RESET_CONFLICT");
          if (previous.generation === session.generation)
            await resumeExhausted(client, session);
          return {
            ...view(session),
            resetId,
            resetGeneration: previous.generation,
          };
        }
        ready(session);
        if (session.generation !== expectedGeneration)
          throw new Problem(409, "RESET_CONFLICT");
        if (session.generation >= 4)
          throw new Problem(429, "RESET_QUOTA_EXCEEDED");
        const recentReset = (
          await client.query<{ retry_after: number }>(
            `SELECT greatest(1, ceil(extract(epoch FROM
              requested_at + interval '1 minute' - statement_timestamp())))::integer AS retry_after
              FROM demo_reset WHERE session_id = $1 AND generation = $2 AND generation > 1
                AND requested_at > statement_timestamp() - interval '1 minute'`,
            [sessionId, expectedGeneration],
          )
        ).rows[0];
        if (recentReset)
          throw new Problem(429, "RESET_RATE_LIMIT", recentReset.retry_after);
        const generation = expectedGeneration + 1;
        const {
          rows: [updated],
        } = await client.query<Session>(
          `UPDATE demo_session SET generation = $2, state = 'RESETTING',
            membership_version = membership_version + 1, ${renewIdle}
            WHERE id = $1 AND ${deadline()} > clock_timestamp() RETURNING ${selection}`,
          [sessionId, generation],
        );
        if (!updated) throw new Problem(410, "SESSION_EXPIRED");
        await newOperation(client, sessionId, resetId, generation);
        await client.query(
          "UPDATE demo_run SET status = 'EXPIRED' WHERE session_id = $1 AND status = 'RUNNING'",
          [sessionId],
        );
        return { ...view(updated), resetId, resetGeneration: generation };
      });
    },
    switchRole(
      subject: string,
      sessionId: string,
      generation: number,
      version: number,
      role: Role,
    ) {
      return transaction(async (client) => {
        const session = ready(await owned(client, subject, sessionId, true));
        if (
          session.generation !== generation ||
          session.membership_version !== version
        )
          throw new Problem(403, "GRANT_REVOKED");
        const {
          rows: [updated],
        } = await client.query<Session>(
          `UPDATE demo_session SET role = $2,
            membership_version = membership_version + 1, ${renewIdle}
            WHERE id = $1 AND ${deadline()} > clock_timestamp() RETURNING ${selection}`,
          [sessionId, role],
        );
        if (!updated) throw new Problem(410, "SESSION_EXPIRED");
        return updated;
      });
    },
    startRun(session: Session, key: string, input: RunInput) {
      return transaction(async (client) => {
        const current = ready(
          await owned(client, session.owner, session.id, true),
        );
        if (
          current.generation !== session.generation ||
          current.membership_version !== session.membership_version ||
          current.role !== "participant"
        )
          throw new Problem(403, "GRANT_REVOKED");
        await client.query(
          `UPDATE demo_run SET status = 'EXPIRED' WHERE session_id = $1 AND status = 'RUNNING'
          AND deadline_at <= clock_timestamp()`,
          [session.id],
        );
        const prior = (
          await client.query<Run>(
            `SELECT * FROM demo_run WHERE session_id = $1 AND generation = $2 AND client_key = $3`,
            [session.id, session.generation, key],
          )
        ).rows[0];
        if (prior) {
          if (
            prior.scenario_id !== input.scenarioId ||
            prior.decline_threshold !== input.declineThreshold
          )
            throw new Problem(409, "RUN_CONFLICT");
          return { run: prior, created: false as const };
        }
        const limits = (
          await client.query<{ active: boolean; full: boolean }>(
            `SELECT count(*) >= 20 AS full,
          coalesce(bool_or(status = 'RUNNING'), false) AS active FROM demo_run WHERE session_id = $1`,
            [session.id],
          )
        ).rows[0];
        if (limits?.full || limits?.active)
          throw new Problem(
            429,
            limits.full ? "RUN_QUOTA_EXCEEDED" : "RUN_IN_PROGRESS",
          );
        const {
          rows: [updated],
        } = await client.query<Session>(
          `UPDATE demo_session SET ${renewIdle}
            WHERE id = $1 AND ${deadline()} > clock_timestamp() RETURNING ${selection}`,
          [session.id],
        );
        if (!updated) throw new Problem(410, "SESSION_EXPIRED");
        const run = required(
          (
            await client.query<Run>(
              `INSERT INTO demo_run (id,session_id,generation,client_key,scenario_id,decline_threshold,status,deadline_at)
          VALUES ($1,$2,$3,$4,$5,$6,'RUNNING',least($7::timestamptz, clock_timestamp() + interval '30 seconds')) RETURNING *`,
              [
                randomUUID(),
                session.id,
                session.generation,
                key,
                input.scenarioId,
                input.declineThreshold,
                updated.deadline_at,
              ],
            )
          ).rows[0],
        );
        return { run, created: true as const, deadline: updated.deadline_at };
      });
    },
    async readRun(session: Session, runId: string) {
      const {
        rows: [run],
      } = await pool.query<Run>(
        `SELECT id,generation,scenario_id,decline_threshold,started_at,deadline_at,result,
        CASE WHEN status = 'RUNNING' AND deadline_at <= clock_timestamp() THEN 'EXPIRED' ELSE status END AS status
        FROM demo_run WHERE session_id = $1 AND generation = $2 AND id = $3`,
        [session.id, session.generation, runId],
      );
      if (!run) throw new Problem(404, "RUN_NOT_FOUND");
      return run;
    },
    finishRun(
      session: Session,
      runId: string,
      passed: boolean,
      result: RunResult,
    ) {
      return transaction(async (client) => {
        const current = await owned(client, session.owner, session.id, true);
        if (
          current.expired ||
          current.state !== "READY" ||
          current.generation !== session.generation ||
          current.membership_version !== session.membership_version
        )
          throw new Problem(409, "RUN_NO_LONGER_ACTIVE");
        const {
          rows: [run],
        } = await client.query<Run>(
          `UPDATE demo_run SET status = $4, result = $5
          WHERE session_id = $1 AND generation = $2 AND id = $3 AND status = 'RUNNING'
            AND deadline_at > clock_timestamp() RETURNING *`,
          [
            session.id,
            session.generation,
            runId,
            passed ? "PASSED" : "FAILED",
            result,
          ],
        );
        if (!run) throw new Problem(409, "RUN_NO_LONGER_ACTIVE");
        return run;
      });
    },
    async claim() {
      const lease = randomUUID();
      const { rows } = await pool.query<Claim>(
        `
        WITH candidate AS (
          SELECT r.session_id,r.id,s.expires_at FROM demo_reset r
          JOIN demo_session s ON s.id = r.session_id AND s.generation = r.generation
          WHERE s.state IN ${inProgress} AND ${deadline("s.")} > clock_timestamp()
            AND r.next_attempt <= clock_timestamp() AND r.attempts < 5
            AND (r.lease_until IS NULL OR r.lease_until <= clock_timestamp())
          ORDER BY r.next_attempt, r.session_id LIMIT 1 FOR UPDATE OF r SKIP LOCKED
        )
        UPDATE demo_reset r SET attempts = r.attempts + 1, lease = $1,
          lease_until = clock_timestamp() + interval '15 seconds'
        FROM candidate c WHERE r.session_id = c.session_id AND r.id = c.id
        RETURNING r.*,c.expires_at
      `,
        [lease],
      );
      return rows[0];
    },
    async acknowledge(claim: Claim, product: Product, phase: number) {
      const field = product === "ecommerce" ? "ec_phase" : "fe_phase";
      const { rowCount } = await pool.query(
        `
        UPDATE demo_reset r SET ${field} = $4, lease_until = clock_timestamp() + interval '15 seconds'
        FROM demo_session s WHERE r.session_id = $1 AND r.id = $2 AND r.lease = $3
          AND r.lease_until > clock_timestamp() AND r.${field} = $4 - 1
          AND s.id = r.session_id AND s.generation = r.generation
          AND ${deadline("s.")} > clock_timestamp() AND s.state IN ${inProgress}
      `,
        [claim.session_id, claim.id, claim.lease, phase],
      );
      return rowCount === 1;
    },
    settle(claim: Claim, completed: boolean) {
      return transaction(async (client) => {
        const session = (
          await client.query<Session>(
            `SELECT ${selection} FROM demo_session WHERE id = $1 AND generation = $2 FOR UPDATE`,
            [claim.session_id, claim.generation],
          )
        ).rows[0];
        if (
          !session ||
          session.expired ||
          session.state === "EXPIRED" ||
          session.state === "READY"
        )
          return;
        const { rowCount } = await client.query(
          `
          UPDATE demo_reset SET lease = NULL, lease_until = NULL,
            next_attempt = clock_timestamp() + ($4 * interval '1 second')
          WHERE session_id = $1 AND id = $2 AND lease = $3 AND lease_until > clock_timestamp()
            AND (NOT $5::boolean OR (ec_phase = 3 AND fe_phase = 3))
        `,
          [
            claim.session_id,
            claim.id,
            claim.lease,
            completed ? 0 : Math.min(30, 2 ** claim.attempts),
            completed,
          ],
        );
        if (rowCount !== 1) return;
        await client.query(
          `UPDATE demo_session SET state = $2 WHERE id = $1 AND ${deadline()} > clock_timestamp()`,
          [claim.session_id, completed ? "READY" : "RESET_FAILED"],
        );
      });
    },
    async claimExpiry(product: Product) {
      const {
        rows: [claim],
      } = await pool.query<ExpiryClaim>(
        `WITH candidate AS (
           SELECT session_id FROM demo_expiry_delivery
           WHERE product = $1 AND delivered_at IS NULL AND next_attempt <= statement_timestamp()
           ORDER BY next_attempt, session_id LIMIT 1 FOR UPDATE SKIP LOCKED
         )
         UPDATE demo_expiry_delivery d SET lease = $2, next_attempt = clock_timestamp() + interval '15 seconds'
         FROM candidate WHERE d.session_id = candidate.session_id AND d.product = $1
         RETURNING d.session_id, d.product, d.lease`,
        [product, randomUUID()],
      );
      return claim;
    },
    async settleExpiry(claim: ExpiryClaim, delivered: boolean) {
      await pool.query(
        `UPDATE demo_expiry_delivery SET lease = NULL,
           delivered_at = CASE WHEN $4::boolean THEN clock_timestamp() END,
           next_attempt = clock_timestamp() + interval '5 seconds'
         WHERE session_id = $1 AND product = $2 AND lease = $3 AND delivered_at IS NULL`,
        [claim.session_id, claim.product, claim.lease, delivered],
      );
    },
    async expire() {
      await pool.query(
        `
        WITH expired_admissions AS (
          SELECT session_id FROM demo_session_admission
          WHERE admitted_at <= statement_timestamp() - interval '10 minutes'
          ORDER BY admitted_at LIMIT 128 FOR UPDATE SKIP LOCKED
        ), purged AS (
          DELETE FROM demo_session_admission AS admission USING expired_admissions
          WHERE admission.session_id = expired_admissions.session_id
        ), expired_sessions AS (
          SELECT id FROM demo_session WHERE state <> 'EXPIRED' AND ${deadline()} <= statement_timestamp()
          ORDER BY ${deadline()}, id LIMIT 16 FOR UPDATE SKIP LOCKED
        ), revoked AS (
          UPDATE demo_session SET state = 'EXPIRED', membership_version = membership_version + 1
          FROM expired_sessions WHERE demo_session.id = expired_sessions.id
          RETURNING demo_session.id
        ), deliveries AS (
          INSERT INTO demo_expiry_delivery (session_id, product)
          SELECT id, destination.product FROM revoked CROSS JOIN unnest($1::text[]) AS destination(product)
        )
        UPDATE demo_run SET status = 'EXPIRED'
        FROM revoked WHERE demo_run.session_id = revoked.id AND demo_run.status = 'RUNNING'
      `,
        [products],
      );
      await pool.query(`
        UPDATE demo_session s SET state = 'RESET_FAILED'
        FROM demo_reset r WHERE r.session_id = s.id AND r.generation = s.generation
          AND s.state IN ('PROVISIONING', 'RESETTING') AND ${deadline("s.")} > clock_timestamp()
          AND r.attempts = 5 AND r.lease_until <= clock_timestamp()
      `);
    },
    async purgeExpired() {
      await transaction(async (client) => {
        const {
          rows: [session],
        } = await client.query<{ id: string }>(
          `SELECT id FROM demo_session WHERE state = 'EXPIRED'
            AND ${deadline()} <= statement_timestamp() - interval '24 hours'
            AND expires_at <= statement_timestamp()
            ORDER BY ${deadline()}, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        );
        if (!session) return;
        for (const table of ["demo_run", "demo_reset", "demo_expiry_delivery"])
          await client.query(`DELETE FROM ${table} WHERE session_id = $1`, [
            session.id,
          ]);
        await client.query("DELETE FROM demo_session WHERE id = $1", [
          session.id,
        ]);
      });
    },
  };
}
export type Database = ReturnType<typeof createDatabase>;
