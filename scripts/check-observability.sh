#!/usr/bin/env bash
set -euo pipefail

demo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
ec="$(cd -- "${1:?Pass a built ecommerce checkout}" && pwd)"
fe="$(cd -- "${2:?Pass a built Fraud Engine checkout}" && pwd)"
project="demo-observability-$(openssl rand -hex 6)"
compose=(docker compose --env-file /dev/null -f "$demo/compose.observability.yaml" -p "$project")
export DEMO_GRAFANA_PASSWORD="$(openssl rand -hex 24)"
export DEMO_OTLP_PORT=14318 DEMO_GRAFANA_PORT=13000
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="http://127.0.0.1:$DEMO_OTLP_PORT/v1/traces"
trace_log="$(mktemp)"

cleanup() {
  local result=$?
  if [[ "$result" != 0 && "$result" != 130 && "$result" != 143 ]]; then
    "${compose[@]}" logs --tail 25 collector jaeger prometheus grafana >&2 || true
  fi
  "${compose[@]}" down --volumes || result=1
  rm -f -- "$trace_log"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"${compose[@]}" up -d --wait --wait-timeout 75
curl --fail --silent --show-error --max-time 4 --retry 55 --retry-all-errors --retry-delay 1 \
  "http://127.0.0.1:$DEMO_GRAFANA_PORT/api/health" >/dev/null
curl -fsS --retry 12 --retry-all-errors --retry-delay 1 \
  -H "Content-Type: application/json" -d '{}' "$OTEL_EXPORTER_OTLP_TRACES_ENDPOINT" >/dev/null
DEMO_CHECK_RESTORE=1 bash "$ec/scripts/check-risk-integration.sh" "$fe" trace | tee "$trace_log"
export CHECKOUT_TRACE_ID="$(sed -n 's/^CHECKOUT_TRACE_ID=\([0-9a-f]\{32\}\)$/\1/p' "$trace_log")"
node --test "$demo/test/observability.integration.mjs"
