import type { z } from 'zod';
import type { factoryQuestionReplySchema } from '../control-plane/session/factory-operations.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { Env } from '../types.js';
import { assertBillableBalance, assertWorkspaceEntitled } from './admission.js';
import type { V1Auth } from './auth.js';
import { type ChatHandle, type CreateChatInput, sendMessage } from './chats.js';
import { conflict, notFound, unauthorized, unavailable } from './errors.js';
import { assertFactoryRequestLive, type FactoryGrant } from './factory-workflow.js';
import { json } from './http.js';
import { requestHash } from './idempotency.js';
import {
  factoryQuestionAcceptedSchema,
  rejectInteractionResponseSchema,
  replyInteractionResponseSchema,
  sendMessageResponseSchema,
} from './schemas.js';

type FactoryAuth = V1Auth & { factory: FactoryGrant };

function reusedKey() {
  return conflict(
    'idempotency_key_reused',
    'This Idempotency-Key was used with a different request'
  );
}

async function operation(auth: FactoryAuth, key: string, input: unknown) {
  const [keyHash, intentHash] = await Promise.all([requestHash(key), requestHash(input)]);
  return { grantId: auth.factory.grantId, keyHash, intentHash };
}

export async function sendFactoryMessage(
  env: Env,
  auth: FactoryAuth,
  chat: ChatHandle,
  key: string,
  input: CreateChatInput,
  ctx?: SecretsExecutionContext
): Promise<Response> {
  if (!chat.factorySandbox) throw notFound('No such chat');
  const claim = await chat.stub
    .claimFactoryMessage(await operation(auth, key, ['message', input]))
    .catch(() => {
      throw unavailable(
        'message_delivery_unconfirmed',
        'Check the chat turns or retry with the same key',
        1
      );
    });
  if (claim.type === 'conflict') throw reusedKey();
  if (claim.type === 'not_found') throw notFound('No such chat');
  if (!claim.admitted) {
    await assertWorkspaceEntitled(
      env,
      auth.principal,
      chat.factorySandbox.runtime?.workspace ?? null
    );
    await assertBillableBalance(env, auth.token, auth.principal.orgId);
    await assertFactoryRequestLive(auth);
    await sendMessage(env, auth, chat, { ...input, messageId: claim.messageId }, ctx);
  }
  return json(
    sendMessageResponseSchema.parse({ messageId: claim.messageId, delivery: 'queued' }),
    200,
    claim.admitted ? { 'idempotent-replayed': 'true' } : {}
  );
}

export async function answerFactoryInteraction(
  auth: FactoryAuth,
  chat: ChatHandle,
  key: string,
  reply: z.infer<typeof factoryQuestionReplySchema>
): Promise<Response> {
  if (reply.questionId.length > 128 || !reply.questionId) throw notFound('No such question');
  const result = await chat.stub
    .answerFactoryQuestion({
      operation: await operation(auth, key, ['question', reply]),
      reply,
    })
    .catch(() => 'unavailable' as const);

  switch (result) {
    case 'accepted':
      return json(
        factoryQuestionAcceptedSchema.parse({
          interactionId: reply.questionId,
          status: 'accepted',
        }),
        202,
        {
          'retry-after': '1',
          location: `/v1/chats/${chat.cloudAgentSessionId}/interactions`,
        }
      );
    case 'settled': {
      const settled =
        reply.action === 'answer'
          ? replyInteractionResponseSchema.parse({
              interactionId: reply.questionId,
              status: 'settled',
              replied: true,
            })
          : rejectInteractionResponseSchema.parse({
              interactionId: reply.questionId,
              status: 'settled',
              rejected: true,
            });
      return json(settled);
    }
    case 'conflict':
      throw reusedKey();
    case 'not_found':
      throw notFound('No such question');
    case 'denied':
      throw unauthorized('Workflow access expired');
    case 'stale':
      throw conflict(
        'interaction_stale',
        'The question is no longer awaiting an answer on this turn'
      );
    case 'already_settled':
      throw conflict('interaction_already_settled', 'The question has already been settled');
    case 'in_progress':
      throw conflict('interaction_in_progress', 'Another operation owns the question');
    case 'unavailable':
      throw unavailable(
        'interaction_retry',
        'The answer could not be confirmed; retry with the same key',
        1
      );
  }
}

export async function stopFactoryChat(auth: FactoryAuth, chat: ChatHandle, key: string) {
  const result = await chat.stub
    .stopFactoryMessages(await operation(auth, key, ['stop']))
    .catch(() => {
      throw unavailable('stop_unconfirmed', 'Retry the chat stop with the same key', 1);
    });
  if (result.type === 'not_found') throw notFound('No such chat');
  if (result.type === 'conflict') throw reusedKey();
  return { dropped: result.dropped, interrupted: result.interrupted };
}
