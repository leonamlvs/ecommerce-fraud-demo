#!/usr/bin/env bash
set -euo pipefail

demo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
ec="$(cd -- "${1:?Pass an e-commerce checkout}" && pwd)"
fe="$(cd -- "${2:?Pass a Fraud Engine checkout}" && pwd)"
mode="${3:-test}"
case "$mode" in
  test) ;;
  serve) : "${KEYCLOAK_SYNTHETIC_PASSWORD:?Set a disposable local visitor password}" ;;
  *) echo 'Expected test or serve' >&2; exit 2 ;;
esac
image_mode=false
if [[ -n "${RELEASE_ECOMMERCE_IMAGE:-}${RELEASE_FRAUD_IMAGE:-}" ]]; then
  if [[ ! "${RELEASE_ECOMMERCE_IMAGE:-}" =~ ^127\.0\.0\.1:[0-9]{1,5}/ecommerce@sha256:[0-9a-f]{64}$ ||
        ! "${RELEASE_FRAUD_IMAGE:-}" =~ ^127\.0\.0\.1:[0-9]{1,5}/fraud-engine@sha256:[0-9a-f]{64}$ ]]; then
    echo 'The coordinated release smoke requires both product digests from a loopback registry.' >&2
    exit 2
  fi
  image_mode=true
