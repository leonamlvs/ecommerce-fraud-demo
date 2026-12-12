import http from "k6/http";
import { check } from "k6";
import exec from "k6/execution";

const rate = Number(__ENV.BENCH_RATE);
const warmup = __ENV.BENCH_WARM;
export const options = {
  discardResponseBodies: true,
  scenarios: {
    warm: {
      executor: "constant-arrival-rate",
      rate,
      timeUnit: "1s",
      duration: warmup + "s",
      gracefulStop: "1s",
      preAllocatedVUs: 24,
    },
    measure: {
      executor: "constant-arrival-rate",
      rate,
      timeUnit: "1s",
      duration: __ENV.BENCH_SECONDS + "s",
      startTime: Number(warmup) + 2 + "s",
      preAllocatedVUs: 24,
      gracefulStop: "2s",
    },
  },
  thresholds: {
    "checks{scenario:measure}": ["rate==1"],
    "dropped_iterations{scenario:measure}": ["count==0"],
    "http_req_failed{scenario:measure}": ["rate==0"],
  },
};

export default function () {
  const measured = exec.scenario.name === "measure";
  const iteration = exec.scenario.iterationInTest;
  const result = http.get(
    "http://127.0.0.1:31602/sample?case=" + (iteration % 4),
    {
      timeout: "2s",
      headers: { "X-Benchmark-Phase": measured ? "measure" : "warm" },
    },
  );
  check(result, {
    "response passed server reconciliation": (r) => r.status === 204,
  });
}
