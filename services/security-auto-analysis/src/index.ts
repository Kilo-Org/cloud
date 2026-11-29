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
import { STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL } from '@kilocode/sts-contracts';
import {
  createInternalServiceReceiver,
  type InternalReceiverEnv,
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
import { legacyCallbackRefusal } from './callback-credential.js';

import { SECURITY_CALLBACK_BINDING_PATH } from '@kilocode/worker-utils/security-callback-binding';
import { receiveSecurityCallback } from './callback-binding.js';
import {
  isWorkerExportSchedule,
  runWorkerExporter,
} from '../../../scripts/secrets-migration/batch-copy/worker-exporter.mjs';

/**
 * Compares the internal API secret for one route family and reports each acceptance for the
 * item-9 counter (design section 9.4). Resolves the refusal to send, or null when it admits.
 */
async function internalAuthRefusal(
  request: Request,
  env: CloudflareEnv,
  ctx: ExecutionContext | undefined,
  route: string
): Promise<Response | null> {
  const internalSecret = await readSecurityAutoAnalysisSecret(env, 'INTERNAL_API_SECRET', ctx);
  const authHeader = request.headers.get('x-internal-api-key');
  if (!authHeader || !internalSecret || !timingSafeEqual(authHeader, internalSecret)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  observeInternalAuth(
    'security-auto-analysis',
    route,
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

const receiver = createInternalServiceReceiver({
  receiver: 'security-auto-analysis',
  audience: STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL.audience,
  routes: Object.values(WEB_ROUTES),
});

/**
 * The web app's routes: `INTERNAL_CREDENTIAL_ACCEPT` selects the shared secret, an STS token or
 * either (`@kilocode/worker-utils/internal-service-receiver`). `/internal/dispatch` and the two
 * callback receivers keep their own checks.
 */
function webInternalRefusal(
  request: Request,
  env: CloudflareEnv,
  ctx: ExecutionContext | undefined,
  route: InternalRouteContract
): Promise<Response | null> {
  const receiverEnv: CloudflareEnv & InternalReceiverEnv = env;
  return receiver.admit(
    request,
    receiverEnv,
    route,
    () => internalAuthRefusal(request, env, ctx, route.label),
    { waitUntil: promise => ctx?.waitUntil(promise) }
  );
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
    const receiverEnv: CloudflareEnv & InternalReceiverEnv = env;
    const metadata = receiver.protectedResourceMetadata(receiverEnv);
    if (metadata !== null) return metadata;
  }

  if (request.method === 'POST' && url.pathname === '/internal/dispatch') {
    const refusal = await internalAuthRefusal(request, env, ctx, 'dispatch');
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
    const refusal = legacyCallbackRefusal(env);
    if (refusal !== null) return refusal;
    const callbackTokenSecret = await readSecurityAutoAnalysisSecret(
      env,
      'CALLBACK_TOKEN_SECRET',
      ctx
    );
    const callbackToken = request.headers.get('X-Callback-Token');
    const validCallbackToken =
      !!callbackTokenSecret &&
      (await verifyCallbackToken({
        token: callbackToken,
        secret: callbackTokenSecret,
        scope: 'security-remediation-callback',
        resourceParts: [attemptId, attemptToken],
        observation: {
          receiver: 'security-auto-analysis',
          caller: request.headers.get(INTERNAL_CALLER_HEADER),
        },
      }));
    if (!validCallbackToken) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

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

    await env.REMEDIATION_CALLBACK_QUEUE.sendBatch([
      {
        body: { attemptId, attemptToken, payload: parsedPayload.data },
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
    const refusal = legacyCallbackRefusal(env);
    if (refusal !== null) return refusal;
    const callbackTokenSecret = await readSecurityAutoAnalysisSecret(
      env,
      'CALLBACK_TOKEN_SECRET',
      ctx
    );
    const callbackToken = request.headers.get('X-Callback-Token');
    const validCallbackToken =
      !!callbackTokenSecret &&
      (await verifyCallbackToken({
        token: callbackToken,
        secret: callbackTokenSecret,
        scope: 'security-analysis-callback',
        resourceParts: [findingId, attemptToken],
        observation: {
          receiver: 'security-auto-analysis',
          caller: request.headers.get(INTERNAL_CALLER_HEADER),
        },
      }));
    if (!validCallbackToken) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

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

    await env.CALLBACK_QUEUE.sendBatch([
      {
        body: { findingId, attemptToken, payload: parsedPayload.data },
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
    if (isWorkerExportSchedule(controller)) {
      await runWorkerExporter(controller, env, 'security-auto-analysis');
      return;
    }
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
