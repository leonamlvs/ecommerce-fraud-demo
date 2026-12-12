#!/usr/bin/env bash
set -euo pipefail

demo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
ec="$(cd -- "${1:?Pass a built e-commerce checkout}" && pwd)"
fe="$(cd -- "${2:?Pass a built Fraud Engine checkout}" && pwd)"
mode="${3:-test}"
case "$mode" in
  test) ;;
  serve) : "${KEYCLOAK_SYNTHETIC_PASSWORD:?Set a disposable local visitor password}" ;;
  *) echo 'Expected test or serve' >&2; exit 2 ;;
esac
scratch="$(mktemp -d)"
suffix="$(openssl rand -hex 6)"
ec_compose=(docker compose --env-file /dev/null -f "$ec/compose.yaml" -p "ec-reset-$suffix" --profile identity)
fe_compose=(docker compose --env-file /dev/null -f "$fe/compose.yaml" -p "fe-reset-$suffix" --profile identity)
demo_compose=(docker compose --env-file /dev/null -f "$demo/compose.yaml" -p "demo-reset-$suffix")
pids=()
cleanup() {
  local result=$?
  for pid in "${pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
  for pid in "${pids[@]}"; do wait "$pid" || true; done
  if [[ "$result" != 0 && "$result" != 130 && "$result" != 143 ]]; then
    for log in "$scratch"/*.log; do
      [[ -f "$log" ]] && tail -35 "$log" >&2
    done
  fi
  POSTGRES_PORT=57531 KEYCLOAK_PORT=58301 "${ec_compose[@]}" down --volumes || result=1
  POSTGRES_PORT=57532 KEYCLOAK_PORT=58302 "${fe_compose[@]}" down --volumes || result=1
  "${demo_compose[@]}" down --volumes || result=1
  rm -f -- "$scratch"/{ec.log,fe.log,ec-grants.json,fe-grants.json}
  rmdir -- "$scratch"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

for name in POSTGRES_PASSWORD POSTGRES_RUNTIME_PASSWORD DEMO_POSTGRES_PASSWORD KEYCLOAK_DB_PASSWORD KEYCLOAK_ADMIN_PASSWORD   KEYCLOAK_OPERATOR_CLIENT_SECRET KEYCLOAK_OPERATOR_PASSWORD KEYCLOAK_SECOND_OPERATOR_PASSWORD KEYCLOAK_POLICY_AUTHOR_PASSWORD   KEYCLOAK_POLICY_APPROVER_PASSWORD KEYCLOAK_POLICY_PUBLISHER_PASSWORD KEYCLOAK_WEB_CLIENT_SECRET KEYCLOAK_API_CLIENT_SECRET   KEYCLOAK_SERVICE_A_SECRET KEYCLOAK_SERVICE_B_SECRET KEYCLOAK_DEMO_ADMIN_SECRET KEYCLOAK_DEMO_WEB_SECRET KEYCLOAK_SYNTHETIC_PASSWORD   DEMO_GRANT_SECRET; do
  if [[ "$mode" == "serve" && "$name" == "KEYCLOAK_SYNTHETIC_PASSWORD" ]]; then continue; fi
  export "$name=$(openssl rand -hex 32)"
done
export EC_ADMIN_DATABASE_URL="postgresql://ecommerce:$POSTGRES_PASSWORD@127.0.0.1:57531/ecommerce"
export FE_ADMIN_DATABASE_URL="postgresql://fraud_engine:$POSTGRES_PASSWORD@127.0.0.1:57532/fraud_engine"
export FE_RUNTIME_DATABASE_URL="postgresql://fraud_engine_app:$POSTGRES_RUNTIME_PASSWORD@127.0.0.1:57532/fraud_engine"
export DEMO_DATABASE_URL="postgresql://demo:$DEMO_POSTGRES_PASSWORD@127.0.0.1:57530/demo"
export EC_ORIGIN="http://127.0.0.1:53006" FE_ORIGIN="http://127.0.0.1:53007" DEMO_PORT=53008
export EC_ISSUER="http://127.0.0.1:58301/realms/ecommerce-local" FE_ISSUER="http://127.0.0.1:58302/realms/fraud-engine-local"
export EC_CLIENT_ID="ecommerce-demo-admin" FE_CLIENT_ID="fraud-engine-demo-admin"
export EC_CLIENT_SECRET="$KEYCLOAK_DEMO_ADMIN_SECRET" FE_CLIENT_SECRET="$KEYCLOAK_DEMO_ADMIN_SECRET"
export DEMO_OIDC_ISSUER="$FE_ISSUER" DEMO_OIDC_CLIENT_ID="ecommerce-fraud-demo-web" DEMO_OIDC_CLIENT_SECRET="$KEYCLOAK_DEMO_WEB_SECRET"
export DEMO_INTEGRATION_ID="coordinated-demo" DEMO_FRAUD_TENANT_ID="c7ed9a8c-d15e-45cd-9d31-cd539fe17401"
export EC_GRANTS_FILE="$scratch/ec-grants.json" FE_GRANTS_FILE="$scratch/fe-grants.json"
export NODE_ENV=development HOST=127.0.0.1 LOCAL_DEMO_COORDINATOR=enabled

POSTGRES_PORT=57531 KEYCLOAK_PORT=58301 "${ec_compose[@]}" up -d --wait --wait-timeout 140 postgres keycloak &
ec_boot=$!
POSTGRES_PORT=57532 KEYCLOAK_PORT=58302 "${fe_compose[@]}" up -d --wait --wait-timeout 140 postgres keycloak &
fe_boot=$!
"${demo_compose[@]}" up -d --wait --wait-timeout 65 postgres
boot_failed=0
wait "$ec_boot" || boot_failed=1
wait "$fe_boot" || boot_failed=1
[[ "$boot_failed" == 0 ]]
(cd "$ec" && MIGRATION_DATABASE_URL="$EC_ADMIN_DATABASE_URL" npm run db:migrate)
(cd "$fe" && MIGRATION_DATABASE_URL="$FE_ADMIN_DATABASE_URL" npm run db:migrate)
(cd "$demo" && npm run db:migrate)

node --input-type=module <<'NODE'
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
const env = process.env;
for (const prefix of ["EC","FE"]) {
  const response = await fetch(env[prefix + "_ISSUER"] + "/protocol/openid-connect/token", {
    method:"POST",body:new URLSearchParams({
      client_id:env[prefix + "_CLIENT_ID"],client_secret:env[prefix + "_CLIENT_SECRET"],
      grant_type:"client_credentials",scope:"identity-audience demo:coordinate",
    }),
  });
  assert.equal(response.status,200);
  const access = (await response.json()).access_token;
  const subject = JSON.parse(Buffer.from(access.split(".")[1], "base64url")).sub;
  assert(subject);
  await writeFile(env[prefix + "_GRANTS_FILE"],JSON.stringify([{
    clientId:env[prefix + "_CLIENT_ID"],subject,integrationId:env.DEMO_INTEGRATION_ID,
    tenantId:prefix === "EC" ? "commerce" : env.DEMO_FRAUD_TENANT_ID,
  }]),{ mode:0o600 });
}
NODE

(cd "$ec" && export DATABASE_URL="$EC_ADMIN_DATABASE_URL" PORT=53006 SERVICE_AUTH_ISSUER="$EC_ISSUER" SERVICE_AUTH_GRANTS_FILE="$EC_GRANTS_FILE"
  exec node apps/api/dist/main.js) > "$scratch/ec.log" 2>&1 &
pids+=("$!")
(cd "$fe" && export DATABASE_URL="$FE_RUNTIME_DATABASE_URL" PORT=53007 SERVICE_AUTH_ISSUER="$FE_ISSUER" SERVICE_AUTH_GRANTS_FILE="$FE_GRANTS_FILE"
  exec node apps/api/dist/main.js) > "$scratch/fe.log" 2>&1 &
pids+=("$!")
for origin in "$EC_ORIGIN" "$FE_ORIGIN"; do
  curl -fsS --retry 12 --retry-connrefused --retry-delay 1 "$origin/health/ready" >/dev/null
done
if [[ "$mode" == "serve" ]]; then
  echo 'Open http://127.0.0.1:9877 and sign in as synthetic-user using the disposable password you supplied.'
  (cd "$demo" && export DEMO_PORT=9877 && exec node dist/main.js) &
  pids+=("$!")
  wait "${pids[-1]}"
else
  (cd "$demo" && node --test test/admission.integration.mjs)
  (cd "$demo" && node --test test/coordinated.integration.mjs)
  (cd "$demo" && node --test test/browser.integration.mjs)
fi
