import { randomUUID } from 'crypto';
import {
  createSecurityAgentCommand,
  markSecurityAgentCommandQueueAdmissionFailed,
  type SecurityAgentCommandOwner,
} from '@kilocode/db';
import { getWorkerDb } from '@kilocode/db/client';
import { timingSafeEqual } from '@kilocode/encryption';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { verifyCallbackToken } from '@kilocode/worker-utils';
import {
  STS_SECURITY_AUTO_ANALYSIS_ANALYSIS_CALLBACK,
  STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL,
  STS_SECURITY_AUTO_ANALYSIS_REMEDIATION_CALLBACK,
} from '@kilocode/sts-contracts';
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
import { readSecurityAutoAnalysisSecret } from './secrets';
import {
  consumeAnalysisCallbackBatch,
  SecurityAnalysisCallbackPayloadSchema,
} from './callbacks.js';
import { consumeManualAnalysisBatch, ManualAnalysisStartRequestSchema } from './manual-analysis.js';
import {
  ApplyAutoRemediationCommandSchema,
  CancelRemediationRequestSchema,
  consumeApplyAutoRemediationBatch,
  consumeRemediationAttemptBatch,
  consumeRemediationCallbackBatch,
  ManualRemediationStartRequestSchema,
  SecurityRemediationCallbackPayloadSchema,
  cancelRemediation,
  startManualRemediation,
} from './remediation.js';
import { legacyCallbackRefusal, securityCallbackAcceptMode } from './callback-credential.js';
import { analysisAttemptState, remediationAttemptState } from './callback-attempt.js';

import {
  SECURITY_CALLBACK_BINDING_PATH,
  SecurityCallbackAttemptSchema,
} from '@kilocode/worker-utils/security-callback-binding';
import { receiveSecurityCallback } from './callback-binding.js';

