import { parseCustomRouterModelId } from '@kilocode/auto-routing-contracts';
import type { ClassifierOutput } from '@kilocode/auto-routing-contracts/classifier';
import { AUTO_ROUTING_CLASSIFIER_METRICS_DATASET } from '@kilocode/sts-contracts';
import { formatError } from '@kilocode/worker-utils';
import { ClassifierRunError } from './model-classifier';

// Caller-supplied requested model IDs can be arbitrary strings or per-user
// custom-router slugs. Collapse them into a fixed, bounded label set so the
// Analytics Engine blob2 stays low-cardinality and bounded in length.
const CLASSIFIER_ANALYTICS_REQUESTED_MODEL_MAX_LENGTH = 128;
const CLASSIFIER_ANALYTICS_REQUESTED_MODEL_LABELS = {
  efficient: 'kilo-auto/efficient',
  frontier: 'kilo-auto/frontier',
  custom: 'kilo-auto/custom',
  other: 'other',
} as const;

export function normalizeRequestedModelAnalyticsLabel(requestedModel?: string | null): string {
  if (requestedModel == null) return '';
  const normalized = requestedModel.replace(/\0/g, '').trim().toLowerCase();
  if (normalized === '') return '';
  if (normalized.length > CLASSIFIER_ANALYTICS_REQUESTED_MODEL_MAX_LENGTH) {
    return CLASSIFIER_ANALYTICS_REQUESTED_MODEL_LABELS.other;
  }
  if (
    normalized === CLASSIFIER_ANALYTICS_REQUESTED_MODEL_LABELS.efficient ||
    normalized === CLASSIFIER_ANALYTICS_REQUESTED_MODEL_LABELS.frontier
  ) {
    return normalized;
  }
  if (parseCustomRouterModelId(normalized) !== null) {
    return CLASSIFIER_ANALYTICS_REQUESTED_MODEL_LABELS.custom;
  }
  return CLASSIFIER_ANALYTICS_REQUESTED_MODEL_LABELS.other;
}

// The v2 dataset starts at the 2026-06-11 slim-mirror cutover (PR #3975).
export const CLASSIFIER_ANALYTICS_DATASET = AUTO_ROUTING_CLASSIFIER_METRICS_DATASET;

// Ordered Analytics Engine v2 blob slots. The writer builds its blob buffer
// from CLASSIFIER_ANALYTICS_BLOB_ORDER and the admin SQL reader addresses
// columns through CLASSIFIER_ANALYTICS_BLOBS, so slot assignments have one
// source of truth.
export const CLASSIFIER_ANALYTICS_BLOBS = {
  classifierModel: 'blob1',
  requestedModel: 'blob2',
  status: 'blob3',
  taskType: 'blob4',
  subtaskType: 'blob5',
  contextComplexity: 'blob6',
  reasoningComplexity: 'blob7',
  executionMode: 'blob8',
  requiresTools: 'blob9',
  source: 'blob10',
} as const;

export type ClassifierAnalyticsBlobField = keyof typeof CLASSIFIER_ANALYTICS_BLOBS;

export const CLASSIFIER_ANALYTICS_BLOB_ORDER = [
  'classifierModel',
  'requestedModel',
  'status',
  'taskType',
  'subtaskType',
  'contextComplexity',
  'reasoningComplexity',
  'executionMode',
  'requiresTools',
  'source',
] as const satisfies ReadonlyArray<ClassifierAnalyticsBlobField>;

export const CLASSIFIER_ANALYTICS_DOUBLES = {
  durationMs: 'double1',
  costCredits: 'double2',
  confidence: 'double3',
  cacheHit: 'double4',
} as const;

export type ClassifierAnalyticsDoubleField = keyof typeof CLASSIFIER_ANALYTICS_DOUBLES;

export const CLASSIFIER_ANALYTICS_DOUBLE_ORDER = [
  'durationMs',
  'costCredits',
  'confidence',
  'cacheHit',
] as const satisfies ReadonlyArray<ClassifierAnalyticsDoubleField>;

export const CLASSIFIER_ANALYTICS_STATUS = {
  classified: 'classified',
  invalidJson: 'invalid_json',
  invalidEnvelope: 'invalid_envelope',
  policyDenied: 'policy_denied',
  errorPrefix: 'classifier_error:',
} as const;

