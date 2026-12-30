import { randomUUID } from 'crypto';
import {
  createSecurityAgentCommand,
  markSecurityAgentCommandQueueAdmissionFailed,
  type SecurityAgentCommandOwner,
} from '@kilocode/db';
import { getWorkerDb } from '@kilocode/db/client';
import { INTERNAL_CALLER_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { verifyCallbackToken } from '@kilocode/worker-utils';
import { STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL } from '@kilocode/sts-contracts';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { consumeOwnerBatch } from './consumer.js';
import { dispatchDueOwners } from './dispatcher.js';
import { type Env, readSecurityAutoAnalysisSecret } from './secrets';
import {
  consumeAnalysisCallbackBatch,
  SecurityAnalysisCallbackPayloadSchema,
} from './callbacks.js';
import {
  APPLY_AUTO_REMEDIATION_ROUTE_PATH,
  ApplyAutoRemediationCommandSchema,
  CancelRemediationRequestSchema,
  MANUAL_ANALYSIS_ROUTING_DISABLED_ERROR,
  MANUAL_ANALYSIS_START_ROUTE_PATH,
  MANUAL_REMEDIATION_START_ROUTE_PATH,
  ManualAnalysisStartRequestSchema,
  ManualRemediationStartRequestSchema,
  REMEDIATION_CANCEL_ROUTE_PATH,
  type ApplyAutoRemediationSuccessResponse,
  type ManualAnalysisStartSuccessResponse,
  type ManualRemediationStartRejectedResponse,
  type ManualRemediationStartSuccessResponse,
  type RemediationCancellationResponse,
} from '@kilocode/worker-utils/security-auto-analysis-policy';
import { consumeManualAnalysisBatch } from './manual-analysis.js';
import { parseTraceContext, toQueueTraceCarrier } from './trace.js';
import {
  consumeApplyAutoRemediationBatch,
  consumeRemediationAttemptBatch,
  consumeRemediationCallbackBatch,
  SecurityRemediationCallbackPayloadSchema,
  cancelRemediation,
  startManualRemediation,
} from './remediation.js';

import {
  SECURITY_ANALYSIS_CALLBACK_PATH_PATTERN,
  SECURITY_ANALYSIS_CALLBACK_SCOPE,
  SECURITY_CALLBACK_ATTEMPT_QUERY_PARAM,
  SECURITY_CALLBACK_BINDING_PATH,
  SECURITY_CALLBACK_TOKEN_HEADER,
  SECURITY_REMEDIATION_CALLBACK_PATH_PATTERN,
  SECURITY_REMEDIATION_CALLBACK_SCOPE,
  securityCallbackResourceParts,
} from '@kilocode/worker-utils/security-callback-binding';
import { receiveSecurityCallback } from './callback-binding.js';

/**
 * The web app's routes here: one scope, sent only by the `web` workload. `legacyHeader` is
 * rejection-only: the receiver never admits the retired shared key, it refuses a request that
 * carries both credentials.
 */
function webRoute(label: string): InternalRouteContract {
  return {
    label,
    scope: STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL.scope,
    workloads: ['web'],
    legacyHeader: 'x-internal-api-key',
  };
}
const WEB_ROUTES = {
  manualAnalysisStart: webRoute('manual_analysis_start'),
  remediationStart: webRoute('remediation_start'),
  remediationCancel: webRoute('remediation_cancel'),
  applyAutoRemediation: webRoute('apply_auto_remediation'),
} as const;

/**
 * One receiver for every STS credential this Worker verifies: only the web controls.
 */
const receiver = createInternalServiceReceiver({
  receiver: 'security-auto-analysis',
  audience: STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL.audience,
  routes: Object.values(WEB_ROUTES),
});

const WEB_SCOPES = [...new Set(Object.values(WEB_ROUTES).map(route => route.scope))];

/** The two legacy HTTP callback scopes and their receiver-issued token header. */
const CALLBACK_SCOPES = {
  analysis: SECURITY_ANALYSIS_CALLBACK_SCOPE,
  remediation: SECURITY_REMEDIATION_CALLBACK_SCOPE,
} as const;

async function admitCallback(
  request: Request,
  env: Env,
  ctx: ExecutionContext | undefined,
  kind: keyof typeof CALLBACK_SCOPES,
  resourceId: string,
  attemptProof: string
): Promise<Response | null> {
  const secret = await readSecurityAutoAnalysisSecret(env, 'CALLBACK_TOKEN_SECRET', ctx);
  const valid =
    !!secret &&
    (await verifyCallbackToken({
      token: request.headers.get(SECURITY_CALLBACK_TOKEN_HEADER),
      secret,
      scope: CALLBACK_SCOPES[kind],
      resourceParts: securityCallbackResourceParts(resourceId, attemptProof),
      observation: {
        receiver: 'security-auto-analysis',
        caller: request.headers.get(INTERNAL_CALLER_HEADER),
      },
    }));
  return valid ? null : Response.json({ error: 'Unauthorized' }, { status: 401 });
}

type CallbackSchema<T> = {
  safeParse(
    input: unknown
  ): { success: true; data: T } | { success: false; error: { issues: unknown } };
};

type LegacyCallbackConfig<T, TBody> = {
  kind: keyof typeof CALLBACK_SCOPES;
  resourceId: string | undefined;
  missingResourceError: string;
  schema: CallbackSchema<T>;
  invalidPayloadError: string;
  buildBody: (resourceId: string, attemptToken: string, payload: T) => TBody;
  queue: { sendBatch(messages: Array<{ body: TBody; contentType: 'json' }>): Promise<unknown> };
};

async function handleLegacyCallback<T, TBody>(
  request: Request,
  env: Env,
  ctx: ExecutionContext | undefined,
  config: LegacyCallbackConfig<T, TBody>
): Promise<Response> {
  if (!config.resourceId) {
    return Response.json({ error: config.missingResourceError }, { status: 400 });
  }
  if (env.ENVIRONMENT === 'production') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const attemptToken = new URL(request.url).searchParams.get(SECURITY_CALLBACK_ATTEMPT_QUERY_PARAM);
  if (!attemptToken) {
    return Response.json({ error: 'Missing callback attempt token' }, { status: 400 });
  }
  const admission = await admitCallback(
    request,
    env,
    ctx,
    config.kind,
    config.resourceId,
    attemptToken
  );
  if (admission !== null) return admission;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsedPayload = config.schema.safeParse(payload);
  if (!parsedPayload.success) {
    return Response.json(
      { error: config.invalidPayloadError, issues: parsedPayload.error.issues },
      { status: 400 }
    );
  }

  await config.queue.sendBatch([
    {
      body: config.buildBody(config.resourceId, attemptToken, parsedPayload.data),
      contentType: 'json',
    },
  ]);
  return Response.json({ success: true, accepted: true }, { status: 202 });
}

/** Web controls require STS; callbacks keep their independent check. */
function webInternalRefusal(
  request: Request,
  env: Env,
  ctx: ExecutionContext | undefined,
  route: InternalRouteContract
): Promise<Response | null> {
  return receiver.admitSts(request, env, route, {
    waitUntil: promise => ctx?.waitUntil(promise),
  });
}

async function handleFetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === 'POST' && url.pathname === SECURITY_CALLBACK_BINDING_PATH) {
    return receiveSecurityCallback(request, env, ctx);
  }

  if (request.method === 'GET' && url.pathname === '/health') {
    return Response.json({
      status: 'ok',
      service: 'security-auto-analysis',
      timestamp: new Date().toISOString(),
    });
  }

  if (request.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource') {
    const metadata = receiver.stsProtectedResourceMetadata(env, { scopes: WEB_SCOPES });
    if (metadata !== null) return metadata;
  }

  if (request.method === 'POST' && url.pathname === MANUAL_ANALYSIS_START_ROUTE_PATH) {
    if (env.MANUAL_ANALYSIS_COMMAND_ROUTING_ENABLED === 'false') {
      return Response.json({ error: MANUAL_ANALYSIS_ROUTING_DISABLED_ERROR }, { status: 503 });
    }
    const refusal = await webInternalRefusal(request, env, ctx, WEB_ROUTES.manualAnalysisStart);
    if (refusal !== null) return refusal;

    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const parsedPayload = ManualAnalysisStartRequestSchema.safeParse(payload);
    if (!parsedPayload.success) {
      return Response.json(
        { error: 'Invalid manual analysis command', issues: parsedPayload.error.issues },
        { status: 400 }
      );
    }
    const trace = parseTraceContext(request.headers);
    const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
    const owner: SecurityAgentCommandOwner = parsedPayload.data.owner.organizationId
      ? { type: 'org', id: parsedPayload.data.owner.organizationId }
      : { type: 'user', id: parsedPayload.data.owner.userId ?? parsedPayload.data.actorUserId };
    const command = await createSecurityAgentCommand(db, {
      commandType: 'start_analysis',
      origin: 'manual',
      owner,
      findingId: parsedPayload.data.findingId,
      resultMetadata: { actorUserId: parsedPayload.data.actorUserId },
    });
    try {
      await env.MANUAL_ANALYSIS_QUEUE.sendBatch([
        {
          body: {
            ...parsedPayload.data,
            commandId: command.id,
            ...toQueueTraceCarrier(trace),
          },
          contentType: 'json',
        },
      ]);
    } catch (error) {
      await markSecurityAgentCommandQueueAdmissionFailed(db, command.id, 'Queue admission failed');
      throw error;
    }
    return Response.json(
      {
        success: true,
        accepted: true,
        commandId: command.id,
      } satisfies ManualAnalysisStartSuccessResponse,
      { status: 202 }
    );
  }

  if (request.method === 'POST' && url.pathname === MANUAL_REMEDIATION_START_ROUTE_PATH) {
    const refusal = await webInternalRefusal(request, env, ctx, WEB_ROUTES.remediationStart);
    if (refusal !== null) return refusal;

    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const parsedPayload = ManualRemediationStartRequestSchema.safeParse(payload);
    if (!parsedPayload.success) {
      return Response.json(
        { error: 'Invalid remediation command', issues: parsedPayload.error.issues },
        { status: 400 }
      );
    }

    const result = await startManualRemediation({ env, request: parsedPayload.data, ctx });
    if (!result.admitted) {
      return Response.json(
        {
          success: false,
          accepted: false,
          admitted: false,
          reason: result.reason,
        } satisfies ManualRemediationStartRejectedResponse,
        { status: result.reason === 'finding_not_found' ? 404 : 409 }
      );
    }
    return Response.json(
      {
        success: true,
        accepted: true,
        admitted: true,
        remediationId: result.remediationId,
        attemptId: result.attemptId,
        attemptNumber: result.attemptNumber,
      } satisfies ManualRemediationStartSuccessResponse,
      { status: 202 }
    );
  }

  if (request.method === 'POST' && url.pathname === REMEDIATION_CANCEL_ROUTE_PATH) {
    const refusal = await webInternalRefusal(request, env, ctx, WEB_ROUTES.remediationCancel);
    if (refusal !== null) return refusal;

    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const parsedPayload = CancelRemediationRequestSchema.safeParse(payload);
    if (!parsedPayload.success) {
      return Response.json(
        { error: 'Invalid remediation cancellation', issues: parsedPayload.error.issues },
        { status: 400 }
      );
    }

    const result = await cancelRemediation({ env, request: parsedPayload.data, ctx });
    return Response.json(result satisfies RemediationCancellationResponse, { status: 202 });
  }

  if (request.method === 'POST' && url.pathname === APPLY_AUTO_REMEDIATION_ROUTE_PATH) {
    const refusal = await webInternalRefusal(request, env, ctx, WEB_ROUTES.applyAutoRemediation);
    if (refusal !== null) return refusal;

    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const parsedPayload = ApplyAutoRemediationCommandSchema.safeParse(payload);
    if (!parsedPayload.success) {
      return Response.json(
        { error: 'Invalid apply auto-remediation command', issues: parsedPayload.error.issues },
        { status: 400 }
      );
    }

    try {
      await env.REMEDIATION_COMMAND_QUEUE.sendBatch([
        { body: parsedPayload.data, contentType: 'json' },
      ]);
    } catch (error) {
      const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
      await markSecurityAgentCommandQueueAdmissionFailed(
        db,
        parsedPayload.data.commandId,
        'Queue admission failed'
      );
      throw error;
    }
    return Response.json(
      {
        success: true,
        accepted: true,
        commandId: parsedPayload.data.commandId,
      } satisfies ApplyAutoRemediationSuccessResponse,
      { status: 202 }
    );
  }

  const remediationCallbackMatch = SECURITY_REMEDIATION_CALLBACK_PATH_PATTERN.exec(url.pathname);
  if (request.method === 'POST' && remediationCallbackMatch) {
    return handleLegacyCallback(request, env, ctx, {
      kind: 'remediation',
      resourceId: remediationCallbackMatch[1],
      missingResourceError: 'Missing remediation attempt id',
      schema: SecurityRemediationCallbackPayloadSchema,
      invalidPayloadError: 'Invalid remediation callback payload',
      buildBody: (attemptId, attemptToken, payload) => ({ attemptId, attemptToken, payload }),
      queue: env.REMEDIATION_CALLBACK_QUEUE,
    });
  }

  const callbackMatch = SECURITY_ANALYSIS_CALLBACK_PATH_PATTERN.exec(url.pathname);
  if (request.method === 'POST' && callbackMatch) {
    return handleLegacyCallback(request, env, ctx, {
      kind: 'analysis',
      resourceId: callbackMatch[1],
      missingResourceError: 'Missing finding id',
      schema: SecurityAnalysisCallbackPayloadSchema,
      invalidPayloadError: 'Invalid callback payload',
      buildBody: (findingId, attemptToken, payload) => ({ findingId, attemptToken, payload }),
      queue: env.CALLBACK_QUEUE,
    });
  }

  return Response.json({ error: 'Not found' }, { status: 404 });
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    return handleFetch(request, env, ctx);
  },

  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx?: ExecutionContext
  ): Promise<void> {
    const dispatchId = randomUUID();
    const run = createScheduledJobRun({
      jobName: 'security_auto_analysis.dispatch',
      runId: dispatchId,
      environment: env.ENVIRONMENT,
    });
    const scheduleMetadata = {
      schedule: controller.cron,
      scheduled_time: controller.scheduledTime,
      dispatch_id: dispatchId,
    };

    try {
      const result = await dispatchDueOwners(env, dispatchId, ctx);
      emitScheduledJobEvent(
        buildScheduledJobSuccessEvent(run, {
          ...scheduleMetadata,
          discovered_owner_count: result.discoveredOwners,
          enqueued_owner_message_count: result.enqueuedMessages,
          discovered_remediation_attempt_count: result.discoveredRemediationAttempts,
          enqueued_remediation_message_count: result.enqueuedRemediationMessages,
        })
      );
    } catch (error) {
      emitScheduledJobEvent({
        ...buildScheduledJobFailureEvent(run, error),
        ...scheduleMetadata,
      });
      throw error;
    }
  },

  async queue(batch: MessageBatch<unknown>, env: Env, ctx?: ExecutionContext): Promise<void> {
    if (batch.queue.startsWith('security-remediation-attempt-queue')) {
      await consumeRemediationAttemptBatch(batch, env, ctx);
      return;
    }
    if (batch.queue.startsWith('security-remediation-command-queue')) {
      await consumeApplyAutoRemediationBatch(batch, env, ctx);
      return;
    }
    if (batch.queue.startsWith('security-remediation-callback-queue')) {
      await consumeRemediationCallbackBatch(batch, env, ctx);
      return;
    }
    if (batch.queue.startsWith('security-auto-analysis-callback-queue')) {
      await consumeAnalysisCallbackBatch(batch, env, undefined, ctx);
      return;
    }
    if (batch.queue.startsWith('security-manual-analysis-command-queue')) {
      await consumeManualAnalysisBatch(batch, env, ctx);
      return;
    }
    await consumeOwnerBatch(batch, env, ctx);
  },
};
