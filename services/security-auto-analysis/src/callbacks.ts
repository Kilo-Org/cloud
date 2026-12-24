import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  ExecutionCallbackPayloadSchema,
  type CloudAgentSafeFailure,
} from '@kilocode/worker-utils/cloud-agent-failure';
import { resolveRuntimeEnvironment } from '@kilocode/worker-utils/runtime-authorization-contract';
import { DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL } from '@kilocode/worker-utils/security-auto-analysis-policy';
import {
  SECURITY_FINDING_AUDIT_OWNER_REQUIRED_MESSAGE,
  hasSupersededFindingIgnoredReason,
} from '@kilocode/worker-utils/security-finding-audit';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import { z } from 'zod';
import {
  getActiveAnalysisAttemptToken,
  getAnalysisActorById,
  getAnalysisQueueLifecycleState,
  getSecurityFindingById,
  type SecurityFindingRecord,
} from './db/queries.js';
import { transitionAnalysisCallbackLifecycle } from './analysis-start-lifecycle.js';
import { verifyAnalysisCallbackAttempt } from './callback-attempt.js';
import { logger, sanitizedExceptionName } from './logger.js';
import { readSecurityAutoAnalysisSecret } from './secrets';
import { generateTriageToken } from './token.js';
import { extractSandboxAnalysis as runSandboxExtraction } from './extraction.js';
import {
  fetchLatestAssistantText as fetchSessionAssistantText,
  fetchAnalysisResult,
  UpstreamResponseValidationError,
  type AnalysisResultRead,
} from './session-result.js';
import { maybeAutoDismissCompletedAnalysis } from './auto-dismiss.js';
import { trackSecurityAnalysisCompleted } from './posthog.js';
import {
  maybeAdmitAutoRemediationForCompletedAnalysis,
  dispatchSecurityLifecycleEventForFinding,
} from './remediation.js';
import type {
  AutoAnalysisFailureCode,
  SecurityFindingAnalysis,
  SecurityFindingSandboxAnalysis,
} from './types.js';

type CallbackFailure = CloudAgentSafeFailure;

export const SecurityAnalysisCallbackPayloadSchema = ExecutionCallbackPayloadSchema;

export type SecurityAnalysisCallbackPayload = z.infer<typeof SecurityAnalysisCallbackPayloadSchema>;

export const SecurityAnalysisCallbackMessageSchema = z.object({
  findingId: z.string().uuid(),
  attemptToken: z.string().min(1).optional(),
  payload: SecurityAnalysisCallbackPayloadSchema,
  requireRunning: z.literal(true).optional(),
});

export type SecurityAnalysisCallbackMessage = z.infer<typeof SecurityAnalysisCallbackMessageSchema>;

type CallbackFindingState = Pick<
  NonNullable<Awaited<ReturnType<typeof getSecurityFindingById>>>,
  'session_id' | 'cli_session_id' | 'ignored_reason' | 'analysis_status'
> & {
  /** Canonical queue lifecycle status; absent only for legacy findings without a queue row. */
  queue_status?: string | null;
};

function callbackIsTerminal(finding: CallbackFindingState): boolean {
  return (
    finding.queue_status === 'completed' ||
    finding.queue_status === 'failed' ||
    finding.analysis_status === 'completed' ||
    finding.analysis_status === 'failed'
  );
}

export type CallbackDisposition =
  | 'process'
  | 'stale-session'
  | 'stale-attempt'
  | 'superseded'
  | 'already-terminal';

type CompletedCallbackStatus =
  | CallbackDisposition
  | 'missing'
  | 'completed-finalized'
  | 'result-missing'
  | 'result-too-large'
  | 'result-refused';

export function classifyAnalysisCallback(
  finding: CallbackFindingState,
  payload: SecurityAnalysisCallbackPayload,
  attempt?: { expected: string; active: string | null | undefined }
): CallbackDisposition {
  const queueStatus = finding.queue_status ?? null;
  if (queueStatus === 'queued') return 'stale-attempt';
  const terminal = callbackIsTerminal(finding);
  const queueRunningProjectionMismatch =
    queueStatus === 'running' && !terminal && finding.analysis_status !== 'running';
  const activeForStaleAttempt =
    queueStatus === 'pending' || queueStatus === 'running'
      ? true
      : queueStatus === null &&
        !terminal &&
        (finding.analysis_status === 'pending' || finding.analysis_status === 'running');
  if (
    attempt &&
    (queueRunningProjectionMismatch ||
      (attempt.active !== attempt.expected && activeForStaleAttempt))
  ) {
    return 'stale-attempt';
  }
  const sessionMismatch =
    (payload.cloudAgentSessionId &&
      finding.session_id &&
      payload.cloudAgentSessionId !== finding.session_id) ||
    (payload.kiloSessionId &&
      finding.cli_session_id &&
      payload.kiloSessionId !== finding.cli_session_id);
  if (sessionMismatch) return 'stale-session';
  if (hasSupersededFindingIgnoredReason(finding.ignored_reason)) return 'superseded';
  if (terminal) return 'already-terminal';
  return 'process';
}

