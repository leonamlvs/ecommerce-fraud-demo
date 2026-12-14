import { setTimeout as pause } from "node:timers/promises";
import { object, uuid } from "./protocol.js";
import type { ProductClients } from "./products.js";

export const assessmentRetry = "D05_ASSESSMENT";
export const policyGovernance = "D08_POLICY_GOVERNANCE";
export const policyComparison = "D09_POLICY_COMPARISON";
export const disputeFeedback = "D11_DISPUTE_FEEDBACK";
const submissions = 5;
export const policyComparisonLimits = {
  size: 1000,
  minimumDecline: 31,
  maximumDecline: 100,
  defaultDecline: 70,
} as const;
const {
  size: comparisonSize,
  minimumDecline,
  maximumDecline,
} = policyComparisonLimits;
export const scenarios = [
  { id: assessmentRetry, submissions },
  { id: policyGovernance },
  { id: policyComparison, ...policyComparisonLimits },
  { id: disputeFeedback },
] as const;

export function parseRun(input: unknown) {
  if (!object(input)) return;
  const { scenarioId, declineThreshold } = input;
  if (
    (scenarioId === assessmentRetry ||
      scenarioId === policyGovernance ||
      scenarioId === disputeFeedback) &&
    Object.keys(input).length === 1
  )
    return { scenarioId, declineThreshold: null } as const;
  if (
    scenarioId === policyComparison &&
    Object.keys(input).length === 2 &&
    typeof declineThreshold === "number" &&
    Number.isInteger(declineThreshold) &&
    declineThreshold >= minimumDecline &&
    declineThreshold <= maximumDecline
  )
    return { scenarioId, declineThreshold } as const;
}

export type RunInput = NonNullable<ReturnType<typeof parseRun>>;

type RunScope = { sessionId: string; generation: number; runId: string };

export async function runAssessmentRetry(
  clients: ProductClients,
  scope: RunScope,
  canContinue: () => Promise<boolean>,
) {
  const { sessionId, generation, runId } = scope;
  const body = {
    schemaVersion: 1,
    requestId: runId,
    externalOrderId: runId,
    orderVersion: 1,
    customerRef: "synthetic-playground",
    totalMinor: 1200,
    currency: "BRL",
    payments: [
      {
        paymentId: "card-01",
        method: "CARD",
        amountMinor: 1200,
        instrumentRef: "synthetic-card-01",
      },
    ],
    context: { deviceRef: "synthetic-device-01", regionCode: "BR-SP" },
  };
  async function submit(attempt: number, divergent = false) {
    const start = performance.now();
    let httpStatus: number | null = null;
    let assessmentId: string | null = null;
    let conflict = false;
    try {
      const response = await clients.forward(
        "fraudEngine",
        sessionId,
        generation,
        "assessments",
        "POST",
        divergent
          ? { ...body, customerRef: "synthetic-playground-divergent" }
          : body,
        `playground:${runId}`,
      );
      httpStatus = response.status;
      const receipt: unknown = await response.json();
      if (object(receipt)) {
        if (
          httpStatus === 202 &&
          receipt.requestId === runId &&
          receipt.demoSessionId === sessionId &&
          receipt.demoGenerationId === generation &&
          typeof receipt.assessmentId === "string" &&
          uuid.test(receipt.assessmentId)
        )
          assessmentId = receipt.assessmentId;
        conflict = httpStatus === 409 && receipt.code === "ASSESSMENT_CONFLICT";
      }
    } catch {
      // Only observations from the scoped protocol are stored in the timeline.
    }
    return {
      attempt,
      divergent,
      httpStatus,
      assessmentId,
      conflict,
      observedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - start),
    };
  }

  const timeline = await Promise.all(
    Array.from({ length: submissions }, (_, index) => submit(index + 1)),
  );
  const receipts = timeline.flatMap((event) =>
    event.assessmentId ? [event.assessmentId] : [],
  );
  const distinct = new Set(receipts);
  if (await canContinue()) timeline.push(await submit(submissions + 1, true));
  const conflict = timeline.some((event) => event.divergent && event.conflict);
  return {
    passed: receipts.length === submissions && distinct.size === 1 && conflict,
    metrics: {
      matchingReceipts: receipts.length,
      distinctAssessments: distinct.size,
      conflictingRequestRejected: conflict,
    },
    timeline: timeline.sort(
      (left, right) =>
        left.observedAt.localeCompare(right.observedAt) ||
        left.attempt - right.attempt,
    ),
  };
}

function isCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= comparisonSize
  );
}