fi
scratch="$(mktemp -d)"
suffix="$(openssl rand -hex 6)"
ec_project="ec-reset-$suffix"
fe_project="fe-reset-$suffix"
ec_compose=(env POSTGRES_PORT=0 KEYCLOAK_PORT=58301 docker compose --env-file /dev/null -f "$ec/compose.yaml" -p "$ec_project" --profile identity)
fe_compose=(env POSTGRES_PORT=0 KEYCLOAK_PORT=58302 docker compose --env-file /dev/null -f "$fe/compose.yaml" -p "$fe_project" --profile identity)
demo_compose=(docker compose --env-file /dev/null -f "$demo/compose.yaml" -p "demo-reset-$suffix")
export DEMO_POSTGRES_PORT=0
pids=()
cleanup() {
  local result=$?
  if [[ -n "${image_network:-}" ]]; then
    for role in ec-api fe-api ec-migrate fe-migrate; do
      docker stop -t 3 "demo-reset-$suffix-$role" >/dev/null 2>&1 || true
    done
  fi
  for pid in "${pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
  for pid in "${pids[@]}"; do wait "$pid" || true; done
  if [[ "$result" != 0 && "$result" != 130 && "$result" != 143 ]]; then
    for log in "$scratch"/*.log; do
      [[ -f "$log" ]] && tail -35 "$log" >&2
    done
  fi
  if [[ -n "${image_network:-}" ]]; then docker rm -f "$image_network" >/dev/null || result=1; fi
  "${ec_compose[@]}" down --volumes || result=1
  "${fe_compose[@]}" down --volumes || result=1
  "${demo_compose[@]}" down --volumes || result=1
  rm -f -- "$scratch"/{ec.log,fe.log,ec-grants.json,fe-grants.json}
  rmdir -- "$scratch"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

run_product() {
  local product="$1" command="$2" checkout="$ec" image="${RELEASE_ECOMMERCE_IMAGE:-}"
  shift 2
  if [[ "$product" == fe ]]; then checkout="$fe"; image="${RELEASE_FRAUD_IMAGE:-}"; fi
  if ! "$image_mode"; then
    cd "$checkout"
    exec node "$@"
  fi
  exec docker run --pull never --rm --name "demo-reset-$suffix-$product-$command" \
    --network "container:$image_network" --user "$(id -u):$(id -g)" \
    --mount "type=bind,src=$scratch,dst=$scratch,readonly" \
    -e HOST -e PORT -e NODE_ENV -e LOCAL_DEMO_COORDINATOR -e MIGRATION_DATABASE_URL \
    -e DATABASE_URL -e SERVICE_AUTH_ISSUER -e SERVICE_AUTH_GRANTS_FILE -e KEYCLOAK_API_CLIENT_SECRET \
    "$image" node "$@"
}

published_database() {
  local address
  address="$("$@" port postgres 5432)"
  if [[ ! "$address" =~ ^127\.0\.0\.1:[1-9][0-9]*$ ]]; then
    echo 'Expected a published loopback address for the disposable database.' >&2
    return 1
  fi
  printf '%s\n' "$address"
}

for name in POSTGRES_PASSWORD POSTGRES_RUNTIME_PASSWORD DEMO_POSTGRES_PASSWORD KEYCLOAK_DB_PASSWORD KEYCLOAK_ADMIN_PASSWORD   KEYCLOAK_OPERATOR_CLIENT_SECRET KEYCLOAK_OPERATOR_PASSWORD KEYCLOAK_SECOND_OPERATOR_PASSWORD KEYCLOAK_POLICY_AUTHOR_PASSWORD   KEYCLOAK_POLICY_APPROVER_PASSWORD KEYCLOAK_POLICY_PUBLISHER_PASSWORD KEYCLOAK_WEB_CLIENT_SECRET KEYCLOAK_API_CLIENT_SECRET   KEYCLOAK_SERVICE_A_SECRET KEYCLOAK_SERVICE_B_SECRET KEYCLOAK_DEMO_ADMIN_SECRET KEYCLOAK_DEMO_WEB_SECRET KEYCLOAK_SYNTHETIC_PASSWORD   DEMO_GRANT_SECRET; do
  if [[ "$mode" == "serve" && "$name" == "KEYCLOAK_SYNTHETIC_PASSWORD" ]]; then continue; fi
  export "$name=$(openssl rand -hex 32)"
done
export EC_ORIGIN="http://127.0.0.1:53006" FE_ORIGIN="http://127.0.0.1:53007" DEMO_PORT=53008
export EC_ISSUER="http://127.0.0.1:58301/realms/ecommerce-local" FE_ISSUER="http://127.0.0.1:58302/realms/fraud-engine-local"
export EC_CLIENT_ID="ecommerce-demo-admin" FE_CLIENT_ID="fraud-engine-demo-admin"
export EC_CLIENT_SECRET="$KEYCLOAK_DEMO_ADMIN_SECRET" FE_CLIENT_SECRET="$KEYCLOAK_DEMO_ADMIN_SECRET"
export DEMO_OIDC_ISSUER="$FE_ISSUER" DEMO_OIDC_CLIENT_ID="ecommerce-fraud-demo-web" DEMO_OIDC_CLIENT_SECRET="$KEYCLOAK_DEMO_WEB_SECRET"
export DEMO_INTEGRATION_ID="coordinated-demo" DEMO_FRAUD_TENANT_ID="c7ed9a8c-d15e-45cd-9d31-cd539fe17401"
export EC_GRANTS_FILE="$scratch/ec-grants.json" FE_GRANTS_FILE="$scratch/fe-grants.json"
export NODE_ENV=development HOST=127.0.0.1 LOCAL_DEMO_COORDINATOR=enabled

"${ec_compose[@]}" up -d --wait --wait-timeout 140 postgres keycloak &
ec_boot=$!
"${fe_compose[@]}" up -d --wait --wait-timeout 140 postgres keycloak &
fe_boot=$!
"${demo_compose[@]}" up -d --wait --wait-timeout 65 postgres
boot_failed=0
wait "$ec_boot" || boot_failed=1
wait "$fe_boot" || boot_failed=1
[[ "$boot_failed" == 0 ]]
ec_database="$(published_database "${ec_compose[@]}")"
fe_database="$(published_database "${fe_compose[@]}")"
demo_database="$(published_database "${demo_compose[@]}")"
export EC_ADMIN_DATABASE_URL="postgresql://ecommerce:$POSTGRES_PASSWORD@$ec_database/ecommerce"
export FE_ADMIN_DATABASE_URL="postgresql://fraud_engine:$POSTGRES_PASSWORD@$fe_database/fraud_engine"
export FE_RUNTIME_DATABASE_URL="postgresql://fraud_engine_app:$POSTGRES_RUNTIME_PASSWORD@$fe_database/fraud_engine"
export DEMO_DATABASE_URL="postgresql://demo:$DEMO_POSTGRES_PASSWORD@$demo_database/demo"
if "$image_mode"; then
  image_network="demo-reset-$suffix-network"
  # Keep both product listeners on loopback in the shared disposable namespace.
  docker run -d --pull never --name "$image_network" --network "${ec_project}_default" \
    -p 127.0.0.1:53006:15306 -p 127.0.0.1:53007:15307 "$RELEASE_ECOMMERCE_IMAGE" node -e '
      const net = require("node:net");
      for (const forward of process.argv.slice(1)) {
        const [listenHost, port, target, targetPort] = forward.split(":");
        net.createServer((socket) => {
          const peer = net.connect(Number(targetPort), target);
          socket.on("error", () => peer.destroy());
          peer.on("error", () => socket.destroy());
          socket.pipe(peer).pipe(socket);
        }).listen(Number(port), listenHost);
      }
    ' '0.0.0.0:15306:127.0.0.1:53006' '0.0.0.0:15307:127.0.0.1:53007' \
    "127.0.0.1:${ec_database##*:}:$ec_project-postgres-1:5432" \
    "127.0.0.1:${fe_database##*:}:$fe_project-postgres-1:5432" \
    "127.0.0.1:58301:$ec_project-keycloak-1:8080" \
    "127.0.0.1:58302:$fe_project-keycloak-1:8080" >/dev/null
  docker network connect "${fe_project}_default" "$image_network"
  echo 'Running the coordinated smoke with both product digests.'
fi
(MIGRATION_DATABASE_URL="$EC_ADMIN_DATABASE_URL" run_product ec migrate --env-file-if-exists=.env apps/api/dist/persistence/migrate.js)
(MIGRATION_DATABASE_URL="$FE_ADMIN_DATABASE_URL" run_product fe migrate --env-file-if-exists=.env apps/api/dist/persistence/migrate.js)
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

(DATABASE_URL="$EC_ADMIN_DATABASE_URL" PORT=53006 SERVICE_AUTH_ISSUER="$EC_ISSUER" SERVICE_AUTH_GRANTS_FILE="$EC_GRANTS_FILE" \
  run_product ec api apps/api/dist/main.js) > "$scratch/ec.log" 2>&1 &
pids+=("$!")
(DATABASE_URL="$FE_RUNTIME_DATABASE_URL" PORT=53007 SERVICE_AUTH_ISSUER="$FE_ISSUER" SERVICE_AUTH_GRANTS_FILE="$FE_GRANTS_FILE" \
  run_product fe api apps/api/dist/main.js) > "$scratch/fe.log" 2>&1 &
pids+=("$!")
for origin in "$EC_ORIGIN" "$FE_ORIGIN"; do
  curl -fsS --retry 12 --retry-all-errors --max-time 4 --retry-delay 1 "$origin/health/ready" >/dev/null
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