function classifyAnalysisFailureText(message?: string): AutoAnalysisFailureCode | undefined {
  const normalized = message?.toLowerCase();
  if (!normalized) return undefined;
  if (normalized.includes('timeout') || normalized.includes('timed out')) {
    return 'NETWORK_TIMEOUT';
  }
  if (
    normalized.includes('502') ||
    normalized.includes('503') ||
    normalized.includes('504') ||
    normalized.includes('upstream') ||
    normalized.includes('5xx')
  ) {
    return 'UPSTREAM_5XX';
  }
  return undefined;
}

function classifyStructuredAnalysisFailure(
  failure?: CallbackFailure
): AutoAnalysisFailureCode | undefined {
  if (
    failure?.code === 'wrapper_no_output' ||
    failure?.code === 'wrapper_ping_timeout' ||
    failure?.subtype?.endsWith('_timeout')
  ) {
    return 'NETWORK_TIMEOUT';
  }
  return classifyAnalysisFailureText(failure?.message);
}

export function mapAnalysisCallbackFailure(params: {
  status: 'failed' | 'interrupted';
  errorMessage?: string;
  failure?: CallbackFailure;
}): { errorMessage: string; failureCode: AutoAnalysisFailureCode } {
  const errorMessage = params.failure?.message ?? params.errorMessage;
  if (params.status === 'interrupted') {
    return {
      errorMessage: `Analysis interrupted: ${errorMessage ?? 'unknown reason'}`,
      failureCode: 'STATE_GUARD_REJECTED',
    };
  }

  const failureCode =
    classifyStructuredAnalysisFailure(params.failure) ??
    classifyAnalysisFailureText(params.errorMessage) ??
    'START_CALL_AMBIGUOUS';
  return { errorMessage: errorMessage ?? 'Analysis failed', failureCode };
}

export type AnalysisCallbackStage = 'attempt_verification' | 'callback_finalization';

export type AnalysisCallbackFailureReason =
  | 'missing_triggered_by_user'
  | 'analysis_actor_unavailable'
  | 'secret_unavailable'
  | 'validation_failed'
  | 'database_rejected'
  | 'database_transient'
  | 'database_error'
  | 'timeout'
  | 'upstream_permanent'
  | 'upstream_transient'
  | 'configuration_error'
  | 'audit_invariant_violation'
  | 'network_error'
  | 'unknown';

/** A deterministic callback failure that retrying cannot resolve. */
export class AnalysisCallbackFailureError extends Error {
  readonly reason: 'missing_triggered_by_user' | 'analysis_actor_unavailable';
  readonly retryable = false;

  constructor(reason: 'missing_triggered_by_user' | 'analysis_actor_unavailable', message: string) {
    super(message);
    this.name = 'AnalysisCallbackFailureError';
    this.reason = reason;
  }
}

export type AnalysisCallbackErrorClassification = {
  stage: AnalysisCallbackStage;
  reason: AnalysisCallbackFailureReason;
  retryable: boolean;
  exceptionName: string;
  errorCode?: string;
  httpStatus?: number;
};

const SECRET_UNAVAILABLE_REASONS = new Set(['missing', 'not_granted', 'denied', 'unavailable']);
const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
const BOUNDED_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,31}$/;
const DETERMINISTIC_SQLSTATE_PATTERN = /^(?:22|23|42)/;
const TRANSIENT_SQLSTATE_PATTERN = /^(?:08|40|53|57|58|XX)/;
const CONFIGURATION_ERROR_MESSAGES = new Set([
  'ENVIRONMENT must be "production" or "development"',
  'production requires the STS service binding',
  'database_not_configured',
  'Cannot read secrets: the STS service binding is missing',
  'INTERNAL_API_SECRET is only served by the development Secrets Store profile',
  'workerSecretsFor called with mismatched broker proof options for one binding',
  'broker proof caller is not a workload name',
  'broker proof environment is not an STS environment',
  'STS_BROKER_CALLER_HMAC_KEY is missing',
  'STS_BROKER_CALLER_HMAC_KEY is malformed',
]);
const CONFIGURATION_ERROR_MESSAGE_PATTERNS = [
  /^(?:NEXTAUTH_SECRET|CALLBACK_TOKEN_SECRET|INTERNAL_API_SECRET) is not configured$/,
];
const AUDIT_INVARIANT_MESSAGES = new Set([
  SECURITY_FINDING_AUDIT_OWNER_REQUIRED_MESSAGE,
  // Legacy messages from in-flight deployments predating the shared helper.
  'Security analysis finding has no audit owner',
  'Terminal Security Finding analysis has no completion time',
  'Security remediation finding has no audit owner',
  'Human remediation request requires an authoritative actor',
]);

function boundedErrorCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (SECRET_UNAVAILABLE_REASONS.has(value)) return value;
  if (SQLSTATE_PATTERN.test(value) || BOUNDED_ERROR_CODE_PATTERN.test(value)) return value;
  return undefined;
}

function errorChain(error: unknown): Array<Record<string, unknown>> {
  const chain: Array<Record<string, unknown>> = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (current === null || typeof current !== 'object') break;
    const record = current as Record<string, unknown>;
    chain.push(record);
    current = record.cause;
  }
  return chain;
}

