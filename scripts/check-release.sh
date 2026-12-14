#!/usr/bin/env bash
set -euo pipefail

demo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
ec="$(cd -- "${1:?Pass the e-commerce checkout}" && pwd)"
fe="$(cd -- "${2:?Pass the fraud checkout}" && pwd)"
output="${3:?Pass an output directory that does not exist}"
mkdir -- "$output"
output="$(cd -- "$output" && pwd)"
command -v trivy >/dev/null
project="demo-release-$(openssl rand -hex 6)"
registry="127.0.0.1:31608"
tag="$project"

cleanup() {
  local result=$?
  if [[ -n "${registry_started:-}" ]]; then docker rm -f "$project" >/dev/null || result=1; fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
docker run -d --name "$project" --tmpfs /var/lib/registry -p "$registry:5000" \
  registry:3.0.0@sha256:6c5666b861f3505b116bb9aa9b25175e71210414bd010d92035ff64018f9457e >/dev/null
registry_started=1
curl -fsS --retry 12 --retry-all-errors --retry-delay 1 "http://$registry/v2/" >/dev/null

build_image() {
  local product="$1" checkout="$2"
  local version
  version="$(git -C "$checkout" rev-parse HEAD)"
  git -C "$checkout" diff --quiet HEAD -- Dockerfile .dockerignore package.json package-lock.json apps
  local tagged="$registry/$product:$tag"
  git -C "$checkout" archive HEAD | docker build --label "org.opencontainers.image.revision=$version" \
    --tag "$tagged" - >"$output/$product.build.log" 2>&1
  docker push "$tagged" > "$output/$product.push.log"
  local digest
  digest="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$tagged" | awk -v name="$registry/$product@" 'index($0, name) == 1 {print; exit}')"
  [[ "$digest" =~ @sha256:[0-9a-f]{64}$ ]]
  docker pull "$digest" >> "$output/$product.push.log"
  printf '%s\n' "$digest"
}
RELEASE_ECOMMERCE_IMAGE="$(build_image ecommerce "$ec")"
RELEASE_FRAUD_IMAGE="$(build_image fraud-engine "$fe")"
export RELEASE_ECOMMERCE_IMAGE RELEASE_FRAUD_IMAGE
cat > "$output/images.yaml" <<YAML
schemaVersion: 1
images:
  ecommerce: "$RELEASE_ECOMMERCE_IMAGE"
  fraud-engine: "$RELEASE_FRAUD_IMAGE"
revisions:
  ecommerce: "$(git -C "$ec" rev-parse HEAD)"
  fraud-engine: "$(git -C "$fe" rev-parse HEAD)"
YAML
for ref in "$RELEASE_ECOMMERCE_IMAGE" "$RELEASE_FRAUD_IMAGE"; do
  product="${ref#*/}"
  product="${product%@*}"
  trivy image --quiet --format cyclonedx --output "$output/$product.sbom.cdx.json" "$ref"
  trivy image --quiet --scanners vuln,secret --format json --output "$output/$product.vulnerabilities.json" "$ref"
done
bash "$ec/scripts/check-risk-integration.sh" "$fe" | tee "$output/journey.log"
bash "$demo/scripts/check-coordinated-demo.sh" "$ec" "$fe" 2>&1 | tee "$output/coordinated.log"
node - "$output" <<'NODE'
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const output = process.argv[2];
let blockers = 0;
for (const product of ["ecommerce", "fraud-engine"]) {
  const report = JSON.parse(readFileSync(join(output, product + ".vulnerabilities.json")));
  const findings = report.Results.flatMap((result) => result.Vulnerabilities ?? []);
  const severe = findings.filter(({ Severity }) => ["CRITICAL", "HIGH"].includes(Severity));
  const secrets = report.Results.flatMap((result) => result.Secrets ?? []);
  blockers += severe.length + secrets.length;
  console.log(product + " high/critical findings: " + severe.length + ", secrets: " + secrets.length);
}
if (blockers) process.exitCode = 1;
NODE
for product in ecommerce fraud-engine; do
  docker save "$registry/$product:$tag" | gzip -1 > "$output/$product.image.tar.gz"
done
(cd "$output" && sha256sum ./*.image.tar.gz > SHA256SUMS)
