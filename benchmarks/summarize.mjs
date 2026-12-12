import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const dir = process.argv[2];
assert(dir);
const files = (await readdir(dir)).filter((file) =>
  file.endsWith(".server.json"),
);
const samples = {};
const catalogDigests = new Set();
for (const filename of files) {
  const server = JSON.parse(await readFile(join(dir, filename)));
  const raw = gunzipSync(
    await readFile(
      join(dir, filename.replace(".server.json", ".samples.json.gz")),
    ),
  );
  const points = raw
    .toString()
    .trim()
    .split("\n")
    .map(JSON.parse)
    .filter(
      ({ type, data }) => type === "Point" && data.tags.scenario === "measure",
    );
  const metric = (name) =>
    points
      .filter(({ metric }) => metric === name)
      .map(({ data }) => data.value);
  const durations = metric("http_req_duration").sort((a, b) => a - b);
  assert.equal(server.requests.failed, 0);
  assert.equal(server.requests.inFlight, 0);
  assert.equal(server.requests.measure, durations.length);
  assert.equal(
    metric("http_req_failed").reduce((a, b) => a + b, 0),
    0,
  );
  assert.equal(
    metric("dropped_iterations").reduce((a, b) => a + b, 0),
    0,
  );
  if (server.suite === "B02") {
    assert.match(server.catalogDigest, /^[a-f0-9]{64}$/);
    catalogDigests.add(server.catalogDigest);
    if (server.arm === "redis") {
      assert.equal(server.cacheReads.hits, durations.length);
      assert.equal(server.database.catalog, 0);
    } else {
      assert.equal(server.database.catalog, durations.length);
    }
  }
  if (server.suite === "B03") {
    assert.equal(
      Object.values(server.decisions).reduce((a, b) => a + b, 0),
      durations.length,
    );
    assert.equal(server.decisions.ERROR, server.providerStatuses.RATE_LIMITED);
  }
  const percentile = (p) => durations[Math.ceil(durations.length * p) - 1];
  const key = server.suite + "/" + server.arm;
  (samples[key] ??= []).push({
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    count: durations.length,
    throughput: durations.length / Number(process.env.BENCH_SECONDS ?? 600),
    peak: server.requests.peak,
    cpuMs: (server.measurement.cpu.user + server.measurement.cpu.system) / 1000,
    rssMiB: server.measurement.rss / 2 ** 20,
    loopP95: server.measurement.eventLoopP95Ms,
    catalog: server.database.catalog,
    dbQueries: server.database.queries,
    cacheReads: server.cacheReads,
  });
}
assert.equal(Object.keys(samples).length, 7);
assert.equal(catalogDigests.size, 1);
for (const [key, runs] of Object.entries(samples)) {
  assert.equal(runs.length, 3);
  const columns = [
    "p50",
    "p95",
    "p99",
    "throughput",
    "peak",
    "cpuMs",
    "rssMiB",
    "loopP95",
  ];
  const aggregate = Object.fromEntries(
    columns.map((column) => {
      const values = runs.map((r) => r[column]).sort((a, b) => a - b);
      return [
        column,
        [values[1], values[0], values[2]].map((n) => Number(n.toFixed(3))),
      ];
    }),
  );
  console.log(key, JSON.stringify({ medianMinMax: aggregate, runs }));
}