function firstBoundedErrorCode(chain: Array<Record<string, unknown>>): string | undefined {
  for (const entry of chain) {
    const code = boundedErrorCode(entry.code);
    if (code) return code;
  }
  return undefined;
}

function sqlstateCandidate(chain: Array<Record<string, unknown>>): string | undefined {
  for (const entry of chain) {
    if (typeof entry.code !== 'string') continue;
    // SQLSTATE classes start with a digit or with "XX"; this excludes POSIX codes like EPERM.
    if (SQLSTATE_PATTERN.test(entry.code) && /^(?:[0-9]|XX)/.test(entry.code)) return entry.code;
  }
  return undefined;
}

function httpStatusFromEntry(entry: Record<string, unknown>): number | undefined {
  const candidates = [entry.httpStatus, entry.status, entry.statusCode];
  const response = entry.response;
  if (response && typeof response === 'object') {
    candidates.push((response as Record<string, unknown>).status);
  }
  for (const candidate of candidates) {
    if (
      typeof candidate === 'number' &&
      Number.isInteger(candidate) &&
      candidate >= 400 &&
      candidate <= 599
    ) {
      return candidate;
    }
  }
  return undefined;
}

function isConfigurationErrorMessage(message: unknown): boolean {
  return (
    typeof message === 'string' &&
    (CONFIGURATION_ERROR_MESSAGES.has(message) ||
      CONFIGURATION_ERROR_MESSAGE_PATTERNS.some(pattern => pattern.test(message)))
  );
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isAuditInvariantMessage(message: unknown): boolean {
  return typeof message === 'string' && AUDIT_INVARIANT_MESSAGES.has(message);
}

export function classifyAnalysisCallbackError(
  error: unknown,
  stage: AnalysisCallbackStage
): AnalysisCallbackErrorClassification {
  const exceptionName = sanitizedExceptionName(error);
  const chain = errorChain(error);
  const errorCode = firstBoundedErrorCode(chain);
  const classified = {
    stage,
    exceptionName,
    ...(errorCode ? { errorCode } : {}),
  };

  for (const entry of chain) {
    if (entry instanceof AnalysisCallbackFailureError) {
      return { ...classified, reason: entry.reason, retryable: entry.retryable };
    }
    if (entry instanceof SecretUnavailableError) {
      return {
        ...classified,
        reason: 'secret_unavailable',
        retryable: entry.retryable,
        errorCode: SECRET_UNAVAILABLE_REASONS.has(entry.reason) ? entry.reason : errorCode,
      };
    }
    if (
      entry instanceof UpstreamResponseValidationError ||
      entry.name === 'UpstreamResponseValidationError'
    ) {
      return { ...classified, reason: 'upstream_transient', retryable: true };
    }
    if (entry instanceof z.ZodError || entry.name === 'ZodError') {
      return { ...classified, reason: 'validation_failed', retryable: false };
    }
    if (entry.name === 'RetryableGitHubRepositoryError') {
      return { ...classified, reason: 'upstream_transient', retryable: true };
    }
    if (entry.name === 'TimeoutError' || entry.name === 'AbortError') {
      return { ...classified, reason: 'timeout', retryable: true };
    }
  }

  const sqlstate = sqlstateCandidate(chain);
  if (sqlstate) {
    const withCode = { ...classified, errorCode: sqlstate };
    if (sqlstate === '57014') return { ...withCode, reason: 'timeout', retryable: true };
    if (DETERMINISTIC_SQLSTATE_PATTERN.test(sqlstate)) {
      return { ...withCode, reason: 'database_rejected', retryable: false };
    }
    if (TRANSIENT_SQLSTATE_PATTERN.test(sqlstate)) {
      return { ...withCode, reason: 'database_transient', retryable: true };
    }
    return { ...withCode, reason: 'database_error', retryable: true };
  }

  if (errorCode === 'ETIMEDOUT') {
    return { ...classified, reason: 'timeout', retryable: true };
  }

  let httpStatus: number | undefined;
  for (const entry of chain) {
    httpStatus ??= httpStatusFromEntry(entry);
  }
  if (httpStatus !== undefined) {
    const withStatus = { ...classified, httpStatus };
    return isRetryableHttpStatus(httpStatus)
      ? { ...withStatus, reason: 'upstream_transient', retryable: true }
      : { ...withStatus, reason: 'upstream_permanent', retryable: false };
  }

  for (const entry of chain) {
    if (isConfigurationErrorMessage(entry.message)) {
      return { ...classified, reason: 'configuration_error', retryable: false };
    }
    if (isAuditInvariantMessage(entry.message)) {
      return { ...classified, reason: 'audit_invariant_violation', retryable: false };
    }
  }

  if (exceptionName === 'TypeError' || /^E[A-Z0-9_]+$/.test(errorCode ?? '')) {
    return { ...classified, reason: 'network_error', retryable: true };
  }

  return { ...classified, reason: 'unknown', retryable: true };
}

type ExtractSandboxAnalysis = (params: {
  finding: NonNullable<Awaited<ReturnType<typeof getSecurityFindingById>>>;
  rawMarkdown: string;
}) => Promise<SecurityFindingSandboxAnalysis>;

type MaybeAutoDismissAnalysis = (params: {
  findingId: string;
  analysis: SecurityFindingAnalysis;
  finding: NonNullable<Awaited<ReturnType<typeof getSecurityFindingById>>>;
}) => Promise<void>;

type TrackCompletedAnalysis = (params: {
  findingId: string;
  analysis: SecurityFindingAnalysis;
  finding: NonNullable<Awaited<ReturnType<typeof getSecurityFindingById>>>;
}) => Promise<void>;

type MaybeAutoRemediateAnalysis = (params: {
  findingId: string;
  analysis: SecurityFindingAnalysis;
  finding: NonNullable<Awaited<ReturnType<typeof getSecurityFindingById>>>;
}) => Promise<void>;

const COMPLETED_CALLBACK_MAX_ATTEMPTS = 3;
const COMPLETED_CALLBACK_RETRY_DELAY_MS = 5000;

const RESULT_FAILURES = {
  refused: {
    status: 'result-refused',
    errorMessage: 'Analysis completed but its result was not authorized',
    failureCode: 'STATE_GUARD_REJECTED',
  },
  too_large: {
    status: 'result-too-large',
    errorMessage: 'Analysis completed but its result exceeded the read limit',
    failureCode: 'STATE_GUARD_REJECTED',
  },
  missing: {
    status: 'result-missing',
    errorMessage: 'Analysis completed but callback result text was missing',
    failureCode: 'START_CALL_AMBIGUOUS',
  },
} as const;

type FetchLatestAssistantText = (params: { kiloSessionId: string }) => Promise<AnalysisResultRead>;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function runBestEffort(params: {
  findingId: string;
  label: string;
  fn: () => Promise<void>;
}): Promise<void> {
  return (async () => {
    try {
      await params.fn();
    } catch (error) {
      console.error(`Security analysis callback ${params.label} failed`, {
        findingId: params.findingId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
}

async function runDeferredOrInline(params: {
  ctx: ExecutionContext | undefined;
  findingId: string;
  label: string;
  fn: () => Promise<void>;
}): Promise<void> {
  const task = runBestEffort(params);
  if (params.ctx) {
    params.ctx.waitUntil(task);
    return;
  }
  await task;
}

export async function resolveCompletedCallbackMarkdown(params: {
  payload: SecurityAnalysisCallbackPayload;
  fetchLatestAssistantText?: FetchLatestAssistantText;
  sleep?: (ms: number) => Promise<void>;
}): Promise<AnalysisResultRead> {
  const callbackText = params.payload.lastAssistantMessageText?.trim();
  if (callbackText) return callbackText;
  if (!params.payload.kiloSessionId || !params.fetchLatestAssistantText) return null;

  const delay = params.sleep ?? sleep;
  for (let attempt = 1; attempt <= COMPLETED_CALLBACK_MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) await delay(COMPLETED_CALLBACK_RETRY_DELAY_MS);
    const snapshotText = await params.fetchLatestAssistantText({
      kiloSessionId: params.payload.kiloSessionId,
    });
    if (typeof snapshotText !== 'string') {
      if (snapshotText !== null) return snapshotText;
      continue;
    }
    const normalized = snapshotText.trim();
    if (normalized) return normalized;
  }
  return null;
}

export type PreloadedAnalysisCallbackState = {
  finding: SecurityFindingRecord;
  activeAttemptToken: string | null;
  queueStatus?: 'queued' | 'pending' | 'running' | 'completed' | 'failed' | null;
};

export type AnalysisCallbackPreludeResult =
  | { status: 'missing' | Exclude<CallbackDisposition, 'process'> }
  | { status: 'process'; finding: SecurityFindingRecord; attemptToken: string };

export async function resolveAnalysisCallbackPrelude(params: {
  db: WorkerDb;
  findingId: string;
  attemptToken?: string;
  payload: SecurityAnalysisCallbackPayload;
  preloaded?: PreloadedAnalysisCallbackState;
  resolveAlreadyTerminal?: (finding: SecurityFindingRecord) => {
    findingStatus: 'completed' | 'failed';
    failureCode: AutoAnalysisFailureCode | null;
    errorMessage: string | null;
  };
}): Promise<AnalysisCallbackPreludeResult> {
  const finding = params.preloaded
    ? params.preloaded.finding
    : await getSecurityFindingById(params.db, params.findingId);
  if (!finding) return { status: 'missing' };
  let activeAttemptToken: string | null;
  let queueStatus: string | null;
  if (params.preloaded) {
    activeAttemptToken = params.preloaded.activeAttemptToken;
    queueStatus = params.preloaded.queueStatus ?? null;
  } else {
    const queueState = await getAnalysisQueueLifecycleState(params.db, params.findingId);
    queueStatus = queueState?.queueStatus ?? null;
    activeAttemptToken =
      queueState &&
      (queueState.queueStatus === null ||
        queueState.queueStatus === 'pending' ||
        queueState.queueStatus === 'running')
        ? queueState.claimToken
        : null;
  }
  const explicitAttemptToken = params.attemptToken;
  const attemptToken = explicitAttemptToken ?? activeAttemptToken ?? undefined;
  const classifiedFinding: CallbackFindingState = queueStatus
    ? { ...finding, queue_status: queueStatus }
    : finding;
  const lifecycleStatus = queueStatus ?? finding.analysis_status;
  if (
    !attemptToken &&
    (lifecycleStatus === 'pending' || lifecycleStatus === 'running' || lifecycleStatus === 'queued')
  ) {
    return { status: 'stale-attempt' };
  }

  const disposition = attemptToken
    ? classifyAnalysisCallback(classifiedFinding, params.payload, {
        expected: attemptToken,
        active: activeAttemptToken,
      })
    : classifyAnalysisCallback(classifiedFinding, params.payload);
  if (disposition === 'stale-session' || disposition === 'stale-attempt') {
    return { status: disposition };
  }
  if (disposition === 'already-terminal') {
    const resolveAlreadyTerminal = params.resolveAlreadyTerminal;
    // Only heal an active queue claim that this callback explicitly names. Falling back to a
    // newly claimed active token must not settle a fresh re-analysis for an older terminal
    // finding, and a terminal queue row needs no repair write.
    if (
      explicitAttemptToken !== undefined &&
      activeAttemptToken === explicitAttemptToken &&
      (queueStatus === 'pending' || queueStatus === 'running') &&
      resolveAlreadyTerminal
    ) {
      await transitionAnalysisCallbackLifecycle(params.db, {
        findingId: params.findingId,
        attemptToken: explicitAttemptToken,
        outcome: {
          type: 'already-terminal',
          ...resolveAlreadyTerminal(finding),
        },
      });
    }
    return { status: disposition };
  }
  if (disposition === 'superseded') {
    if (attemptToken) {
      await transitionAnalysisCallbackLifecycle(params.db, {
        findingId: params.findingId,
        attemptToken,
        outcome: { type: 'superseded' },
      });
    }
    return { status: disposition };
  }
  if (!attemptToken) return { status: 'stale-attempt' };
  return { status: 'process', finding, attemptToken };
}

export async function finalizeCompletedAnalysisCallback(params: {
  db: WorkerDb;
  findingId: string;
  attemptToken?: string;
  payload: SecurityAnalysisCallbackPayload;
  ctx?: ExecutionContext;
  preloaded?: PreloadedAnalysisCallbackState;
  extractSandboxAnalysis: ExtractSandboxAnalysis;
  maybeAutoDismissAnalysis?: MaybeAutoDismissAnalysis;
  maybeAutoRemediateAnalysis?: MaybeAutoRemediateAnalysis;
  trackCompletedAnalysis?: TrackCompletedAnalysis;
  fetchLatestAssistantText?: (params: {
    kiloSessionId: string;
    claim: string;
    analysis: SecurityFindingRecord['analysis'];
  }) => Promise<AnalysisResultRead>;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{
  status: CompletedCallbackStatus;
}> {
  const prelude = await resolveAnalysisCallbackPrelude({
    db: params.db,
    findingId: params.findingId,
    attemptToken: params.attemptToken,
    payload: params.payload,
    preloaded: params.preloaded,
    resolveAlreadyTerminal: finding => {
      const findingStatus = finding.analysis_status === 'failed' ? 'failed' : 'completed';
      return {
        findingStatus,
        failureCode: findingStatus === 'failed' ? 'START_CALL_AMBIGUOUS' : null,
        errorMessage:
          findingStatus === 'failed'
            ? 'Analysis completed but callback result text was missing'
            : null,
      };
    },
  });
  if (prelude.status !== 'process') return { status: prelude.status };
  const { finding, attemptToken } = prelude;

  const readResult = params.fetchLatestAssistantText;
  const rawMarkdown = await resolveCompletedCallbackMarkdown({
    payload: params.payload,
    fetchLatestAssistantText:
      readResult &&
      (({ kiloSessionId }) =>
        readResult({ kiloSessionId, claim: attemptToken, analysis: finding.analysis })),
    sleep: params.sleep,
  });
  if (typeof rawMarkdown !== 'string') {
    const failure = RESULT_FAILURES[rawMarkdown?.kind ?? 'missing'];
    const lifecycleTransition = await transitionAnalysisCallbackLifecycle(params.db, {
      findingId: params.findingId,
      attemptToken,
      outcome: {
        type: 'failed',
        errorMessage: failure.errorMessage,
        failureCode: failure.failureCode,
      },
    });
    if (lifecycleTransition.status === 'stale-attempt') return { status: 'stale-attempt' };
    if (lifecycleTransition.status === 'superseded') return { status: 'superseded' };
    return { status: failure.status };
  }

  const sandboxAnalysis = await params.extractSandboxAnalysis({ finding, rawMarkdown });
  const priorAnalysis = finding.analysis ?? undefined;
  const completedAnalysis: SecurityFindingAnalysis = {
    ...priorAnalysis,
    sandboxAnalysis,
    rawMarkdown,
    analyzedAt: new Date().toISOString(),
    modelUsed:
      sandboxAnalysis.modelUsed ?? priorAnalysis?.analysisModel ?? priorAnalysis?.modelUsed,
    analysisModel: priorAnalysis?.analysisModel,
    triageModel: priorAnalysis?.triageModel,
    triggeredByUserId: priorAnalysis?.triggeredByUserId,
    correlationId: priorAnalysis?.correlationId,
  };

  const lifecycleTransition = await transitionAnalysisCallbackLifecycle(params.db, {
    findingId: params.findingId,
    attemptToken,
    outcome: {
      type: 'completed',
      analysis: completedAnalysis,
    },
  });
  if (lifecycleTransition.status === 'superseded') return { status: 'superseded' };
  if (lifecycleTransition.status === 'stale-attempt') return { status: 'stale-attempt' };

  // The terminal persist already committed, so the post-commit follow-ups are
  // best-effort. A throw here must not fail the callback (a retry would hit the
  // already-terminal guard and never re-run them) and must not skip the
  // lifecycle push the FromEnv wrapper emits after this returns.
  const followUp = (label: string, fn: () => Promise<void>) =>
    runBestEffort({
      findingId: params.findingId,
      label: `${label} follow-up`,
      fn,
    });

  const autoDismissFollowUp = () =>
    followUp('auto-dismiss', async () => {
      await params.maybeAutoDismissAnalysis?.({
        findingId: params.findingId,
        analysis: completedAnalysis,
        finding,
      });
    });
  const autoRemediateFollowUp = () =>
    followUp('auto-remediate', async () => {
      await params.maybeAutoRemediateAnalysis?.({
        findingId: params.findingId,
        analysis: completedAnalysis,
        finding,
      });
    });
  const trackCompletedFollowUp = () =>
    followUp('track-completed', async () => {
      await params.trackCompletedAnalysis?.({
        findingId: params.findingId,
        analysis: completedAnalysis,
        finding,
      });
    });

  if (params.ctx) {
    // Auto-dismiss must commit its durable dismissal before auto-remediate checks
    // eligibility; completion tracking is independent and runs concurrently.
    const autoDismissTask = autoDismissFollowUp();
    const autoRemediateTask = autoDismissTask.then(autoRemediateFollowUp);
    params.ctx.waitUntil(autoDismissTask);
    params.ctx.waitUntil(autoRemediateTask);
    params.ctx.waitUntil(trackCompletedFollowUp());
  } else {
    await autoDismissFollowUp();
    await autoRemediateFollowUp();
    await trackCompletedFollowUp();
  }
  return { status: 'completed-finalized' };
}

export async function finalizeFailedAnalysisCallback(params: {
  db: WorkerDb;
  findingId: string;
  attemptToken?: string;
  payload: SecurityAnalysisCallbackPayload;
  preloaded?: PreloadedAnalysisCallbackState;
}): Promise<{ status: 'missing' | CallbackDisposition | 'failed-finalized' }> {
  const prelude = await resolveAnalysisCallbackPrelude({
    db: params.db,
    findingId: params.findingId,
    attemptToken: params.attemptToken,
    payload: params.payload,
    preloaded: params.preloaded,
    resolveAlreadyTerminal: finding => {
      const findingStatus = finding.analysis_status === 'completed' ? 'completed' : 'failed';
      const failure =
        findingStatus === 'failed'
          ? mapAnalysisCallbackFailure({
              status: params.payload.status === 'interrupted' ? 'interrupted' : 'failed',
              errorMessage: params.payload.errorMessage,
              failure: params.payload.failure,
            })
          : null;
      return {
        findingStatus,
        failureCode: failure?.failureCode ?? null,
        errorMessage: failure?.errorMessage ?? null,
      };
    },
  });
  if (prelude.status !== 'process') return { status: prelude.status };
  const { attemptToken } = prelude;

  const failure = mapAnalysisCallbackFailure({
    status: params.payload.status === 'interrupted' ? 'interrupted' : 'failed',
    errorMessage: params.payload.errorMessage,
    failure: params.payload.failure,
  });
  const lifecycleTransition = await transitionAnalysisCallbackLifecycle(params.db, {
    findingId: params.findingId,
    attemptToken,
    outcome: {
      type: 'failed',
      errorMessage: failure.errorMessage,
      failureCode: failure.failureCode,
    },
  });
  if (lifecycleTransition.status === 'superseded') return { status: 'superseded' };
  if (lifecycleTransition.status === 'stale-attempt') return { status: 'stale-attempt' };
  return { status: 'failed-finalized' };
}

export async function finalizeFailedAnalysisCallbackFromEnv(params: {
  env: CloudflareEnv;
  findingId: string;
  attemptToken?: string;
  payload: SecurityAnalysisCallbackPayload;
  ctx?: ExecutionContext;
  db?: WorkerDb;
  preloaded?: PreloadedAnalysisCallbackState;
}): Promise<{ status: 'missing' | CallbackDisposition | 'failed-finalized' }> {
  const db =
    params.db ?? getWorkerDb(params.env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
  const result = await finalizeFailedAnalysisCallback({
    db,
    findingId: params.findingId,
    attemptToken: params.attemptToken,
    payload: params.payload,
    preloaded: params.preloaded,
  });
  if (result.status === 'failed-finalized') {
    await runDeferredOrInline({
      ctx: params.ctx,
      findingId: params.findingId,
      label: 'lifecycle-push',
      fn: () =>
        dispatchSecurityLifecycleEventForFinding({
          env: params.env,
          db,
          findingId: params.findingId,
          event: 'analysis_failed',
          ctx: params.ctx,
        }),
    });
  }
  return result;
}

export async function finalizeCompletedAnalysisCallbackFromEnv(params: {
  env: CloudflareEnv;
  findingId: string;
  attemptToken?: string;
  payload: SecurityAnalysisCallbackPayload;
  ctx?: ExecutionContext;
  db?: WorkerDb;
  preloaded?: PreloadedAnalysisCallbackState;
}): Promise<{
  status: CompletedCallbackStatus;
}> {
  const db =
    params.db ?? getWorkerDb(params.env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
  const result = await finalizeCompletedAnalysisCallback({
    db,
    findingId: params.findingId,
    attemptToken: params.attemptToken,
    payload: params.payload,
    ctx: params.ctx,
    preloaded: params.preloaded,
    fetchLatestAssistantText: ({ kiloSessionId, claim, analysis }) =>
      fetchAnalysisResult(
        params.env,
        {
          findingId: params.findingId,
          cloudAgentSessionId: params.payload.cloudAgentSessionId,
          kiloSessionId,
          claim,
        },
        analysis?.resultReadAuth === 'sts',
        async () => {
          const userId = analysis?.triggeredByUserId;
          if (!userId) return null;
          const nextAuthSecret = await readSecurityAutoAnalysisSecret(
            params.env,
            'NEXTAUTH_SECRET',
            params.ctx
          );
          return fetchSessionAssistantText({
            sessionId: kiloSessionId,
            userId,
            sessionIngestWorkerUrl: params.env.SESSION_INGEST_WORKER_URL,
            nextAuthSecret,
          });
        },
        params.ctx
      ),
    extractSandboxAnalysis: async ({ finding, rawMarkdown }) => {
      const triggeredByUserId = finding.analysis?.triggeredByUserId;
      if (!triggeredByUserId) {
        throw new AnalysisCallbackFailureError(
          'missing_triggered_by_user',
          'Cannot extract completed security analysis without triggeredByUserId'
        );
      }
      const actor = await getAnalysisActorById(db, triggeredByUserId);
      if (!actor) {
        throw new AnalysisCallbackFailureError(
          'analysis_actor_unavailable',
          'Analysis actor is unavailable'
        );
      }
      const [nextAuthSecret] = await Promise.all([
        readSecurityAutoAnalysisSecret(params.env, 'NEXTAUTH_SECRET', params.ctx),
      ]);
      const authToken = await generateTriageToken(
        actor,
        nextAuthSecret,
        resolveRuntimeEnvironment(params.env.ENVIRONMENT),
        finding.owned_by_organization_id ?? undefined
      );
      return runSandboxExtraction({
        finding,
        rawMarkdown,
        authToken,
        model:
          finding.analysis?.analysisModel ??
          finding.analysis?.modelUsed ??
          DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL,
        backendBaseUrl: params.env.KILOCODE_BACKEND_BASE_URL,
        organizationId: finding.owned_by_organization_id ?? undefined,
      });
    },
    maybeAutoDismissAnalysis: async ({ findingId, finding, analysis }) => {
      await maybeAutoDismissCompletedAnalysis({
        db,
        env: params.env,
        findingId,
        finding,
        analysis,
        ctx: params.ctx,
      });
    },
    maybeAutoRemediateAnalysis: async ({ findingId }) => {
      await maybeAdmitAutoRemediationForCompletedAnalysis({
        db,
        env: params.env,
        findingId,
        ctx: params.ctx,
      });
    },
    trackCompletedAnalysis: async ({ findingId, finding, analysis }) => {
      await trackSecurityAnalysisCompleted({
        env: params.env,
        findingId,
        finding,
        analysis,
      });
    },
  });
  if (result.status === 'completed-finalized') {
    await runDeferredOrInline({
      ctx: params.ctx,
      findingId: params.findingId,
      label: 'lifecycle-push',
      fn: () =>
        dispatchSecurityLifecycleEventForFinding({
          env: params.env,
          db,
          findingId: params.findingId,
          event: 'analysis_completed',
          ctx: params.ctx,
        }),
    });
  } else if (
    result.status === 'result-missing' ||
    result.status === 'result-too-large' ||
    result.status === 'result-refused'
  ) {
    await runDeferredOrInline({
      ctx: params.ctx,
      findingId: params.findingId,
      label: 'lifecycle-push',
      fn: () =>
        dispatchSecurityLifecycleEventForFinding({
          env: params.env,
          db,
          findingId: params.findingId,
          event: 'analysis_failed',
          ctx: params.ctx,
        }),
    });
  }
  return result;
}

export async function finalizeAnalysisCallbackFromEnv(params: {
  env: CloudflareEnv;
  findingId: string;
  attemptToken?: string;
  payload: SecurityAnalysisCallbackPayload;
  ctx?: ExecutionContext;
  db?: WorkerDb;
  preloaded?: PreloadedAnalysisCallbackState;
}): Promise<{
  status: CompletedCallbackStatus | 'failed-finalized';
}> {
  return params.payload.status === 'completed'
    ? finalizeCompletedAnalysisCallbackFromEnv(params)
    : finalizeFailedAnalysisCallbackFromEnv(params);
}

function callbackFailureCode(reason: AnalysisCallbackFailureReason): AutoAnalysisFailureCode {
  switch (reason) {
    case 'missing_triggered_by_user':
      return 'MISSING_OWNERSHIP';
    case 'analysis_actor_unavailable':
      return 'ACTOR_RESOLUTION_FAILED';
    case 'secret_unavailable':
    case 'configuration_error':
      return 'INVALID_CONFIG';
    case 'upstream_permanent':
      return 'PERMISSION_DENIED_PERMANENT';
    default:
      return 'STATE_GUARD_REJECTED';
  }
}

async function settleDeterministicCallbackFailure(params: {
  env: CloudflareEnv;
  findingId: string;
  attemptToken?: string;
  classification: AnalysisCallbackErrorClassification;
  ctx?: ExecutionContext;
}): Promise<'settled' | 'no-active-attempt'> {
  const connectionString = params.env.HYPERDRIVE?.connectionString;
  if (!connectionString) throw new Error('database_not_configured');
  const db = getWorkerDb(connectionString, { statement_timeout: 30_000 });
  const attemptToken =
    params.attemptToken ?? (await getActiveAnalysisAttemptToken(db, params.findingId)) ?? undefined;
  if (!attemptToken) return 'no-active-attempt';
  const transition = await transitionAnalysisCallbackLifecycle(db, {
    findingId: params.findingId,
    attemptToken,
    outcome: {
      type: 'failed',
      errorMessage: `Security analysis callback failed: ${params.classification.reason}`,
      failureCode: callbackFailureCode(params.classification.reason),
    },
  });
  if (transition.status === 'failed') {
    await runDeferredOrInline({
      ctx: params.ctx,
      findingId: params.findingId,
      label: 'lifecycle-push',
      fn: () =>
        dispatchSecurityLifecycleEventForFinding({
          env: params.env,
          db,
          findingId: params.findingId,
          event: 'analysis_failed',
          ctx: params.ctx,
        }),
    });
  }
  return transition.status === 'stale-attempt' ? 'no-active-attempt' : 'settled';
}

export async function consumeAnalysisCallbackBatch(
  batch: MessageBatch<unknown>,
  env: CloudflareEnv,
  finalizeCallback = finalizeAnalysisCallbackFromEnv,
  ctx?: ExecutionContext
): Promise<void> {
  for (const message of batch.messages) {
    const parsed = SecurityAnalysisCallbackMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      message.ack();
      continue;
    }
    let stage: AnalysisCallbackStage = 'attempt_verification';
    try {
      let db: WorkerDb | undefined;
      let preloaded: PreloadedAnalysisCallbackState | undefined;
      const requireRunning =
        env.ENVIRONMENT === 'production' || parsed.data.requireRunning === true;
      if (requireRunning) {
        const verified = parsed.data.attemptToken
          ? await verifyAnalysisCallbackAttempt(
              env,
              parsed.data.findingId,
              parsed.data.attemptToken
            )
          : { status: 'inactive' as const };
        if (verified.status !== 'running') {
          console.warn('Security analysis binding callback dropped', {
            findingId: parsed.data.findingId,
            state: verified.status,
          });
          message.ack();
          continue;
        }
        db = verified.db;
        preloaded = {
          finding: verified.finding,
          activeAttemptToken: verified.activeAttemptToken,
          queueStatus: 'running',
        };
      }
      stage = 'callback_finalization';
      await finalizeCallback({
        env,
        findingId: parsed.data.findingId,
        attemptToken: parsed.data.attemptToken,
        payload: parsed.data.payload,
        ctx,
        db,
        preloaded,
      });
      message.ack();
    } catch (error) {
      const classification = classifyAnalysisCallbackError(error, stage);
      let action: 'retry' | 'ack' = classification.retryable ? 'retry' : 'ack';
      let settlement: 'settled' | 'no-active-attempt' | undefined;
      if (!classification.retryable && stage === 'callback_finalization') {
        try {
          settlement = await settleDeterministicCallbackFailure({
            env,
            findingId: parsed.data.findingId,
            attemptToken: parsed.data.attemptToken,
            classification,
            ctx,
          });
        } catch (settlementError) {
          const settlementClassification = classifyAnalysisCallbackError(settlementError, stage);
          const settlementAction = settlementClassification.retryable ? 'retry' : 'ack';
          logger.error('Security analysis callback failure settlement failed', {
            findingId: parsed.data.findingId,
            ...settlementClassification,
            action: settlementAction,
          });
          action = settlementAction;
        }
      }
      logger.error('Security analysis callback failed', {
        findingId: parsed.data.findingId,
        ...classification,
        action,
        ...(settlement ? { settlement } : {}),
      });
      if (action === 'retry') {
        message.retry();
      } else {
        message.ack();
      }
    }
  }
}