export type ClassifierAnalyticsStatus =
  | typeof CLASSIFIER_ANALYTICS_STATUS.classified
  | typeof CLASSIFIER_ANALYTICS_STATUS.invalidJson
  | typeof CLASSIFIER_ANALYTICS_STATUS.invalidEnvelope
  | typeof CLASSIFIER_ANALYTICS_STATUS.policyDenied
  | `${typeof CLASSIFIER_ANALYTICS_STATUS.errorPrefix}${string}`;

// 'decision' rows are the complete /decide population; 'classify_only' rows are
// the manual-labeling population (partial and unweighted if the manual rate is
// throttled below 1) and must never enter the decision aggregates. Rows written
// before this field existed read blob10 as '' and are all decision rows.
export const CLASSIFIER_ANALYTICS_SOURCE = {
  decision: 'decision',
  classifyOnly: 'classify_only',
} as const;

export type ClassifierAnalyticsSource =
  | typeof CLASSIFIER_ANALYTICS_SOURCE.decision
  | typeof CLASSIFIER_ANALYTICS_SOURCE.classifyOnly;

// Every admin aggregate describes the /decide population only. Manual
// classify-only rows stay in the dataset, with their failure subtype and cost,
// for direct queries. Historic rows never wrote the source blob and are
// decision rows, so the filter excludes classify-only rather than matching
// 'decision'. `!=` would drop historic rows if the missing blob reads as NULL;
// if() returns its else branch whenever the condition is not true, so '' and
// NULL both stay counted.
export const CLASSIFIER_ANALYTICS_DECISION_ROWS_PREDICATE = `if(${CLASSIFIER_ANALYTICS_BLOBS.source} = '${CLASSIFIER_ANALYTICS_SOURCE.classifyOnly}', 0, 1) = 1`;

export function classifierErrorStatus(error: unknown): `classifier_error:${string}` {
  if (error instanceof ClassifierRunError) {
    return `${CLASSIFIER_ANALYTICS_STATUS.errorPrefix}${error.failureStage}`;
  }
  if (error instanceof Error && error.message.startsWith('Secrets Worker:')) {
    return `${CLASSIFIER_ANALYTICS_STATUS.errorPrefix}secret_error`;
  }
  return `${CLASSIFIER_ANALYTICS_STATUS.errorPrefix}unexpected_error`;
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
 *   blob2   = requestedModel canonicalized to kilo-auto/efficient,
 *             kilo-auto/frontier, kilo-auto/custom, other, or ''
 *   blob3   = status: 'classified', an invalid-request status,
 *             'policy_denied' when a policy forbids the classifier, or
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
 *   double1 = classifier model-call duration ms; forced to 0 for cache hits and policy denials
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

  const blobValues: Record<ClassifierAnalyticsBlobField, string> = {
    classifierModel,
    requestedModel: normalizeRequestedModelAnalyticsLabel(params.requestedModel),
    status: params.status,
    taskType: classification?.taskType ?? '',
    subtaskType: classification?.subtaskType ?? '',
    contextComplexity: classification?.contextComplexity ?? '',
    reasoningComplexity: classification?.reasoningComplexity ?? '',
    executionMode: classification?.executionMode ?? '',
    requiresTools: classification ? (classification.requiresTools ? '1' : '0') : '',
    source: params.source,
  };
  const ranClassifier =
    !params.cacheHit && params.status !== CLASSIFIER_ANALYTICS_STATUS.policyDenied;
  const doubleValues: Record<ClassifierAnalyticsDoubleField, number> = {
    durationMs: ranClassifier ? (params.classifierDurationMs ?? 0) : 0,
    costCredits: params.classifierCostCredits ?? 0,
    confidence: classification?.confidence ?? -1,
    cacheHit: params.cacheHit ? 1 : 0,
  };

  try {
    env.AUTO_ROUTING_CLASSIFIER_METRICS_V2.writeDataPoint({
      indexes: [classifierModel],
      blobs: CLASSIFIER_ANALYTICS_BLOB_ORDER.map(field => blobValues[field]),
      doubles: CLASSIFIER_ANALYTICS_DOUBLE_ORDER.map(field => doubleValues[field]),
    });
  } catch (error) {
    // Best effort only. Analytics must not affect routing responses, but
    // failures must stay observable through structured logs.
    console.warn(
      JSON.stringify({
        event: 'auto_routing_classifier_metrics_write_failed',
        source: params.source,
        status: params.status,
        ...formatError(error),
      })
    );
  }
}