function readPolicy(value: unknown, version: string) {
  if (
    !object(value) ||
    value.version !== version ||
    !object(value.counts) ||
    !object(value.confusionMatrix) ||
    !Array.isArray(value.reasons) ||
    value.reasons.length > 16 ||
    !Array.isArray(value.scoreDistribution) ||
    value.scoreDistribution.length !== 10
  )
    return;
  const { APPROVE, REVIEW, DECLINE } = value.counts;
  const { tp, fp, tn, fn } = value.confusionMatrix;
  if (
    !isCount(APPROVE) ||
    !isCount(REVIEW) ||
    !isCount(DECLINE) ||
    !isCount(tp) ||
    !isCount(fp) ||
    !isCount(tn) ||
    !isCount(fn) ||
    APPROVE + REVIEW + DECLINE !== comparisonSize ||
    tp + fp !== DECLINE ||
    tn + fn !== APPROVE
  )
    return;
  const reasons = [];
  for (const item of value.reasons as unknown[]) {
    if (
      !object(item) ||
      typeof item.reason !== "string" ||
      !/^[A-Z][A-Z0-9_]{0,63}$/.test(item.reason) ||
      !isCount(item.count)
    )
      return;
    reasons.push({ reason: item.reason, count: item.count });
  }
  const distribution = [];
  for (const [index, bin] of (value.scoreDistribution as unknown[]).entries()) {
    const from = index * 10;
    const to = index === 9 ? 100 : from + 9;
    if (
      !object(bin) ||
      bin.from !== from ||
      bin.to !== to ||
      !isCount(bin.FRAUD) ||
      !isCount(bin.LEGITIMATE)
    )
      return;
    distribution.push({
      from,
      to,
      fraud: bin.FRAUD,
      legitimate: bin.LEGITIMATE,
    });
  }
  const fraudCount = distribution.reduce((sum, bin) => sum + bin.fraud, 0);
  if (
    distribution.reduce((sum, bin) => sum + bin.legitimate, fraudCount) !==
    comparisonSize
  )
    return;
  return {
    version,
    counts: { APPROVE, REVIEW, DECLINE },
    confusionMatrix: { tp, fp, tn, fn },
    reasons,
    distribution,
    fraudCount,
  };
}

function readComparison(
  value: unknown,
  scope: RunScope,
  declineThreshold: number,
) {
  if (
    !object(value) ||
    value.sessionId !== scope.sessionId ||
    value.generation !== scope.generation ||
    value.declineThreshold !== declineThreshold ||
    !object(value.dataset) ||
    value.dataset.version !== "synthetic-dataset-v1" ||
    value.dataset.seed !== 42 ||
    value.dataset.size !== comparisonSize
  )
    return;
  const a = readPolicy(value.a, "synthetic-policy-v1");
  const b = readPolicy(value.b, "synthetic-policy-v2");
  if (!a || !b || a.fraudCount !== b.fraudCount) return;
  return { seed: value.dataset.seed, size: value.dataset.size, a, b };
}

async function observePolicyRun<Receipt>(
  clients: ProductClients,
  scope: RunScope,
  command: "policy-comparison" | "policy-governance",
  input: object,
  read: (value: unknown) => Receipt | undefined,
) {
  const start = performance.now();
  let httpStatus: number | null = null;
  let receipt: Receipt | undefined;
  try {
    const response = await clients.forward(
      "fraudEngine",
      scope.sessionId,
      scope.generation,
      command,
      "POST",
      input,
    );
    httpStatus = response.status;
    if (httpStatus === 200) receipt = read(await response.json());
    else await response.body?.cancel();
  } catch {
    // A transport failure is recorded without exposing internal response details.
  }
  return {
    passed: receipt !== undefined,
    receipt: receipt ?? null,
    timeline: [
      {
        httpStatus,
        observedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - start),
      },
    ],
  };
}

export async function runPolicyComparison(
  clients: ProductClients,
  scope: RunScope,
  declineThreshold: number,
) {
  const { receipt, ...outcome } = await observePolicyRun(
    clients,
    scope,
    "policy-comparison",
    { declineThreshold },
    (value) => readComparison(value, scope, declineThreshold),
  );
  return { ...outcome, comparison: receipt };
}

const governanceAudit = [
  ["CREATED", "author"],
  ["EDITED", "author"],
  ["SUBMITTED", "author"],
  ["APPROVED", "approver"],
  ["PUBLISHED", "publisher"],
] as const;

