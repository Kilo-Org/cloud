import type { ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import type { CallbackQueueJob } from './types.js';
import { deliverCallbackJob } from './delivery.js';
import { logger } from '../logger.js';
import {
  PARENT_WORKSPACE_CALLBACK_URL,
  parseWorkspaceSessionCallbackTarget,
} from '@kilocode/worker-utils/cloud-agent-authority';
import type { Env } from '../types.js';
import { deliverWorkspaceSessionCallback } from './parent-session.js';
import { deliverParentWorkspaceCallback } from './parent-workspace.js';

/**
 * Matches the queue consumer's max_batch_size in wrangler.jsonc and stays within
 * Cloudflare Workers' 6 simultaneous outbound connection limit.
 */
export const CALLBACK_BATCH_CONCURRENCY = 5;

export function createCallbackQueueConsumer(env: Env, ctx: ServiceTokensExecutionContext) {
  return async function callbackQueueConsumer(
    batch: MessageBatch<CallbackQueueJob>
  ): Promise<void> {
    const messages = batch.messages;
    if (messages.length === 0) return;

    const errors: unknown[] = [];
    let nextIndex = 0;
    const workerCount = Math.min(CALLBACK_BATCH_CONCURRENCY, messages.length);
    const worker = async () => {
      while (nextIndex < messages.length) {
        const message = messages[nextIndex++];
        try {
          await processMessage(message, env, ctx);
        } catch (error) {
          errors.push(error);
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Multiple callback queue messages failed unexpectedly');
    }
  };
}

async function processMessage(
  message: Message<CallbackQueueJob>,
  env: Env,
  ctx: ServiceTokensExecutionContext
): Promise<void> {
  const job = message.body;
  const interaction = 'type' in job;
  const identity = interaction
    ? { cloudAgentSessionId: job.payload.cloudAgentSessionId, questionId: job.payload.question.id }
    : {
        sessionId: job.payload.sessionId,
        cloudAgentSessionId: job.payload.cloudAgentSessionId,
        messageId: job.payload.messageId,
      };

  const result =
    job.target.url === PARENT_WORKSPACE_CALLBACK_URL
      ? await deliverParentWorkspaceCallback(env, job, message.attempts)
      : parseWorkspaceSessionCallbackTarget(job.target.url) !== null
        ? await deliverWorkspaceSessionCallback(env, job, message.attempts)
        : interaction
          ? { type: 'failed' as const, error: 'Invalid question callback target' }
          : await deliverCallbackJob(job.target, job.payload, message.attempts, {
              env,
              ctx,
              webhookAuth: job.webhookAuth,
            });

  switch (result.type) {
    case 'success':
      message.ack();
      break;

    case 'retry':
      message.retry({ delaySeconds: result.delaySeconds });
      logger
        .withFields({
          ...identity,
          attempts: message.attempts,
          delaySeconds: result.delaySeconds,
        })
        .warn('Callback queue message scheduled for retry');
      break;

    case 'failed':
      if (result.deadLetter === true) {
        logger
          .withFields({
            ...identity,
            attempts: message.attempts,
            deadLetter: true,
          })
          .error(`Callback delivery exhausted retries: ${result.error}`);
        message.retry();
        break;
      }
      logger
        .withFields({
          ...identity,
          attempts: message.attempts,
        })
        .error(`Callback delivery failed permanently: ${result.error}`);
      message.ack();
      break;
  }
}
