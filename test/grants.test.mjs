import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { createGrants } from "../dist/identity.js";

const key = randomBytes(32).toString("hex");
const tenant = randomUUID();
const grants = createGrants(key, tenant, "local-demo");
const session = {
  id: randomUUID(),
  owner: randomUUID(),
  generation: 1,
  role: "participant",
  membership_version: 1,
  deadline_at: new Date(Date.now() + 120_000),
};
test("grants bind the signed role, version, subject and generation", () => {
  const { grant } = grants.issue(session);
  assert.doesNotThrow(() => grants.require(grant, session));
  for (const change of [
    { id: randomUUID() },
    { owner: randomUUID() },
    { generation: 2 },
    { role: "viewer" },
    { membership_version: 2 },
  ]) {
    assert.throws(() => grants.require(grant, { ...session, ...change }), {
      code: "GRANT_REVOKED",
    });
  }
  assert.throws(
    () => createGrants(key, randomUUID(), "local-demo").require(grant, session),
    { code: "GRANT_REVOKED" },
  );
  assert.throws(
    () => createGrants(key, tenant, "other").require(grant, session),
    { code: "GRANT_REVOKED" },
  );
  assert.throws(() => grants.require("a" + grant, session), {
    code: "GRANT_INVALID",
  });
});
test("a grant cannot outlive a session", () => {
  const expired = { ...session, deadline_at: new Date(Date.now() - 1000) };
  assert.throws(() => grants.require(grants.issue(expired).grant, expired), {
    code: "GRANT_REVOKED",
  });
});