/** Dispatch keeps its own shared-secret admission, independent of the Web controls. */
async function dispatchRefusal(
  request: Request,
  env: CloudflareEnv,
  ctx: ExecutionContext | undefined
): Promise<Response | null> {
  const internalSecret = await readSecurityAutoAnalysisSecret(env, 'INTERNAL_API_SECRET', ctx);
  const authHeader = request.headers.get('x-internal-api-key');
  if (!authHeader || !internalSecret || !timingSafeEqual(authHeader, internalSecret)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  observeInternalAuth(
    'security-auto-analysis',
    'dispatch',
    'legacy_shared_secret',
    callerLabel(request.headers.get(INTERNAL_CALLER_HEADER))
  );
  return null;
}

/** The web app's routes here: one scope, sent only by the `web` workload. */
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

const CALLBACK_ROUTES = {
  analysis: {
    label: 'security-analysis-callback',
    scope: STS_SECURITY_AUTO_ANALYSIS_ANALYSIS_CALLBACK.scope,
    workloads: ['cloud-agent-next'],
    legacyHeader: 'x-callback-token',
  },
  remediation: {
    label: 'security-remediation-callback',
    scope: STS_SECURITY_AUTO_ANALYSIS_REMEDIATION_CALLBACK.scope,
    workloads: ['cloud-agent-next'],
    legacyHeader: 'x-callback-token',
  },
} satisfies Record<string, InternalRouteContract>;

const receiver = createInternalServiceReceiver({
  receiver: 'security-auto-analysis',
  audience: STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL.audience,
  routes: Object.values(WEB_ROUTES),
});
const callbackReceiver = createInternalServiceReceiver({
  receiver: 'security-auto-analysis',
  audience: STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL.audience,
  routes: [...Object.values(WEB_ROUTES), ...Object.values(CALLBACK_ROUTES)],
});

async function admitCallback(
  request: Request,
  env: CloudflareEnv,
  ctx: ExecutionContext | undefined,
  kind: keyof typeof CALLBACK_ROUTES,
  resourceId: string,
  attemptProof: string
): Promise<Response | { requireRunning: boolean }> {
  const route = CALLBACK_ROUTES[kind];
  if (
    securityCallbackAcceptMode(env) === 'legacy-binding-and-sts' &&
    request.headers.has('authorization')
  ) {
    const refusal = await callbackReceiver.admitSts(request, env, route, {
      waitUntil: promise => ctx?.waitUntil(promise),
    });
    if (refusal !== null) return refusal;
    if (!SecurityCallbackAttemptSchema.safeParse({ kind, resourceId, attemptProof }).success) {
      return Response.json({ error: 'Inactive callback attempt' }, { status: 409 });
    }
    return { requireRunning: true };
  }

  const refusal = legacyCallbackRefusal(env);
  if (refusal !== null) return refusal;
  const secret = await readSecurityAutoAnalysisSecret(env, 'CALLBACK_TOKEN_SECRET', ctx);
  const valid =
    !!secret &&
    (await verifyCallbackToken({
      token: request.headers.get(route.legacyHeader),
      secret,
      scope: route.label,
      resourceParts: [resourceId, attemptProof],
      observation: {
        receiver: 'security-auto-analysis',
        caller: request.headers.get(INTERNAL_CALLER_HEADER),
      },
    }));
  return valid
    ? { requireRunning: false }
    : Response.json({ error: 'Unauthorized' }, { status: 401 });
}

/** Web controls require STS; dispatch and callbacks keep their independent checks. */
function webInternalRefusal(
  request: Request,
  env: CloudflareEnv,
  ctx: ExecutionContext | undefined,
  route: InternalRouteContract
): Promise<Response | null> {
  return receiver.admitSts(request, env, route, {
    waitUntil: promise => ctx?.waitUntil(promise),
  });
}

async function handleFetch(
  request: Request,
  env: CloudflareEnv,
  ctx?: ExecutionContext
): Promise<Response> {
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
    const metadataReceiver =
      securityCallbackAcceptMode(env) === 'legacy-binding-and-sts' ? callbackReceiver : receiver;
    const metadata = metadataReceiver.stsProtectedResourceMetadata(env);
    if (metadata !== null) return metadata;
  }

  if (request.method === 'POST' && url.pathname === '/internal/dispatch') {
    const refusal = await dispatchRefusal(request, env, ctx);
    if (refusal !== null) return refusal;

    const result = await dispatchDueOwners(env, undefined, ctx);
    return Response.json({
      success: true,
      ...result,
    });
  }

  if (request.method === 'POST' && url.pathname === '/internal/manual-analysis-start') {
    if (env.MANUAL_ANALYSIS_COMMAND_ROUTING_ENABLED === 'false') {
      return Response.json(
        { error: 'Manual analysis Worker routing is disabled' },
        { status: 503 }
      );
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
    const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 30_000 });
    const owner: SecurityAgentCommandOwner = parsedPayload.data.owner.organizationId
      ? { type: 'org', id: parsedPayload.data.owner.organizationId }
      : { type: 'user', id: parsedPayload.data.owner.userId ?? parsedPayload.data.actorUserId };
    const command = await createSecurityAgentCommand(db, {
      commandType: 'start_analysis',
      origin: 'manual',
      owner,
      findingId: parsedPayload.data.findingId,
    });
    try {
      await env.MANUAL_ANALYSIS_QUEUE.sendBatch([
        { body: { ...parsedPayload.data, commandId: command.id }, contentType: 'json' },
      ]);
    } catch (error) {
      await markSecurityAgentCommandQueueAdmissionFailed(db, command.id, 'Queue admission failed');
      throw error;
    }
    return Response.json({ success: true, accepted: true, commandId: command.id }, { status: 202 });
  }

  if (request.method === 'POST' && url.pathname === '/internal/remediation/start') {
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
        { success: false, accepted: false, admitted: false, reason: result.reason },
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
      },
      { status: 202 }
    );
  }

  if (request.method === 'POST' && url.pathname === '/internal/remediation/cancel') {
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
    return Response.json(result, { status: 202 });
  }

  if (request.method === 'POST' && url.pathname === '/internal/apply-auto-remediation') {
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
      { success: true, accepted: true, commandId: parsedPayload.data.commandId },
      { status: 202 }
    );
  }

  const remediationCallbackMatch = url.pathname.match(
    /^\/internal\/security-remediation-callback\/([0-9a-fA-F-]+)$/
  );
  if (request.method === 'POST' && remediationCallbackMatch) {
    if (env.SECURITY_ANALYSIS_CALLBACK_WORKER_INGRESS_ENABLED === 'false') {
      return Response.json(
        { error: 'Security remediation Worker callback ingress is disabled' },
        { status: 503 }
      );
    }
    const attemptId = remediationCallbackMatch[1];
    if (!attemptId) {
      return Response.json({ error: 'Missing remediation attempt id' }, { status: 400 });
    }
    const attemptToken = url.searchParams.get('attempt');
    if (!attemptToken) {
      return Response.json({ error: 'Missing callback attempt token' }, { status: 400 });
    }
    const admission = await admitCallback(
      request,
      env,
      ctx,
      'remediation',
      attemptId,
      attemptToken
    );
    if (admission instanceof Response) return admission;

    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const parsedPayload = SecurityRemediationCallbackPayloadSchema.safeParse(payload);
    if (!parsedPayload.success) {
      return Response.json(
        { error: 'Invalid remediation callback payload', issues: parsedPayload.error.issues },
        { status: 400 }
      );
    }
    if (
      admission.requireRunning &&
      (await remediationAttemptState(env, attemptId, attemptToken)) !== 'running'
    ) {
      return Response.json({ error: 'Inactive callback attempt' }, { status: 409 });
    }

    await env.REMEDIATION_CALLBACK_QUEUE.sendBatch([
      {
        body: {
          attemptId,
          attemptToken,
          payload: parsedPayload.data,
          ...(admission.requireRunning ? { requireRunning: true } : {}),
        },
        contentType: 'json',
      },
    ]);
    return Response.json({ success: true, accepted: true }, { status: 202 });
  }

  const callbackMatch = url.pathname.match(
    /^\/internal\/security-analysis-callback\/([0-9a-fA-F-]+)$/
  );
  if (request.method === 'POST' && callbackMatch) {
    if (env.SECURITY_ANALYSIS_CALLBACK_WORKER_INGRESS_ENABLED === 'false') {
      return Response.json(
        { error: 'Security analysis Worker callback ingress is disabled' },
        { status: 503 }
      );
    }
    const findingId = callbackMatch[1];
    if (!findingId) {
      return Response.json({ error: 'Missing finding id' }, { status: 400 });
    }
    const attemptToken = url.searchParams.get('attempt');
    if (!attemptToken) {
      return Response.json({ error: 'Missing callback attempt token' }, { status: 400 });
    }
    const admission = await admitCallback(request, env, ctx, 'analysis', findingId, attemptToken);
    if (admission instanceof Response) return admission;

    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const parsedPayload = SecurityAnalysisCallbackPayloadSchema.safeParse(payload);
    if (!parsedPayload.success) {
      return Response.json(
        { error: 'Invalid callback payload', issues: parsedPayload.error.issues },
        { status: 400 }
      );
    }
    if (admission.requireRunning) {
      const state = await analysisAttemptState(env, findingId, attemptToken);
      if (state === 'not-yet-running') {
        return Response.json({ error: 'Callback attempt not yet running' }, { status: 503 });
      }
      if (state !== 'running') {
        return Response.json({ error: 'Inactive callback attempt' }, { status: 409 });
      }
    }

    await env.CALLBACK_QUEUE.sendBatch([
      {
        body: {
          findingId,
          attemptToken,
          payload: parsedPayload.data,
          ...(admission.requireRunning ? { requireRunning: true } : {}),
        },
        contentType: 'json',
      },
    ]);
    return Response.json({ success: true, accepted: true }, { status: 202 });
  }

  return Response.json({ error: 'Not found' }, { status: 404 });
}

export default {
  async fetch(request: Request, env: CloudflareEnv, ctx?: ExecutionContext): Promise<Response> {
    return handleFetch(request, env, ctx);
  },

  async scheduled(
    controller: ScheduledController,
    env: CloudflareEnv,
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

  async queue(
    batch: MessageBatch<unknown>,
    env: CloudflareEnv,
    ctx?: ExecutionContext
  ): Promise<void> {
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
