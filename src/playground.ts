import { object, uuid } from "./protocol.js";
import type { ProductClients } from "./products.js";

export const assessmentRetry = "D05_ASSESSMENT";
const submissions = 5;
export const scenarios = [{ id: assessmentRetry, submissions }] as const;

export async function runAssessmentRetry(
  clients: ProductClients,
  scope: { sessionId: string; generation: number; runId: string },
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

export type RunResult = Omit<
  Awaited<ReturnType<typeof runAssessmentRetry>>,
  "passed"
>;
