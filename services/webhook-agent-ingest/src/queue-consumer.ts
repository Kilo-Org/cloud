import type { WebhookDeliveryMessage } from './util/queue';
import type { DispatchClaimResult, TriggerConfig, TriggerDO } from './dos/TriggerDO';
import { renderPromptTemplate } from './util/prompt-template';
import { logger } from './util/logger';
import { withDORetry } from './util/do-retry';
import {
  CreatorExecutionAuthorizationError,
  getTokenMintingService,
} from './services/token-minting-service.js';
import { classifyInitiateResponse } from './initiate-response';
import { findActiveSandboxIdForInstance, getWorkerDb } from './db/queries';
import { getKiloChat } from './kilo-chat-binding';
import type { PostMessageAsUserResult } from '@kilocode/kilo-chat';
import { deriveCallbackToken } from '@kilocode/worker-utils';
import {
  readUnconfirmedSessionRegistration,
  UnconfirmedSessionRegistrationError,
} from '@kilocode/worker-utils/cloud-agent-next-client';
import {
  GITHUB_INSTALLATION_LOGIN_REPAIR_COOLDOWN_SECONDS,
  GITHUB_INSTALLATION_LOGIN_REPAIR_ERROR_MESSAGE,
} from '@kilocode/worker-utils/github-authorization';
import { CALLBACK_CAPABILITY_HEADER, issueCallbackCapability } from './util/callback-capability';
import {
  isSelectableSandboxAllocation,
  normalizeSandboxAllocation,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import { z } from 'zod';
import { readSecret, SecretSourceUnavailableError } from './secrets';
import { deliverExistingChatMessage, ExistingChatDeliveryError } from './existing-chat-delivery';
import {
  STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS,
  STS_CLOUD_AGENT_NEXT_SESSION_PREPARE,
} from '@kilocode/sts-contracts';
import {
  BALANCE_BYPASS_AUTHORIZATION_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  CloudAgentCredentialRefusedError,
  CloudAgentCredentialUnavailableError,
  cloudAgentServiceBearer,
} from './cloud-agent-service-token';
import { executionCallbackAcceptance } from './util/callback-sts';

async function rejectCloudAgentRedirect(response: Response): Promise<void> {
  if (response.status < 300 || response.status >= 400) return;
  await response.body?.cancel();
  throw new Error('Cloud Agent returned an unexpected redirect');
}

/** The longest pause a `Retry-After` from the session prepare may ask for. */
const PREPARE_RETRY_AFTER_MAX_SECONDS = 300;

/**
 * A `Retry-After` delta-seconds header as the queue's delay, clamped to 1..300 s. Anything else,
 * an HTTP-date or a malformed value included, asks for no particular delay.
 */
function prepareRetryDelayFrom(headers: Headers): number | undefined {
  const value = headers.get('retry-after');
  if (value === null || !/^\d+$/.test(value.trim())) return undefined;
  const seconds = Number(value);
  return Math.min(PREPARE_RETRY_AFTER_MAX_SECONDS, Math.max(1, seconds));
}

// Token cache TTL: 30 minutes. Token validity is 1 hour, so 30 min gives safety margin.
const TOKEN_CACHE_TTL_SECONDS = 30 * 60;

const MAX_RETRY_ATTEMPTS = 3;

function tokenCacheKey(
  triggerConfig: TriggerConfig,
  sharedResourceTokensEnabled: string | boolean | undefined
): string {
  const principal = triggerConfig.userId ?? triggerConfig.orgId;
  const format =
    sharedResourceTokensEnabled === true || sharedResourceTokensEnabled === 'true'
      ? 'modern'
      : 'legacy';
  return `webhook-token:${format}:${principal}`;
}

const PrepareSessionResponseSchema = z.object({
  result: z.object({
    data: z.object({
      cloudAgentSessionId: z.string(),
    }),
  }),
});

async function failRequest(
  stub: DurableObjectStub<TriggerDO>,
  requestId: string,
  message: string
): Promise<void> {
  await withDORetry(
    () => stub,
    doStub =>
      doStub.updateRequest(requestId, {
        process_status: 'failed',
        completed_at: new Date().toISOString(),
        error_message: message,
      }),
    'updateRequest'
  );
}

async function failClaimed(
  stub: DurableObjectStub<TriggerDO>,
  requestId: string,
  sessionId: string,
  message: string
): Promise<void> {
  await withDORetry(
    () => stub,
    doStub =>
      doStub.settleExecutionCallback(requestId, sessionId, {
        process_status: 'failed',
        completed_at: new Date().toISOString(),
        error_message: message,
      }),
    'settleExecutionCallback'
  );
}

/**
 * Fails a request this delivery has not claimed (TriggerDO.failUnclaimedRequest): only while it is
 * still `captured`, or holds `dispatch`, this delivery's own claim whose answer was lost. A request
 * another delivery claimed keeps its dispatch.
 */
async function failUnclaimed(
  stub: DurableObjectStub<TriggerDO>,
  requestId: string,
  message: string,
  dispatch: { cloudAgentSessionId: string; capabilityHash: string } | null = null
): Promise<{ failed: boolean }> {
  return withDORetry(
    () => stub,
    doStub =>
      doStub.failUnclaimedRequest(
        requestId,
        {
          process_status: 'failed',
          completed_at: new Date().toISOString(),
          error_message: message,
        },
        dispatch
      ),
    'failUnclaimedRequest'
  );
}

async function getOrMintToken(
  env: Env,
  triggerConfig: TriggerConfig
): Promise<{ token: string; cached: boolean }> {
  if (triggerConfig.executionUserId != null) {
    const result = await getTokenMintingService(env).mintToken({
      userId: triggerConfig.userId,
      orgId: triggerConfig.orgId,
      executionUserId: triggerConfig.executionUserId,
      triggerId: triggerConfig.triggerId,
    });
    return { token: result.token, cached: false };
  }
  const cacheKey = tokenCacheKey(triggerConfig, env.SHARED_RESOURCE_TOKENS_ENABLED);

  const cachedToken = await env.WEBHOOK_TOKEN_CACHE.get(cacheKey);
  if (cachedToken) {
    logger.debug('Token cache hit', { triggerId: triggerConfig.triggerId });
    return { token: cachedToken, cached: true };
  }

  logger.debug('Token cache miss, minting new token', { triggerId: triggerConfig.triggerId });

  const tokenMintingService = getTokenMintingService(env);
  const result = await tokenMintingService.mintToken({
    userId: triggerConfig.userId,
    orgId: triggerConfig.orgId,
    triggerId: triggerConfig.triggerId,
  });

  logger.debug('Token minted via Hyperdrive', {
    triggerId: triggerConfig.triggerId,
    userId: result.userId,
    isBot: result.isBot,
  });

  await env.WEBHOOK_TOKEN_CACHE.put(cacheKey, result.token, {
    expirationTtl: TOKEN_CACHE_TTL_SECONDS,
  });

  logger.debug('Token cached', {
    triggerId: triggerConfig.triggerId,
    ttl: TOKEN_CACHE_TTL_SECONDS,
  });

  return { token: result.token, cached: false };
}

/**
 * Process a webhook message targeting a KiloClaw Chat instance.
 * Renders the prompt template with the webhook payload, resolves the
 * trigger's instanceId to a sandboxId, and delivers the message into the
 * user-bot conversation via the kilo-chat service-binding RPC. kilo-chat
 * auto-creates the conversation on first delivery so triggers work even
 * before the user opens chat for the first time.
 */
export async function processKiloclawChatMessage(
  stub: DurableObjectStub<TriggerDO>,
  webhook: WebhookDeliveryMessage,
  request: {
    body: string;
    method: string;
    path: string;
    headers: Record<string, string>;
    queryString: string | null;
    sourceIp: string | null;
    timestamp: string;
    processStatus: string;
  },
  triggerConfig: TriggerConfig,
  env: Env
): Promise<void> {
  if (
    request.processStatus === 'success' ||
    request.processStatus === 'failed' ||
    request.processStatus === 'inprogress'
  ) {
    logger.info('KiloClaw Chat request already processed, skipping', {
      requestId: webhook.requestId,
      currentStatus: request.processStatus,
    });
    return;
  }
  if (!triggerConfig.kiloclawInstanceId) {
    await failRequest(stub, webhook.requestId, 'KiloClaw instance ID not configured on trigger');
    return;
  }

  if (!triggerConfig.userId) {
    await failRequest(
      stub,
      webhook.requestId,
      'KiloClaw Chat triggers require a user-scoped trigger (org triggers not supported)'
    );
    return;
  }
  const userId = triggerConfig.userId;

  const renderedPrompt = renderPromptTemplate(triggerConfig.promptTemplate, {
    body: request.body,
    method: request.method,
    path: request.path,
    headers: request.headers,
    queryString: request.queryString,
    sourceIp: request.sourceIp,
    timestamp: request.timestamp,
  });

  logger.debug('KiloClaw Chat prompt rendered', {
    requestId: webhook.requestId,
    promptLength: renderedPrompt.length,
  });

  const sandboxId = await findActiveSandboxIdForInstance(
    getWorkerDb(env.HYPERDRIVE.connectionString),
    triggerConfig.kiloclawInstanceId,
    userId
  );
  if (!sandboxId) {
    await failRequest(
      stub,
      webhook.requestId,
      'KiloClaw Chat delivery failed: instance not found or destroyed'
    );
    return;
  }

  // Mark as inprogress immediately before delivery to prevent duplicate work
  // on queue retry. Placed after preparatory work (template render, sandbox
  // lookup) so failures in those steps leave the status as 'captured' and
  // allow normal retries. On retry after this point, the outer guard in
  // processWebhookMessage sees 'inprogress' without a cloudAgentSessionId
  // and acks the message.
  await withDORetry(
    () => stub,
    doStub =>
      doStub.updateRequest(webhook.requestId, {
        process_status: 'inprogress',
        started_at: new Date().toISOString(),
      }),
    'updateRequest'
  );

  // The request is now `inprogress` in the DO. Any path out of this
  // function from here on must either flip it to `success` or `failed`,
  // because the outer guard in processWebhookMessage skips inprogress
  // requests on retry. A thrown RPC error (e.g. service-binding outage,
  // an exception inside postMessageAsUser) would otherwise leave the
  // request stuck. The inner if-block handles `{ ok: false }`; the
  // try/catch handles thrown errors.
  let result: PostMessageAsUserResult;
  try {
    result = await getKiloChat(env).postMessageAsUser({
      userId,
      sandboxId,
      message: renderedPrompt,
      source: 'webhook',
      autoCreateConversation: true,
      correlation: {
        triggerId: webhook.triggerId,
        webhookRequestId: webhook.requestId,
      },
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('KiloClaw Chat message delivery threw', {
      requestId: webhook.requestId,
      error: errorMessage,
    });
    await failRequest(stub, webhook.requestId, `KiloClaw Chat delivery failed: ${errorMessage}`);
    return;
  }

  if (!result.ok) {
    logger.error('KiloClaw Chat message delivery failed', {
      requestId: webhook.requestId,
      code: result.code,
      error: result.error,
    });
    await failRequest(stub, webhook.requestId, `KiloClaw Chat delivery failed: ${result.error}`);
    return;
  }

  logger.info('KiloClaw Chat message delivered', {
    requestId: webhook.requestId,
    kiloclawInstanceId: triggerConfig.kiloclawInstanceId,
    conversationId: result.conversationId,
    conversationCreated: result.conversationCreated,
    messageId: result.messageId,
  });

  await withDORetry(
    () => stub,
    doStub =>
      doStub.updateRequest(webhook.requestId, {
        process_status: 'success',
        completed_at: new Date().toISOString(),
      }),
    'updateRequest'
  );
}

async function processWebhookMessage(
  message: Message<WebhookDeliveryMessage>,
  env: Env
): Promise<void> {
  const webhook = message.body;
  let sessionCreated = false;
  let canRetryInitiate = false;
  let prepareRetryDelaySeconds: number | undefined;
  let cloudAgentSessionId: string | null = null;
  // An unread request may already belong to another delivery. Use the conditional failure
  // write until this delivery knows its path or has confirmed its own session claim.
  let awaitingClaim = true;
  let requestRead = false;
  // The session id and capability hash this delivery is claiming the request with, once prepared.
  let claimingDispatch: { cloudAgentSessionId: string; capabilityHash: string } | null = null;
  let isExistingChatDelivery = false;

  logger.info('Processing webhook delivery', {
    namespace: webhook.namespace,
    triggerId: webhook.triggerId,
    requestId: webhook.requestId,
  });

  try {
    const doKey = `${webhook.namespace}/${webhook.triggerId}`;
    const doId = env.TRIGGER_DO.idFromName(doKey);
    const stub = env.TRIGGER_DO.get(doId);

    const [request, triggerConfig] = await Promise.all([
      withDORetry(
        () => stub,
        doStub => doStub.getRequest(webhook.requestId),
        'getRequest'
      ),
      withDORetry(
        () => stub,
        async (doStub): Promise<TriggerConfig | null> => await doStub.getConfig(),
        'getConfig'
      ),
    ]);
    requestRead = true;

    if (!request) {
      logger.error('Request evicted before processing - data loss', {
        requestId: webhook.requestId,
        namespace: webhook.namespace,
        triggerId: webhook.triggerId,
        error: 'REQUEST_EVICTED',
      });
      message.ack();
      return;
    }

    if (!triggerConfig) {
      logger.error('Trigger config not found - trigger may have been deleted', {
        namespace: webhook.namespace,
        triggerId: webhook.triggerId,
        requestId: webhook.requestId,
      });
      const configMissing = 'Trigger configuration not found - trigger may have been deleted';
      // A request read as `captured` may since have been claimed by another delivery.
      if (request.processStatus === 'captured') {
        await failUnclaimed(stub, webhook.requestId, configMissing);
      } else if (request.processStatus === 'inprogress') {
        if (request.cloudAgentSessionId) {
          await failClaimed(stub, webhook.requestId, request.cloudAgentSessionId, configMissing);
        } else {
          await failRequest(stub, webhook.requestId, configMissing);
        }
      }
      message.ack();
      return;
    }

    if (triggerConfig.targetType === 'cloud_agent_chat') {
      isExistingChatDelivery = true;
      awaitingClaim = false;
      if (request.processStatus === 'captured' || request.processStatus === 'inprogress') {
        await deliverExistingChatMessage(
          env,
          () => env.TRIGGER_DO.get(doId),
          request,
          triggerConfig
        );
      }
      message.ack();
      return;
    }

    if (request.processStatus === 'inprogress' && request.cloudAgentSessionId) {
      cloudAgentSessionId = request.cloudAgentSessionId;
      sessionCreated = true;
      canRetryInitiate = true;
    } else if (request.processStatus !== 'captured') {
      logger.info('Request already processed, skipping', {
        requestId: webhook.requestId,
        currentStatus: request.processStatus,
      });
      message.ack();
      return;
    }

    if (triggerConfig.targetType === 'kiloclaw_chat') {
      awaitingClaim = false;
      if (triggerConfig.executionUserId != null) {
        throw new CreatorExecutionAuthorizationError(
          'Creator execution is not supported for KiloClaw triggers'
        );
      }
      await processKiloclawChatMessage(stub, webhook, request, triggerConfig, env);
      message.ack();
      return;
    }

    // A captured request is not this delivery's until its claim confirms; an `inprogress` one
    // with a session was claimed by the dispatch whose session this delivery now follows.
    awaitingClaim = cloudAgentSessionId === null;

    // Cloud Agent path — extract and guard required fields (guaranteed non-null by DB
    // CHECK constraint, but TypeScript can't infer this from the targetType branch above)
    const {
      mode: triggerMode,
      model: triggerModel,
      githubRepo: triggerGithubRepo,
      profileId: triggerProfileId,
    } = triggerConfig;
    if (!triggerMode || !triggerModel || !triggerGithubRepo) {
      const missingFields = 'Cloud Agent trigger missing required fields (mode, model, githubRepo)';
      await (cloudAgentSessionId === null
        ? failUnclaimed(stub, webhook.requestId, missingFields)
        : failClaimed(stub, webhook.requestId, cloudAgentSessionId, missingFields));
      message.ack();
      return;
    }

    const { token } = await getOrMintToken(env, triggerConfig);

    if (cloudAgentSessionId === null) {
      const callbackUrl = `${env.WEBHOOK_AGENT_URL}/api/callbacks/execution`;
      // The receiver's legacy check is the only consumer of this HMAC. A deployment that admits
      // STS only (production) proves every callback with the per-request capability, so reading
      // the secret and shipping an X-Callback-Token there would send a credential nothing checks.
      const legacyCallbackAccepted = executionCallbackAcceptance(env)?.legacy === true;
      const callbackToken = legacyCallbackAccepted
        ? await deriveCallbackToken({
            secret: await readSecret(env, 'CALLBACK_TOKEN_SECRET'),
            scope: 'webhook-execution-callback',
            resourceParts: [webhook.namespace, webhook.triggerId, webhook.requestId],
          })
        : null;
      const callbackCapability = await issueCallbackCapability();
      const callbackTarget = {
        url: callbackUrl,
        headers: {
          ...(callbackToken === null ? {} : { 'X-Callback-Token': callbackToken }),
          [CALLBACK_CAPABILITY_HEADER]: callbackCapability.value,
          'x-webhook-callback-capability-expires-at': String(callbackCapability.expiresAt),
          'x-webhook-namespace': webhook.namespace,
          'x-webhook-trigger-id': webhook.triggerId,
          'x-webhook-request-id': webhook.requestId,
        },
      };
      const renderedPrompt = renderPromptTemplate(triggerConfig.promptTemplate, {
        body: request.body,
        method: request.method,
        path: request.path,
        headers: request.headers,
        queryString: request.queryString,
        sourceIp: request.sourceIp,
        timestamp: request.timestamp,
      });

      logger.debug('Prompt rendered', {
        requestId: webhook.requestId,
        promptLength: renderedPrompt.length,
      });

      // Profile resolution (repo binding + default + explicit override) happens
      // inside cloud-agent-next. Omit the explicit override to use those defaults.

      const prepareSessionBody: {
        prompt: string;
        mode: string;
        model: string;
        variant?: string;
        sandboxAllocation?: SandboxAllocation;
        requestedEnvironment?: { id: string };
        githubRepo: string;
        kilocodeOrganizationId?: string;
        callbackTarget: { url: string; headers: Record<string, string> };
        profileId?: string;
        autoCommit?: boolean;
        condenseOnComplete?: boolean;
        allowUserAuthorization?: boolean;
        createdOnPlatform: string;
      } = {
        prompt: renderedPrompt,
        mode: triggerMode,
        model: triggerModel,
        githubRepo: triggerGithubRepo,
        callbackTarget,
        ...(triggerProfileId ? { profileId: triggerProfileId } : {}),
        createdOnPlatform: request.method === 'SCHEDULED' ? 'scheduled' : 'webhook',
      };

      if (triggerConfig.orgId) {
        prepareSessionBody.kilocodeOrganizationId = triggerConfig.orgId;
      }

      if (triggerConfig.executionUserId != null) {
        prepareSessionBody.allowUserAuthorization = true;
      }

      if (triggerConfig.autoCommit !== undefined) {
        prepareSessionBody.autoCommit = triggerConfig.autoCommit;
      }
      if (triggerConfig.condenseOnComplete !== undefined) {
        prepareSessionBody.condenseOnComplete = triggerConfig.condenseOnComplete;
      }
      if (triggerConfig.variant !== undefined) {
        prepareSessionBody.variant = triggerConfig.variant;
      }
      if (triggerConfig.environmentId) {
        prepareSessionBody.requestedEnvironment = { id: triggerConfig.environmentId };
      }
      const sandboxAllocation =
        triggerConfig.sandboxAllocation !== undefined
          ? normalizeSandboxAllocation(triggerConfig.sandboxAllocation)
          : undefined;
      if (isSelectableSandboxAllocation(sandboxAllocation)) {
        prepareSessionBody.sandboxAllocation = sandboxAllocation;
      }

      logger.debug('Calling prepareSession', {
        requestId: webhook.requestId,
        mode: triggerMode,
        model: triggerModel,
        githubRepo: triggerGithubRepo,
        callbackUrl,
      });

      let prepareResponse: Response;
      try {
        const serviceBearer = await cloudAgentServiceBearer(
          env.STS,
          STS_CLOUD_AGENT_NEXT_SESSION_PREPARE
        );
        prepareResponse = await env.CLOUD_AGENT.fetch(
          new Request('https://cloud-agent/trpc/prepareSession', {
            method: 'POST',
            redirect: 'manual',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
              [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: serviceBearer,
            },
            body: JSON.stringify(prepareSessionBody),
          })
        );
        await rejectCloudAgentRedirect(prepareResponse);
      } catch (error) {
        logger.error('prepareSession request failed', {
          requestId: webhook.requestId,
          namespace: webhook.namespace,
          triggerId: webhook.triggerId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }

      if (!prepareResponse.ok) {
        const errorBody = await prepareResponse.text();
        const unconfirmed = readUnconfirmedSessionRegistration(prepareResponse.status, errorBody);
        if (unconfirmed) throw unconfirmed;
        const errorMessage = (() => {
          try {
            const parsed = JSON.parse(errorBody) as { error?: { message?: string } };
            return parsed.error?.message ?? errorBody;
          } catch {
            return errorBody;
          }
        })();
        if (prepareResponse.status >= 500) {
          if (prepareResponse.status === 503) {
            const retryAfter = prepareRetryDelayFrom(prepareResponse.headers);
            if (retryAfter !== undefined) prepareRetryDelaySeconds = retryAfter;
            if (
              errorMessage === GITHUB_INSTALLATION_LOGIN_REPAIR_ERROR_MESSAGE ||
              (errorMessage.startsWith('Repository ') &&
                errorMessage.endsWith(`: ${GITHUB_INSTALLATION_LOGIN_REPAIR_ERROR_MESSAGE}`))
            ) {
              prepareRetryDelaySeconds = GITHUB_INSTALLATION_LOGIN_REPAIR_COOLDOWN_SECONDS;
            }
          }
          throw new Error(`prepareSession failed: ${prepareResponse.status} - ${errorMessage}`);
        }

        logger.error('prepareSession failed (non-retriable)', {
          requestId: webhook.requestId,
          status: prepareResponse.status,
          error: errorBody,
        });

        // No session was prepared, so this delivery claimed nothing: fail the request only if no
        // other delivery has claimed it.
        await failUnclaimed(stub, webhook.requestId, errorMessage);
        message.ack();
        return;
      }

      const prepareResult = PrepareSessionResponseSchema.parse(await prepareResponse.json());
      cloudAgentSessionId = prepareResult.result.data.cloudAgentSessionId;
      sessionCreated = true;

      logger.info('Cloud agent session created', {
        requestId: webhook.requestId,
        cloudAgentSessionId,
      });

      // One statement moves the request to `inprogress` with this session id and the hash of the
      // capability its callback target carries (TriggerDO.claimDispatch). If the claim fails or its
      // outcome is unknown, redelivery re-reads the stored row and acts on it, so no second
      // session is initiated on a guess.
      canRetryInitiate = true;
      const dispatch = {
        cloudAgentSessionId: prepareResult.result.data.cloudAgentSessionId,
        capabilityHash: callbackCapability.hash,
      };
      claimingDispatch = dispatch;
      const claim = await withDORetry(
        () => stub,
        async (doStub): Promise<DispatchClaimResult> =>
          await doStub.claimDispatch(webhook.requestId, {
            ...dispatch,
            capabilityExpiresAt: callbackCapability.expiresAt,
            startedAt: new Date().toISOString(),
            workGrantId: triggerConfig.utsWorkGrantId ?? undefined,
          }),
        'claimDispatch'
      );

      if (claim.outcome === 'missing') {
        logger.error('Failed to persist session id for request', {
          requestId: webhook.requestId,
          cloudAgentSessionId,
        });
        message.ack();
        return;
      }
      if (claim.outcome === 'lost') {
        // Another delivery of this request claimed it first and owns its session and capability.
        // This session was prepared but is never initiated.
        logger.warn('Request claimed by another dispatch; not initiating this session', {
          requestId: webhook.requestId,
          cloudAgentSessionId,
          currentStatus: claim.processStatus,
          claimedSessionId: claim.cloudAgentSessionId,
        });
        message.ack();
        return;
      }
      awaitingClaim = false;
    }

    let initiateResponse: Response;
    try {
      const bypassBearer = await cloudAgentServiceBearer(
        env.STS,
        STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS
      );
      initiateResponse = await env.CLOUD_AGENT.fetch(
        new Request('https://cloud-agent/trpc/initiateFromKilocodeSessionV2', {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            [BALANCE_BYPASS_AUTHORIZATION_HEADER]: bypassBearer,
            'x-skip-balance-check': 'true',
          },
          body: JSON.stringify({ cloudAgentSessionId }),
        })
      );
      await rejectCloudAgentRedirect(initiateResponse);
    } catch (error) {
      logger.error('initiateFromKilocodeSessionV2 request failed', {
        requestId: webhook.requestId,
        namespace: webhook.namespace,
        triggerId: webhook.triggerId,
        cloudAgentSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }

    const initiateAction = await classifyInitiateResponse(initiateResponse);

    switch (initiateAction.action) {
      case 'ack':
        if (initiateResponse.ok) {
          logger.info('Session initiated successfully', {
            requestId: webhook.requestId,
            cloudAgentSessionId,
          });
        } else {
          logger.info('Initiate response treated as idempotent success', {
            requestId: webhook.requestId,
            cloudAgentSessionId,
            status: initiateResponse.status,
          });
        }
        message.ack();
        return;

      case 'fail':
        logger.error('initiateFromKilocodeSessionV2 failed', {
          requestId: webhook.requestId,
          cloudAgentSessionId,
          status: initiateResponse.status,
          error: initiateAction.errorMessage,
        });
        await failClaimed(
          stub,
          webhook.requestId,
          cloudAgentSessionId,
          initiateAction.errorMessage
        );
        message.ack();
        return;

      case 'retry':
        canRetryInitiate = true;
        throw new Error(initiateAction.errorMessage);

      case 'throw':
        throw new Error(initiateAction.errorMessage);
    }
  } catch (error) {
    // A failed `sts` read happens before the send, so it is a known, retryable failure with a
    // fixed message, not an unconfirmed delivery.
    const isUnexpectedChatError =
      isExistingChatDelivery &&
      !(error instanceof ExistingChatDeliveryError) &&
      !(error instanceof SecretSourceUnavailableError);
    const errorMessage = isUnexpectedChatError
      ? 'Could not confirm delivery to the target Cloud Agent chat. Check the chat before retrying.'
      : error instanceof Error
        ? error.message
        : String(error);
    logger.error('Failed to process webhook', {
      requestId: webhook.requestId,
      namespace: webhook.namespace,
      triggerId: webhook.triggerId,
      error: errorMessage,
      ...(isUnexpectedChatError && {
        errorType: error instanceof Error ? error.name : typeof error,
      }),
      attempts: message.attempts,
    });

    if (
      !(error instanceof CreatorExecutionAuthorizationError) &&
      !(error instanceof UnconfirmedSessionRegistrationError) &&
      !(error instanceof CloudAgentCredentialRefusedError) &&
      (!(error instanceof ExistingChatDeliveryError) || error.retryable) &&
      (!sessionCreated || canRetryInitiate) &&
      message.attempts < MAX_RETRY_ATTEMPTS
    ) {
      logger.info('Retrying message', {
        requestId: webhook.requestId,
        attempt: message.attempts,
      });
      const retryDelaySeconds =
        error instanceof CloudAgentCredentialUnavailableError
          ? error.retryAfterSeconds
          : prepareRetryDelaySeconds;
      if (retryDelaySeconds === undefined) message.retry();
      else message.retry({ delaySeconds: retryDelaySeconds });
      return;
    }

    // Close an abandoned delivery without changing a claimed request that has already settled.
    let needsRedelivery = !requestRead;
    try {
      const doKey = `${webhook.namespace}/${webhook.triggerId}`;
      const doId = env.TRIGGER_DO.idFromName(doKey);
      const stub = env.TRIGGER_DO.get(doId);

      if (awaitingClaim) {
        // This delivery's claim did not confirm: fail the request only if it is still captured or
        // holds this delivery's own claim, never a dispatch another delivery claimed.
        const { failed } = await failUnclaimed(
          stub,
          webhook.requestId,
          errorMessage,
          claimingDispatch
        );
        if (failed) needsRedelivery = false;
      } else if (cloudAgentSessionId !== null) {
        await failClaimed(stub, webhook.requestId, cloudAgentSessionId, errorMessage);
      } else {
        await failRequest(stub, webhook.requestId, errorMessage);
      }
    } catch (updateError) {
      logger.error('Failed to update request status after failure', {
        requestId: webhook.requestId,
        error: updateError instanceof Error ? updateError.message : String(updateError),
      });
    }
    if (needsRedelivery) {
      message.retry();
      return;
    }

    message.ack();
  }
}

export async function handleWebhookDeliveryBatch(
  batch: MessageBatch<WebhookDeliveryMessage>,
  env: Env
): Promise<void> {
  logger.info('Processing webhook delivery batch', {
    queue: batch.queue,
    messageCount: batch.messages.length,
  });

  for (const message of batch.messages) {
    await processWebhookMessage(message, env);
  }

  logger.info('Webhook delivery batch processed', {
    queue: batch.queue,
    messageCount: batch.messages.length,
  });
}
