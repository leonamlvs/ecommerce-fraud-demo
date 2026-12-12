#!/usr/bin/env bash
set -euo pipefail

demo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
ec="$(cd -- "${1:?Pass a built e-commerce checkout}" && pwd)"
fe="$(cd -- "${2:?Pass a built Fraud Engine checkout}" && pwd)"
group="${3:-all}"

commerce() (
  export POSTGRES_PORT=0 POSTGRES_PASSWORD="$(openssl rand -hex 24)"
  export SHOWCASE_STORE_ORIGIN="http://127.0.0.1:53009"
  project="demo-showcase-$(openssl rand -hex 8)"
  compose=(docker compose --env-file /dev/null -p "$project")
  scratch="$(mktemp -d)"
  cd "$ec"
  cleanup() {
    local result=$?
    if [[ -n "${api_pid:-}" ]]; then
      kill -TERM "$api_pid" 2>/dev/null || true
      wait "$api_pid" || true
    fi
    if [[ "$result" != 0 && -f "$scratch/api.log" ]]; then tail -30 "$scratch/api.log" >&2; fi
    "${compose[@]}" down --volumes || result=1
    rm -f -- "$scratch/api.log"
    rmdir -- "$scratch"
    exit "$result"
  }
  trap cleanup EXIT
  "${compose[@]}" up -d --wait --wait-timeout 65 postgres
  postgres_address="$("${compose[@]}" port postgres 5432)"
  if [[ ! "$postgres_address" =~ ^127\.0\.0\.1:[1-9][0-9]*$ ]]; then
    echo 'Expected a published loopback address for showcase PostgreSQL.' >&2
    exit 1
  fi
  export DATABASE_URL="postgresql://ecommerce:$POSTGRES_PASSWORD@$postgres_address/ecommerce"
  MIGRATION_DATABASE_URL="$DATABASE_URL" npm run db:migrate
  env -u PAYMENT_MODE HOST=127.0.0.1 PORT=53009 PAYMENT_TRANSPORT=database \
    node apps/api/dist/main.js > "$scratch/api.log" 2>&1 &
  api_pid=$!
  curl -fsS --retry 12 --retry-connrefused --retry-delay 1 "$SHOWCASE_STORE_ORIGIN/health/ready" >/dev/null
  (cd "$demo" && node --test test/checkout-showcase.integration.mjs)
  STOREFRONT_TEST_DATABASE_URL="$DATABASE_URL" npm run test:payments
)

journey() (cd "$ec" && bash scripts/check-risk-integration.sh "$fe")
redelivery() (cd "$fe" && POSTGRES_PORT=57535 RABBITMQ_PORT=57579 bash scripts/check-local-worker.sh)
replay() (cd "$ec" && POSTGRES_PORT=57536 KAFKA_PORT=57592 bash scripts/check-local-kafka.sh test:sales-projection)

case "$group" in
  journey) journey ;;
  commerce) commerce ;;
  redelivery) redelivery ;;
  replay) replay ;;
  all)
    journey
    commerce
    redelivery
    replay
    ;;
  *) echo 'Expected journey, commerce, redelivery, replay, or all' >&2; exit 2 ;;
esac
