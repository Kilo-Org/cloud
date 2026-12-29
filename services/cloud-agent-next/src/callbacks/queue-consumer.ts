import type { ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import {
  CALLBACK_PROVENANCE_QUEUE,
  CallbackJobSchema,
  interactionCallbackJobSchema,
  type CallbackQueueJob,
} from './types.js';
import { deliverCallbackJob } from './delivery.js';
import { verifyQueueMessage } from '../do-capability.js';
import { logger } from '../logger.js';
import {
  PARENT_WORKSPACE_CALLBACK_URL,
  parseWorkspaceSessionCallbackTarget,
} from '@kilocode/worker-utils/cloud-agent-authority';
import type { Env } from '../types.js';
import { deliverWorkspaceSessionCallback } from './parent-session.js';
import { deliverParentWorkspaceCallback } from './parent-workspace.js';
import {
  parseQueueTraceContext,
  type TraceContext,
} from '../../../../packages/ai-gateway-secure-proxy-contracts/src/trace';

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

type ReadJobResult =
  | { job: CallbackQueueJob; trace: TraceContext | undefined }
  | 'invalid_provenance'
  | 'invalid_job';

/** The job a message carries, or why this Worker never sent it. */
function readJob(env: Env, body: unknown): ReadJobResult {
  if (typeof body !== 'object' || body === null) return 'invalid_job';
  const { provenance, ...signed } = body as Record<string, unknown>;
  if (verifyQueueMessage(env, CALLBACK_PROVENANCE_QUEUE, signed, provenance) === 'refused') {
    return 'invalid_provenance';
  }
  // Extract the trace carrier only after verifying the original signed body, and strip it
  // so the job schema and callback payload never observe it.
  const { trace_context: rawTrace, ...jobBody } = signed;
  // `CallbackJobSchema` passes unknown keys through, so only `type` tells the two jobs apart.
  const parsed =
    'type' in jobBody
      ? interactionCallbackJobSchema.safeParse(jobBody)
      : CallbackJobSchema.safeParse(jobBody);
  return parsed.data === undefined
    ? 'invalid_job'
    : { job: parsed.data, trace: parseQueueTraceContext(rawTrace) };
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
  const { job: queuedJob, trace } = job;
  const interaction = 'type' in queuedJob;
  const identity = interaction
    ? {
        cloudAgentSessionId: queuedJob.payload.cloudAgentSessionId,
        questionId: queuedJob.payload.question.id,
      }
    : {
        sessionId: queuedJob.payload.sessionId,
        cloudAgentSessionId: queuedJob.payload.cloudAgentSessionId,
        messageId: queuedJob.payload.messageId,
      };

  const result =
    queuedJob.target.url === PARENT_WORKSPACE_CALLBACK_URL
      ? await deliverParentWorkspaceCallback(env, queuedJob, message.attempts)
      : parseWorkspaceSessionCallbackTarget(queuedJob.target.url) !== null
        ? await deliverWorkspaceSessionCallback(env, queuedJob, message.attempts)
        : interaction
          ? { type: 'failed' as const, error: 'Invalid question callback target' }
          : await deliverCallbackJob(queuedJob.target, queuedJob.payload, message.attempts, {
              env,
              ctx,
              webhookAuth: queuedJob.webhookAuth,
              trace,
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
