import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { HonoContext } from '../index';
import { logger } from '../util/logger';
import { resError, resSuccess, verifyCallbackToken } from '@kilocode/worker-utils';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { CloudAgentCallbackFailureSchema } from '@kilocode/worker-utils/cloud-agent-failure';
import { expectedSecret, secretsSource, secretUnavailableResponse } from '../secrets';
import { executionCallbackStsCheck } from '../util/callback-sts';
import { CALLBACK_CAPABILITY_HEADER, presentedCapabilityHash } from '../util/callback-capability';

const CALLBACK_TOKEN_HEADER = 'X-Callback-Token';

type CallbackResource = { namespace: string; triggerId: string; requestId: string };

/**
 * The receiver-issued callback token, unchanged: an HMAC of `CALLBACK_TOKEN_SECRET` bound to this
 * one webhook request (namespace, trigger and request id). Null when it is valid, else the refusal.
 */
async function legacyCheck(
  c: Context<HonoContext>,
  { namespace, triggerId, requestId }: CallbackResource
): Promise<Response | null> {
  const callbackToken = c.req.header(CALLBACK_TOKEN_HEADER);
  const expected = await expectedSecret(c.env, 'CALLBACK_TOKEN_SECRET', callbackToken);
  if (expected.status === 'refused') {
    return secretUnavailableResponse('execution-callback', expected.reason);
  }
  if (expected.status === 'read' && !expected.secret) {
    logger.error('Callback authentication secret not configured');
    return c.json(resError('Internal server error'), 500);
  }

  // A tokenless request in production read no secret and is refused here without a check.
  const validCallbackToken =
    expected.status === 'read' &&
    (await verifyCallbackToken({
      token: callbackToken,
      secret: expected.secret,
      scope: 'webhook-execution-callback',
      resourceParts: [namespace, triggerId, requestId],
      observation: {
        receiver: 'webhook-agent-ingest',
        caller: c.req.header(INTERNAL_CALLER_HEADER) ?? null,
      },
    }));
  if (!validCallbackToken) {
    logger.warn('Callback authentication failed', {
      route: 'execution-callback',
      secret: 'CALLBACK_TOKEN_SECRET',
      source: expected.source,
      reason: callbackToken ? 'invalid' : 'missing',
    });
    return c.json(resError('Unauthorized'), 401);
  }
  return null;
}

/**
 * The per-request check for STS callbacks. The capability must be live for this exact
 * request, namespace and trigger; it never admits on its own.
 */
async function capabilityCheck(
  c: Context<HonoContext>,
  resource: CallbackResource
): Promise<Response | null> {
  const presentedHash = await presentedCapabilityHash(c.req.header(CALLBACK_CAPABILITY_HEADER));
  const stub = c.env.TRIGGER_DO.get(
    c.env.TRIGGER_DO.idFromName(`${resource.namespace}/${resource.triggerId}`)
  );
  const live =
    presentedHash !== null &&
    (await stub.hasLiveCallbackCapability(resource.requestId, presentedHash));
  if (live) return null;
  // Never the value or its hash: the request identity and the rule only.
  logger.warn('Execution callback capability refused', {
    requestId: resource.requestId,
    namespace: resource.namespace,
    triggerId: resource.triggerId,
    reason: presentedHash === null ? 'capability_missing' : 'capability_not_live',
  });
  return c.json(resError('Forbidden'), 403);
}

async function authenticate(
  c: Context<HonoContext>,
  resource: CallbackResource
): Promise<Response | 'sts' | null> {
  const source = secretsSource(c.env);
  if (source === undefined) {
    return secretUnavailableResponse('execution-callback', 'unsupported_environment');
  }
  if (source === 'secrets-store' && !c.req.raw.headers.has('authorization')) {
    return legacyCheck(c, resource);
  }
  // The receiver refuses a request carrying both credentials, so no request is decided by the
  // weaker one. Acceptance is recorded only after the per-request capability check passes.
  let stsWorkload: string | undefined;
  const refusal = await executionCallbackStsCheck({
    env: c.env,
    request: c.req.raw,
    waitUntil: promise => c.executionCtx.waitUntil(promise),
    onVerified: workload => {
      stsWorkload = workload;
    },
  });
  if (refusal !== null) return refusal;
  const capabilityRefusal = await capabilityCheck(c, resource);
  if (capabilityRefusal !== null) return capabilityRefusal;
  if (stsWorkload !== undefined) {
    observeInternalAuth(
      'webhook-agent-ingest',
      'webhook-execution-callback',
      'sts',
      callerLabel(stsWorkload)
    );
  }
  return 'sts';
}

const callbacks = new Hono<HonoContext>();

const ExecutionCallbackPayloadSchema = z.object({
  sessionId: z.string(),
  cloudAgentSessionId: z.string(),
  executionId: z.string(),
  status: z.enum(['completed', 'failed', 'interrupted']),
  errorMessage: z.string().optional(),
  failure: CloudAgentCallbackFailureSchema,
  lastSeenBranch: z.string().optional(),
  kiloSessionId: z.string().optional(),
});

callbacks.post('/execution', async c => {
  const namespace = c.req.header('x-webhook-namespace');
  const triggerId = c.req.header('x-webhook-trigger-id');
  const requestId = c.req.header('x-webhook-request-id');

  if (!namespace || !triggerId || !requestId) {
    logger.warn('Callback missing required webhook headers', {
      hasNamespace: !!namespace,
      hasTriggerId: !!triggerId,
      hasRequestId: !!requestId,
    });
    return c.json(resError('Missing webhook identification headers'), 400);
  }

  const auth = await authenticate(c, { namespace, triggerId, requestId });
  if (auth !== null && auth !== 'sts') return auth;

  let payload: z.infer<typeof ExecutionCallbackPayloadSchema>;
  try {
    payload = ExecutionCallbackPayloadSchema.parse(await c.req.json());
  } catch (error) {
    logger.warn('Invalid callback payload', { error });
    return c.json(resError('Invalid callback payload'), 400);
  }

  const doKey = `${namespace}/${triggerId}`;
  const doId = c.env.TRIGGER_DO.idFromName(doKey);
  const stub = c.env.TRIGGER_DO.get(doId);

  const outcome = await stub.settleExecutionCallback(
    requestId,
    payload.cloudAgentSessionId,
    {
      process_status: payload.status === 'completed' ? 'success' : 'failed',
      completed_at: new Date().toISOString(),
      error_message: payload.failure?.message ?? payload.errorMessage,
    },
    auth === 'sts'
  );

  if (outcome === 'wrong-target') return c.json(resError('Forbidden'), 403);

  if (outcome === 'missing') {
    logger.warn('Callback for non-existent request', { requestId, namespace, triggerId });
    return c.json(resError('Request not found'), 404);
  }
  if (outcome === 'already-completed') {
    logger.warn('Callback for request not in progress', { requestId });
    return c.json(resSuccess({ message: 'Request already completed' }));
  }
  if (outcome === 'session-mismatch') {
    logger.warn('Callback cloudAgentSessionId mismatch', {
      requestId,
      receivedSessionId: payload.cloudAgentSessionId,
    });
    return c.json(resError('Session ID mismatch'), 403);
  }

  logger.info('Callback processed successfully', {
    requestId,
    status: payload.status,
  });

  return c.json(resSuccess({ success: true }));
});

export { callbacks };
