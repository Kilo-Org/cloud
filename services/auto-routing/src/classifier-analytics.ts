import type { ClassifierOutput } from '@kilocode/auto-routing-contracts/classifier';
import { ClassifierRunError } from './model-classifier';

export type ClassifierAnalyticsStatus =
  | 'classified'
  | 'invalid_json'
  | 'invalid_envelope'
  | `classifier_error:${string}`;

// 'decision' rows are the complete /decide population; 'classify_only' rows are
// the manual-labeling population (partial and unweighted if the manual rate is
// throttled below 1) and must never enter the decision aggregates. Rows written before this field existed read blob10 as ''
// and are all decision rows.
export type ClassifierAnalyticsSource = 'decision' | 'classify_only';

export function classifierErrorStatus(error: unknown): `classifier_error:${string}` {
  if (error instanceof ClassifierRunError) {
    return `classifier_error:${error.failureStage}`;
  }
  if (error instanceof Error && error.message.startsWith('Secrets Worker:')) {
    return 'classifier_error:secret_error';
  }
  return 'classifier_error:unexpected_error';
}

type ClassifierAnalyticsParams = {
  source: ClassifierAnalyticsSource;
  status: ClassifierAnalyticsStatus;
  classifierModel?: string | null;
  requestedModel?: string;
  classification?: ClassifierOutput;
  classifierDurationMs?: number;
  classifierCostCredits?: number | null;
  cacheHit?: boolean;
};

type ClassifierAnalyticsEnv = Pick<Env, 'AUTO_ROUTING_CLASSIFIER_METRICS_V2'>;

/**
 * Analytics Engine schema (v2 dataset). Only fields the admin panel or
 * future routing-decision analysis consume are recorded; request-level
 * context (apiKind, sessionId, messageCount, body bytes) lives in the
 * sampled auto_routing_decision logs instead.
 *   index1  = classifierModel, or "unknown" when no classifier call happened
 *   blob1   = classifierModel
 *   blob2   = requestedModel
 *   blob3   = status: 'classified', an invalid-request status, or
 *             classifier_error:<subtype> for classifier failures
 *             (which carry no classification, so classification-derived
 *             blobs are empty)
 *   blob4   = taskType
 *   blob5   = subtaskType
 *   blob6   = contextComplexity
 *   blob7   = reasoningComplexity
 *   blob8   = executionMode
 *   blob9   = "1" if classified request requires tools, "0" if not, "" if unknown
 *   blob10  = source: 'decision' or 'classify_only'; '' on historic rows,
 *             which are all decision rows. Decision aggregates must exclude
 *             'classify_only' with a NULL-safe predicate
 *             (if(blob10 = 'classify_only', 0, 1) = 1) rather than match
 *             'decision', so historic rows stay counted
 *   double1 = classifier model-call duration ms; forced to 0 for cache hits
 *             so duration queries (which filter double1 > 0) keep measuring
 *             model calls only — filter on double4, not the 0 sentinel, to
 *             select cache hits
 *   double2 = classifierCostCredits
 *   double3 = confidence, or -1 if unavailable
 *   double4 = "1" if the classification was served from cache, "0" if not
 */
export function writeClassifierMetricsDataPoint(
  env: ClassifierAnalyticsEnv,
  params: ClassifierAnalyticsParams
): void {
  const classifierModel = params.classifierModel || 'unknown';
  const classification = params.classification;

  try {
    env.AUTO_ROUTING_CLASSIFIER_METRICS_V2.writeDataPoint({
      indexes: [classifierModel],
      blobs: [
        classifierModel,
        params.requestedModel ?? '',
        params.status,
        classification?.taskType ?? '',
        classification?.subtaskType ?? '',
        classification?.contextComplexity ?? '',
        classification?.reasoningComplexity ?? '',
        classification?.executionMode ?? '',
        classification ? (classification.requiresTools ? '1' : '0') : '',
        params.source,
      ],
      doubles: [
        params.cacheHit ? 0 : (params.classifierDurationMs ?? 0),
        params.classifierCostCredits ?? 0,
        classification?.confidence ?? -1,
        params.cacheHit ? 1 : 0,
      ],
    });
  } catch {
    // Best effort only. Analytics must not affect routing responses.
  }
}