function readGovernance(value: unknown, scope: RunScope) {
  if (
    !object(value) ||
    value.sessionId !== scope.sessionId ||
    value.generation !== scope.generation ||
    value.selfApprovalStatus !== 403 ||
    !Array.isArray(value.diff) ||
    value.diff.length !== 1 ||
    !object(value.pinned) ||
    value.pinned.pending !== "RECEIVED" ||
    value.pinned.before !== "synthetic-policy-v2" ||
    typeof value.publishedVersion !== "string" ||
    !value.publishedVersion.startsWith("policy-") ||
    !uuid.test(value.publishedVersion.slice(7)) ||
    value.pinned.after !== value.publishedVersion ||
    !Array.isArray(value.history) ||
    value.history.length !== governanceAudit.length
  )
    return;
  const [difference] = value.diff as unknown[];
  if (
    !object(difference) ||
    difference.path !== "/thresholds/decline" ||
    difference.before !== 70 ||
    difference.after !== 85
  )
    return;
  const history = [];
  for (const [index, [action, actor]] of governanceAudit.entries()) {
    const entry: unknown = value.history[index];
    if (
      !object(entry) ||
      entry.action !== action ||
      entry.actor !== actor ||
      typeof entry.at !== "string" ||
      !Number.isFinite(Date.parse(entry.at))
    )
      return;
    history.push({ action, actor, at: entry.at });
  }
  return {
    threshold: { before: difference.before, after: difference.after },
    selfApprovalStatus: value.selfApprovalStatus,
    pinned: { before: value.pinned.before, after: value.pinned.after },
    history,
  };
}

export async function runPolicyGovernance(
  clients: ProductClients,
  scope: RunScope,
) {
  const { receipt, ...outcome } = await observePolicyRun(
    clients,
    scope,
    "policy-governance",
    {},
    (value) => readGovernance(value, scope),
  );
  return { ...outcome, governance: receipt };
}

function readDispute(value: Record<string, unknown>) {
  if (
    value.state !== "COMPLETE" ||
    typeof value.assessmentId !== "string" ||
    !uuid.test(value.assessmentId) ||
    !object(value.decision) ||
    value.decision.value !== "APPROVE" ||
    value.decision.version !== 1 ||
    value.decision.unchanged !== true ||
    !Array.isArray(value.snapshots) ||
    value.snapshots.length !== 3
  )
    return;
  const snapshots = [];
  for (const [index, snapshot] of (value.snapshots as unknown[]).entries()) {
    if (
      !object(snapshot) ||
      snapshot.disputes !== (index === 0 ? 0 : 1) ||
      snapshot.matureAssessments !== 1 ||
      snapshot.lostDisputes !== (index === 2 ? 1 : 0) ||
      snapshot.labeled !== snapshot.lostDisputes ||
      snapshot.falseNegatives !== snapshot.lostDisputes
    )
      return;
    const {
      disputes,
      lostDisputes,
      labeled,
      matureAssessments,
      falseNegatives,
    } = snapshot;
    snapshots.push({
      disputes,
      lostDisputes,
      labeled,
      matureAssessments,
      falseNegatives,
    });
  }
  return {
    decision: { value: value.decision.value, version: value.decision.version },
    snapshots,
  };
}

export async function runDisputeFeedback(
  clients: ProductClients,
  scope: RunScope,
  canContinue: () => Promise<boolean>,
) {
  const deadline = performance.now() + 8000;
  const timeline = [];
  let feedback: ReturnType<typeof readDispute>;
  while (performance.now() < deadline && (await canContinue())) {
    const start = performance.now();
    let httpStatus: number | null = null;
    let pending = false;
    try {
      const response = await clients.forward(
        "fraudEngine",
        scope.sessionId,
        scope.generation,
        "dispute-feedback",
        "POST",
        { runId: scope.runId },
      );
      httpStatus = response.status;
      if (httpStatus === 200) {
        const value: unknown = await response.json();
        if (
          object(value) &&
          value.sessionId === scope.sessionId &&
          value.generation === scope.generation
        ) {
          pending = value.state === "PENDING";
          if (!pending) feedback = readDispute(value);
        }
      } else await response.body?.cancel();
    } catch {
      // Transport failures are reported without product internals.
    }
    timeline.push({
      httpStatus,
      observedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - start),
    });
    if (!pending) break;
    await pause(250);
  }
  return {
    passed: feedback !== undefined,
    feedback: feedback ?? null,
    timeline,
  };
}

export type RunResult =
  | Omit<Awaited<ReturnType<typeof runAssessmentRetry>>, "passed">
  | Omit<Awaited<ReturnType<typeof runPolicyGovernance>>, "passed">
  | Omit<Awaited<ReturnType<typeof runDisputeFeedback>>, "passed">
  | Omit<Awaited<ReturnType<typeof runPolicyComparison>>, "passed">;
