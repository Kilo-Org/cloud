import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { HonoContext } from '../index';
import { logger } from '../util/logger';
import { resError, resSuccess, verifyCallbackToken } from '@kilocode/worker-utils';
import { INTERNAL_CALLER_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { CloudAgentCallbackFailureSchema } from '@kilocode/worker-utils/cloud-agent-failure';
import { withDORetry } from '../util/do-retry';
import { expectedSecret, secretUnavailableResponse } from '../secrets';
import {
  callbackAuthMisconfigured,
  callbackCredentialAcceptance,
  executionCallbackStsCheck,
  mixedCredentials,
} from '../util/callback-sts';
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
 * The per-request half of an STS callback (src/util/callback-capability.ts): the presented
 * capability must be the live one stored for this exact request, in the Durable Object of its
 * namespace and trigger. Runs only after a valid STS token, so it never admits on its own. Null
 * when it matches, else a 403 without a challenge: redelivering the same callback cannot fix it.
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
    (await withDORetry(
      () => stub,
      doStub => doStub.hasLiveCallbackCapability(resource.requestId, presentedHash),
      'hasLiveCallbackCapability'
    ));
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

/**
 * The credential check `EXECUTION_CALLBACK_CREDENTIAL_ACCEPT` selects (src/util/callback-sts.ts).
 * `legacy-only`, the default, runs exactly the callback-token check and reads no new header. An STS
 * callback needs a valid STS token and then the live capability of the request it names; any STS
 * refusal is final, never a fall back to the callback token. A request carrying both an STS token
 * and a callback token is refused.
 */
async function authenticate(
  c: Context<HonoContext>,
  resource: CallbackResource
): Promise<Response | null> {
  const acceptance = callbackCredentialAcceptance(c.env.EXECUTION_CALLBACK_CREDENTIAL_ACCEPT);
  if (acceptance === null) return callbackAuthMisconfigured('accept_mode');
  if (!acceptance.sts) {
    return acceptance.legacy ? legacyCheck(c, resource) : c.json(resError('Unauthorized'), 401);
  }
  const authorization = c.req.header('Authorization') ?? null;
  if (authorization === null && acceptance.legacy) return legacyCheck(c, resource);
  if (authorization !== null && c.req.header(CALLBACK_TOKEN_HEADER) !== undefined) {
    return mixedCredentials(c.env);
  }
  const stsRefusal = await executionCallbackStsCheck({
    env: c.env,
    authorization,
    waitUntil: promise => c.executionCtx.waitUntil(promise),
  });
  return stsRefusal ?? capabilityCheck(c, resource);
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

  const refusal = await authenticate(c, { namespace, triggerId, requestId });
  if (refusal !== null) return refusal;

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

  const request = await withDORetry(
    () => stub,
    doStub => doStub.getRequest(requestId),
    'getRequest'
  );

  if (!request) {
    logger.warn('Callback for non-existent request', { requestId, namespace, triggerId });
    return c.json(resError('Request not found'), 404);
  }

  if (request.processStatus !== 'inprogress') {
    logger.warn('Callback for request not in progress', {
      requestId,
      currentStatus: request.processStatus,
    });
    return c.json(resSuccess({ message: 'Request already completed' }));
  }

  if (request.cloudAgentSessionId !== payload.cloudAgentSessionId) {
    logger.warn('Callback cloudAgentSessionId mismatch', {
      requestId,
      expectedSessionId: request.cloudAgentSessionId,
      receivedSessionId: payload.cloudAgentSessionId,
    });
    return c.json(resError('Session ID mismatch'), 403);
  }

  await withDORetry(
    () => stub,
    doStub =>
      doStub.updateRequest(requestId, {
        process_status: payload.status === 'completed' ? 'success' : 'failed',
        completed_at: new Date().toISOString(),
        error_message: payload.failure?.message ?? payload.errorMessage,
      }),
    'updateRequest'
  );

  logger.info('Callback processed successfully', {
    requestId,
    status: payload.status,
  });

  return c.json(resSuccess({ success: true }));
});

export { callbacks };
