import type { ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import {
  CALLBACK_PROVENANCE_QUEUE,
  CallbackJobSchema,
  interactionCallbackJobSchema,
  type CallbackQueueJob,
} from './types.js';
import { deliverCallbackJob } from './delivery.js';
import {
  parseQueueTraceContext,
  traceLogFields,
} from '../../../../packages/ai-gateway-secure-proxy-contracts/src/trace';
import { verifyQueueMessage } from '../do-capability.js';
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
  return async function callbackQueueConsumer(batch: MessageBatch<unknown>): Promise<void> {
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

/** The job a message carries, or why this Worker never sent it. */
function readJob(env: Env, body: unknown): CallbackQueueJob | 'invalid_provenance' | 'invalid_job' {
  if (typeof body !== 'object' || body === null) return 'invalid_job';
  const { provenance, ...signed }: { provenance?: unknown } = body;
  if (verifyQueueMessage(env, CALLBACK_PROVENANCE_QUEUE, signed, provenance) === 'refused') {
    return 'invalid_provenance';
  }
  // `CallbackJobSchema` passes unknown keys through, so only `type` tells the two jobs apart.
  const parsed =
    'type' in signed
      ? interactionCallbackJobSchema.safeParse(signed)
      : CallbackJobSchema.safeParse(signed);
  return parsed.data ?? 'invalid_job';
}

async function processMessage(
  message: Message<unknown>,
  env: Env,
  ctx: ServiceTokensExecutionContext
): Promise<void> {
  const job = readJob(env, message.body);
  if (typeof job === 'string') {
    // Retrying moves the message to the dead letter queue, where it can be inspected.
    logger
      .withFields({ reason: job, attempts: message.attempts })
      .error('Callback queue message rejected');
    message.retry();
    return;
  }
  const interaction = 'type' in job;
  const traceContext = interaction ? undefined : parseQueueTraceContext(job.trace_context);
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
              traceContext,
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
          ...traceLogFields(traceContext),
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
            ...traceLogFields(traceContext),
          })
          .error(`Callback delivery exhausted retries: ${result.error}`);
        message.retry();
        break;
      }
      logger
        .withFields({
          ...identity,
          attempts: message.attempts,
          ...traceLogFields(traceContext),
        })
        .error(`Callback delivery failed permanently: ${result.error}`);
      message.ack();
      break;
  }
}
