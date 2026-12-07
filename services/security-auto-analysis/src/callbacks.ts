import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  CloudAgentCallbackFailureSchema,
  type CloudAgentSafeFailure,
} from '@kilocode/worker-utils/cloud-agent-failure';
import { resolveRuntimeEnvironment } from '@kilocode/worker-utils/runtime-authorization-contract';
import { z } from 'zod';
import {
  getActiveAnalysisAttemptToken,
  getAnalysisActorById,
  getSecurityFindingById,
  type SecurityFindingRecord,
} from './db/queries.js';
import { transitionAnalysisCallbackLifecycle } from './analysis-start-lifecycle.js';
import { analysisAttemptState } from './callback-attempt.js';
import { readSecurityAutoAnalysisSecret } from './secrets';
import { generateTriageToken } from './token.js';
import { extractSandboxAnalysis as runSandboxExtraction } from './extraction.js';
import {
  fetchLatestAssistantText as fetchSessionAssistantText,
  fetchAnalysisResult,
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

export const SecurityAnalysisCallbackPayloadSchema = z.object({
  sessionId: z.string().min(1),
  cloudAgentSessionId: z.string().min(1),
  executionId: z.string().min(1),
  status: z.enum(['completed', 'failed', 'interrupted']),
  errorMessage: z.string().optional(),
  failure: CloudAgentCallbackFailureSchema,
  kiloSessionId: z.string().optional(),
  lastSeenBranch: z.string().optional(),
  lastAssistantMessageText: z.string().optional(),
});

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
>;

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
  if (
    attempt &&
    attempt.active !== attempt.expected &&
    (finding.analysis_status === 'pending' || finding.analysis_status === 'running')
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
  if (finding.ignored_reason?.startsWith('superseded:')) return 'superseded';
  if (finding.analysis_status === 'completed' || finding.analysis_status === 'failed') {
    return 'already-terminal';
  }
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

export async function finalizeCompletedAnalysisCallback(params: {
  db: WorkerDb;
  findingId: string;
  attemptToken?: string;
  payload: SecurityAnalysisCallbackPayload;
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
  const finding = await getSecurityFindingById(params.db, params.findingId);
  if (!finding) return { status: 'missing' };
  const activeAttemptToken = await getActiveAnalysisAttemptToken(params.db, params.findingId);
  const attemptToken = params.attemptToken ?? activeAttemptToken ?? undefined;
  if (
    !attemptToken &&
    (finding.analysis_status === 'pending' || finding.analysis_status === 'running')
  ) {
    return { status: 'stale-attempt' };
  }

  const disposition = attemptToken
    ? classifyAnalysisCallback(finding, params.payload, {
        expected: attemptToken,
        active: activeAttemptToken,
      })
    : classifyAnalysisCallback(finding, params.payload);
  if (disposition === 'stale-session') return { status: disposition };
  if (disposition === 'stale-attempt') return { status: disposition };
  if (disposition === 'already-terminal') {
    const findingStatus = finding.analysis_status === 'failed' ? 'failed' : 'completed';
    if (!attemptToken) return { status: disposition };
    await transitionAnalysisCallbackLifecycle(params.db, {
      findingId: params.findingId,
      attemptToken,
      outcome: {
        type: 'already-terminal',
        findingStatus,
        failureCode: findingStatus === 'failed' ? 'START_CALL_AMBIGUOUS' : null,
        errorMessage:
          findingStatus === 'failed'
            ? 'Analysis completed but callback result text was missing'
            : null,
      },
    });
    return { status: disposition };
  }
  if (disposition === 'superseded') {
    if (!attemptToken) return { status: disposition };
    await transitionAnalysisCallbackLifecycle(params.db, {
      findingId: params.findingId,
      attemptToken,
      outcome: { type: 'superseded' },
    });
    return { status: disposition };
  }
  if (!attemptToken) return { status: 'stale-attempt' };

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
  async function runBestEffortFollowUp(label: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      console.error(`Security analysis callback ${label} follow-up failed`, {
        findingId: params.findingId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  await runBestEffortFollowUp('auto-dismiss', async () => {
    await params.maybeAutoDismissAnalysis?.({
      findingId: params.findingId,
      analysis: completedAnalysis,
      finding,
    });
  });
  await runBestEffortFollowUp('auto-remediate', async () => {
    await params.maybeAutoRemediateAnalysis?.({
      findingId: params.findingId,
      analysis: completedAnalysis,
      finding,
    });
  });
  await runBestEffortFollowUp('track-completed', async () => {
    await params.trackCompletedAnalysis?.({
      findingId: params.findingId,
      analysis: completedAnalysis,
      finding,
    });
  });
  return { status: 'completed-finalized' };
}

export async function finalizeFailedAnalysisCallback(params: {
  db: WorkerDb;
  findingId: string;
  attemptToken?: string;
  payload: SecurityAnalysisCallbackPayload;
}): Promise<{ status: 'missing' | CallbackDisposition | 'failed-finalized' }> {
  const finding = await getSecurityFindingById(params.db, params.findingId);
  if (!finding) return { status: 'missing' };
  const activeAttemptToken = await getActiveAnalysisAttemptToken(params.db, params.findingId);
  const attemptToken = params.attemptToken ?? activeAttemptToken ?? undefined;
  if (
    !attemptToken &&
    (finding.analysis_status === 'pending' || finding.analysis_status === 'running')
  ) {
    return { status: 'stale-attempt' };
  }

  const disposition = attemptToken
    ? classifyAnalysisCallback(finding, params.payload, {
        expected: attemptToken,
        active: activeAttemptToken,
      })
    : classifyAnalysisCallback(finding, params.payload);
  if (disposition === 'stale-session') return { status: disposition };
  if (disposition === 'stale-attempt') return { status: disposition };
  if (disposition === 'already-terminal') {
    const findingStatus = finding.analysis_status === 'completed' ? 'completed' : 'failed';
    const failure =
      findingStatus === 'failed'
        ? mapAnalysisCallbackFailure({
            status: params.payload.status === 'interrupted' ? 'interrupted' : 'failed',
            errorMessage: params.payload.errorMessage,
            failure: params.payload.failure,
          })
        : null;
    if (!attemptToken) return { status: disposition };
    await transitionAnalysisCallbackLifecycle(params.db, {
      findingId: params.findingId,
      attemptToken,
      outcome: {
        type: 'already-terminal',
        findingStatus,
        failureCode: failure?.failureCode ?? null,
        errorMessage: failure?.errorMessage ?? null,
      },
    });
    return { status: disposition };
  }
  if (disposition === 'superseded') {
    if (!attemptToken) return { status: disposition };
    await transitionAnalysisCallbackLifecycle(params.db, {
      findingId: params.findingId,
      attemptToken,
      outcome: { type: 'superseded' },
    });
    return { status: disposition };
  }
  if (!attemptToken) return { status: 'stale-attempt' };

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
}): Promise<{ status: 'missing' | CallbackDisposition | 'failed-finalized' }> {
  const db = getWorkerDb(params.env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
  const result = await finalizeFailedAnalysisCallback({
    db,
    findingId: params.findingId,
    attemptToken: params.attemptToken,
    payload: params.payload,
  });
  if (result.status === 'failed-finalized') {
    await dispatchSecurityLifecycleEventForFinding({
      env: params.env,
      db,
      findingId: params.findingId,
      event: 'analysis_failed',
      ctx: params.ctx,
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
}): Promise<{
  status: CompletedCallbackStatus;
}> {
  const db = getWorkerDb(params.env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
  const result = await finalizeCompletedAnalysisCallback({
    db,
    findingId: params.findingId,
    attemptToken: params.attemptToken,
    payload: params.payload,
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
        throw new Error('Cannot extract completed security analysis without triggeredByUserId');
      }
      const actor = await getAnalysisActorById(db, triggeredByUserId);
      if (!actor) {
        throw new Error(`Analysis actor ${triggeredByUserId} is unavailable`);
      }
      const [nextAuthSecret] = await Promise.all([
        readSecurityAutoAnalysisSecret(params.env, 'NEXTAUTH_SECRET', params.ctx),
      ]);
      const authToken = await generateTriageToken(
        actor,
        nextAuthSecret,
        resolveRuntimeEnvironment(params.env.ENVIRONMENT),
        params.env.SHARED_RESOURCE_TOKENS_ENABLED,
        finding.owned_by_organization_id ?? undefined
      );
      return runSandboxExtraction({
        finding,
        rawMarkdown,
        authToken,
        model:
          finding.analysis?.analysisModel ??
          finding.analysis?.modelUsed ??
          'anthropic/claude-opus-4.6',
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
    await dispatchSecurityLifecycleEventForFinding({
      env: params.env,
      db,
      findingId: params.findingId,
      event: 'analysis_completed',
      ctx: params.ctx,
    });
  } else if (
    result.status === 'result-missing' ||
    result.status === 'result-too-large' ||
    result.status === 'result-refused'
  ) {
    await dispatchSecurityLifecycleEventForFinding({
      env: params.env,
      db,
      findingId: params.findingId,
      event: 'analysis_failed',
      ctx: params.ctx,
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
}): Promise<{
  status: CompletedCallbackStatus | 'failed-finalized';
}> {
  return params.payload.status === 'completed'
    ? finalizeCompletedAnalysisCallbackFromEnv(params)
    : finalizeFailedAnalysisCallbackFromEnv(params);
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
    try {
      if (parsed.data.requireRunning) {
        const state = parsed.data.attemptToken
          ? await analysisAttemptState(env, parsed.data.findingId, parsed.data.attemptToken)
          : 'inactive';
        if (state !== 'running') {
          console.warn('Security analysis binding callback dropped', {
            findingId: parsed.data.findingId,
            state,
          });
          message.ack();
          continue;
        }
      }
      await finalizeCallback({
        env,
        findingId: parsed.data.findingId,
        attemptToken: parsed.data.attemptToken,
        payload: parsed.data.payload,
        ctx,
      });
      message.ack();
    } catch (error) {
      console.error('Security analysis callback finalization failed', {
        findingId: parsed.data.findingId,
        error: parsed.data.requireRunning
          ? 'binding_callback_failed'
          : error instanceof Error
            ? error.message
            : String(error),
      });
      message.retry();
    }
  }
}
