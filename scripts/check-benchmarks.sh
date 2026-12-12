#!/usr/bin/env bash
set -euo pipefail
demo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
ec="$(cd -- "${1:?Pass the built e-commerce checkout}" && pwd)"
fe="$(cd -- "${2:?Pass the built fraud checkout}" && pwd)"
output="${3:?Pass an output directory that does not exist}"
mkdir -- "$output"
output="$(cd -- "$output" && pwd)"
export BENCH_WARM="${BENCH_WARM:-120}" BENCH_SECONDS="${BENCH_SECONDS:-600}" BENCH_RATE=50
for setting in "$BENCH_WARM" "$BENCH_SECONDS"; do
  [[ "$setting" =~ ^[1-9][0-9]{0,2}$ ]]
done
command -v k6 >/dev/null
project="demo-benchmarks-$(openssl rand -hex 6)"
compose=(docker compose --env-file /dev/null -f "$ec/compose.yaml" -p "$project" --profile cache)
export POSTGRES_PASSWORD="$(openssl rand -hex 24)" REDIS_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_PORT=31604 REDIS_PORT=31605
export BENCH_DB_URL="postgresql://ecommerce:$POSTGRES_PASSWORD@127.0.0.1:$POSTGRES_PORT/ecommerce"
export BENCH_REDIS_URL="redis://catalog:$REDIS_PASSWORD@127.0.0.1:$REDIS_PORT/0"

stop_server() {
  if [[ -n "${server:-}" ]]; then
    kill -TERM "$server" 2>/dev/null || true
    wait "$server"
    server=
  fi
}
cleanup() {
  local result=$?
  stop_server || result=1
  "${compose[@]}" down --volumes || result=1
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
{
  date -u
  uname -srm
  lscpu | awk '/^(CPU\(s\)|Model name):/'
  free -m | head -n 2
  df -h "$output"
  node --version
  k6 version
  for repo in "$ec" "$fe" "$demo"; do git -C "$repo" log -1 --format='%H'; done
  printf 'warm=%s seconds, measured=%s seconds, offered=%s / second, VUs=24\n' "$BENCH_WARM" "$BENCH_SECONDS" "$BENCH_RATE"
} > "$output/environment.txt"
"${compose[@]}" up -d --wait --wait-timeout 65 postgres redis
"${compose[@]}" images --format json >> "$output/environment.txt"
(cd "$ec" && MIGRATION_DATABASE_URL="$BENCH_DB_URL" npm run db:migrate)
"${compose[@]}" exec -T postgres psql -U ecommerce -d ecommerce < "$demo/benchmarks/seed.sql"

run() {
  local suite="$1" arm="$2" repetition="$3"
  local prefix="$output/$suite-$arm-$repetition"
  node "$demo/benchmarks/serve.cjs" "$suite" "$arm" "$ec" "$fe" "$prefix" > "$prefix.server.log" 2>&1 &
  server=$!
  for (( attempt=0; attempt < 80; attempt++ )); do
    if curl -fsS http://127.0.0.1:31602/ready >/dev/null 2>&1; then break; fi
    if ! kill -0 "$server" 2>/dev/null; then cat "$prefix.server.log" >&2; return 1; fi
    sleep .25
  done
  curl -fsS http://127.0.0.1:31602/ready >/dev/null
  K6_NO_USAGE_REPORT=true k6 run --quiet --out "json=$prefix.samples.json.gz" "$demo/benchmarks/workload.js" > "$prefix.k6.log" 2>&1 ||
    { tail -n 30 "$prefix.k6.log" >&2; return 1; }
  stop_server
}
for round in 1 2 3; do
  if (( round == 2 )); then
    run B01 index "$round"; run B01 baseline "$round"
    run B02 redis "$round"; run B02 sql "$round"
    run B03 4 "$round"; run B03 2 "$round"; run B03 1 "$round"
  else
    run B01 baseline "$round"; run B01 index "$round"
    run B02 sql "$round"; run B02 redis "$round"
    run B03 1 "$round"; run B03 2 "$round"; run B03 4 "$round"
  fi
done
node "$demo/benchmarks/summarize.mjs" "$output" | tee "$output/summary.txt"
