import { z } from 'zod';
import {
  checkWorkspaceChatTarget,
  workspaceChatTargetErrors,
} from '@kilocode/worker-utils/cloud-agent-session-access';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import {
  buildDeterministicMessageId,
  triggerChatIdRequired,
  triggerChatRequiresCreator,
} from '@kilocode/worker-utils/webhook-trigger-target';
import type { CapturedRequest, TriggerConfig, TriggerDO } from './dos/TriggerDO';
import type { RequestUpdates } from './db/types';
import { getWorkerDb } from './db/queries';
import {
  CreatorExecutionAuthorizationError,
  PersonalExecutionAuthorizationError,
} from './services/token-minting-service';
import {
  evictCachedToken,
  getCachedToken,
  mintAndCacheToken,
  type WaitUntilContext,
} from './services/token-cache';
import { logger } from './util/logger';
import { renderPromptTemplate } from './util/prompt-template';

export class ExistingChatDeliveryError extends Error {
  constructor(
    message: string,
    readonly retryable = false
  ) {
    super(message);
  }
}

const sendAckSchema = z.object({
  result: z.object({ data: z.object({ cloudAgentSessionId: z.string(), messageId: z.string() }) }),
});

function mapTokenAcquisitionError(error: unknown): unknown {
  if (error instanceof PersonalExecutionAuthorizationError) {
    return new ExistingChatDeliveryError(
      'The owner of the target Cloud Agent chat is blocked or no longer exists.'
    );
  }
  if (error instanceof CreatorExecutionAuthorizationError) {
    return new ExistingChatDeliveryError(error.message);
  }
  return error;
}

function logDiscardedCacheLookupError(triggerId: string, error: unknown): void {
  logger.warn('Token cache lookup failed after workspace authorization failure', {
    triggerId,
    errorType: error instanceof Error ? error.name : typeof error,
  });
}

function sendRejection(status: number): ExistingChatDeliveryError {
  switch (status) {
    case 401:
    case 403:
      return new ExistingChatDeliveryError('Access to the target Cloud Agent chat was revoked.');
    case 404:
      return new ExistingChatDeliveryError(workspaceChatTargetErrors.not_found);
    case 402:
      return new ExistingChatDeliveryError(
        'Cloud Agent could not start the turn. Check available credits.'
      );
    case 429:
      return new ExistingChatDeliveryError('The target Cloud Agent chat queue is full.', true);
    default:
      return status >= 500 || status === 408 || status === 409
        ? new ExistingChatDeliveryError(
            'Cloud Agent could not accept the message temporarily.',
            true
          )
        : new ExistingChatDeliveryError(`Cloud Agent rejected the message (HTTP ${status}).`);
  }
}

export async function deliverExistingChatMessage(
  env: Env,
  stub: DurableObjectStub<TriggerDO>,
  request: CapturedRequest,
  config: TriggerConfig,
  ctx?: WaitUntilContext
): Promise<void> {
  const cloudAgentSessionId = request.cloudAgentSessionId ?? config.cloudAgentSessionId;
  if (!cloudAgentSessionId) throw new ExistingChatDeliveryError(triggerChatIdRequired);
  const userId = config.executionUserId ?? config.userId;
  if (!userId || (config.orgId && !config.executionUserId)) {
    throw new ExistingChatDeliveryError(triggerChatRequiresCreator);
  }
  if (!config.mode || !config.model) {
    throw new ExistingChatDeliveryError('Set a mode and model for the existing chat trigger.');
  }

  const workspaceCheck = checkWorkspaceChatTarget(getWorkerDb(env.HYPERDRIVE.connectionString), {
    cloudAgentSessionId,
    userId,
    organizationId: config.orgId,
  });
  const cacheLookup = getCachedToken(env, config).then(
    token => ({ ok: true as const, token }),
    (error: unknown) => ({ ok: false as const, error })
  );
  const logDiscardedCacheError = () => {
    void cacheLookup.then(result => {
      if (!result.ok) logDiscardedCacheLookupError(config.triggerId, result.error);
    });
  };

  let workspaceFailure: Awaited<ReturnType<typeof checkWorkspaceChatTarget>>;
  try {
    workspaceFailure = await workspaceCheck;
  } catch (error) {
    logDiscardedCacheError();
    throw error;
  }
  if (workspaceFailure) {
    logDiscardedCacheError();
    throw new ExistingChatDeliveryError(workspaceChatTargetErrors[workspaceFailure]);
  }

  const cacheResult = await cacheLookup;
  if (!cacheResult.ok) throw mapTokenAcquisitionError(cacheResult.error);

  let token: string;
  let tokenCached = false;
  if (cacheResult.token !== null) {
    token = cacheResult.token;
    tokenCached = true;
  } else {
    try {
      token = (await mintAndCacheToken(env, config, ctx)).token;
    } catch (error) {
      throw mapTokenAcquisitionError(error);
    }
  }

  const saveRequest = (updates: RequestUpdates) => stub.updateRequest(request.id, updates);
  if (request.processStatus === 'captured') {
    const claim = await stub.claimExistingChatDelivery(request.id, {
      startedAt: new Date().toISOString(),
      cloudAgentSessionId,
    });
    if (claim.outcome !== 'claimed') {
      logger.warn('Existing chat request was claimed by another delivery', {
        requestId: request.id,
        outcome: claim.outcome,
        ...(claim.outcome === 'lost' ? { processStatus: claim.processStatus } : {}),
      });
      return;
    }
  }

  const digest = await sha256Hex(`webhook-trigger:${request.id}`);
  const messageId = buildDeterministicMessageId(digest);
  const sendBody = JSON.stringify({
    cloudAgentSessionId,
    message: { id: messageId, prompt: renderPromptTemplate(config.promptTemplate, request) },
    agent: { mode: config.mode, model: config.model, variant: config.variant },
    finalization: {
      autoCommit: config.autoCommit,
      condenseOnComplete: config.condenseOnComplete,
    },
  });
  const sendRequest = (bearerToken: string) =>
    new Request('https://cloud-agent/trpc/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bearerToken}`,
      },
      body: sendBody,
    });

  const isRejected = (res: Response) => res.status === 401 || res.status === 403;
  let response = await env.CLOUD_AGENT.fetch(sendRequest(token));
  if (isRejected(response)) {
    await response.body?.cancel().catch(() => undefined);
    await evictCachedToken(env, config);
    if (tokenCached) {
      let refreshedToken: string;
      try {
        refreshedToken = (await mintAndCacheToken(env, config, ctx)).token;
      } catch (error) {
        throw mapTokenAcquisitionError(error);
      }
      response = await env.CLOUD_AGENT.fetch(sendRequest(refreshedToken));
      if (isRejected(response)) await evictCachedToken(env, config);
    }
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw sendRejection(response.status);
  }
  const ack = sendAckSchema.parse(await response.json()).result.data;
  if (ack.cloudAgentSessionId !== cloudAgentSessionId || ack.messageId !== messageId) {
    throw new ExistingChatDeliveryError(
      'Cloud Agent did not confirm the target chat message.',
      true
    );
  }

  const saved = await saveRequest({
    process_status: 'success',
    completed_at: new Date().toISOString(),
  });
  if (!saved.success) {
    throw new ExistingChatDeliveryError('Could not update request history after sending.', true);
  }
}
