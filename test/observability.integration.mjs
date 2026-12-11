import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { test } from "node:test";

const origin = "http://127.0.0.1:" + process.env.DEMO_GRAFANA_PORT;
const traceId = process.env.CHECKOUT_TRACE_ID;
assert.match(traceId ?? "", /^[0-9a-f]{32}$/);
assert(process.env.DEMO_GRAFANA_PASSWORD);
const authorization =
  "Basic " +
  Buffer.from("demo-observer:" + process.env.DEMO_GRAFANA_PASSWORD).toString(
    "base64",
  );

function proxy(path, authenticated = true) {
  return fetch(origin + path, {
    headers: authenticated ? { Authorization: authorization } : {},
    signal: AbortSignal.timeout(3000),
  });
}

async function eventually(observe) {
  const deadline = Date.now() + 35_000;
  do {
    const value = await observe();
    if (value) return value;
    await pause(500);
  } while (Date.now() < deadline);
  assert.fail("Grafana did not return the expected transaction evidence");
}

test("the private dashboard can query the complete transaction trace and metrics", async () => {
  const traces = "/api/datasources/proxy/uid/checkout-traces/api/traces/";
  const metrics =
    "/api/datasources/proxy/uid/checkout-metrics/api/v1/query?query=";
  assert.equal((await proxy(traces + traceId, false)).status, 401);
  const dashboard = await proxy("/api/dashboards/uid/checkout-operations");
  assert.equal(dashboard.status, 200);
  assert.equal((await dashboard.json()).dashboard.panels.length, 4);

  const tag = (span, key) => span.tags.find((item) => item.key === key)?.value;
  let observedStages = [];
  const trace = await eventually(async () => {
    const response = await proxy(traces + traceId);
    if (!response.ok) return;
    const { data } = await response.json();
    const observed = data?.[0];
    if (!observed) return;
    observedStages = observed.spans.map((span) => ({
      service: observed.processes[span.processID].serviceName,
      name: span.operationName,
    }));
    const stages = new Set(observedStages.map(({ name }) => name));
    return [
      "http.request",
      "assessment.evaluate",
      "payment.reconcile",
      "sales.project",
    ].every((name) => stages.has(name))
      ? observed
      : undefined;
  }).catch((error) => {
    throw new Error(
      "Observed transaction stages: " + JSON.stringify(observedStages),
      { cause: error },
    );
  });
  assert.equal(trace.traceID, traceId);
  const service = (span) => trace.processes[span.processID].serviceName;
  const isChild = (child, parent) =>
    child.references.some(
      (reference) =>
        reference.traceID === traceId && reference.spanID === parent.spanID,
    );
  const checkout = trace.spans.find(
    (span) =>
      service(span) === "ecommerce-api" &&
      span.operationName === "http.request" &&
      !trace.spans.some((candidate) => isChild(span, candidate)),
  );
  assert(checkout, "Expected the HTTP span for the accepted checkout");
  const evaluation = trace.spans.find(
    (span) =>
      service(span) === "fraud-engine-assessment-worker" &&
      span.operationName === "assessment.evaluate",
  );
  assert(evaluation, "Expected the asynchronous evaluation span");
  const intake = trace.spans.find(
    (span) =>
      service(span) === "fraud-engine-api" &&
      span.operationName === "http.request" &&
      isChild(evaluation, span) &&
      isChild(span, checkout),
  );
  assert(intake, "Expected the Fraud Engine intake under the checkout span");
  const reconciliation = trace.spans.find(
    (span) =>
      span.operationName === "payment.reconcile" &&
      isChild(span, checkout) &&
      trace.spans.some(
        (candidate) =>
          service(candidate) === "ecommerce-kafka-sales" &&
          candidate.operationName === "sales.project" &&
          tag(candidate, "sales.event.type") === "order.confirmed" &&
          isChild(candidate, span),
      ),
  );
  assert(
    reconciliation,
    "Expected a Kafka sales projection under payment reconciliation",
  );
  assert(
    trace.spans.some(
      (span) =>
        span.operationName === "payment.synthetic" &&
        tag(span, "payment.operation") === "CAPTURE" &&
        isChild(span, reconciliation),
    ),
  );
  assert(
    trace.spans.every(
      (span) => !tag(span, "order.id") && !tag(span, "assessment.id"),
    ),
  );

  for (const query of [
    'sum(demo_trace_calls_total{span_name="sales.project"})',
    'sum(demo_trace_duration_milliseconds_count{span_name="http.request",service_name="ecommerce-api"})',
  ]) {
    await eventually(async () => {
      const response = await proxy(metrics + encodeURIComponent(query));
      if (!response.ok) return;
      const value = (await response.json()).data?.result[0]?.value[1];
      return Number(value) > 0;
    }).catch((error) => {
      throw new Error("Missing Prometheus measurement for " + query, {
        cause: error,
      });
    });
  }
});
