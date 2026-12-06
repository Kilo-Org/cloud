/**
 * Route handler factories for shared message/reaction/typing operations.
 *
 * Both the human-facing routes (JWT auth, /v1/ prefix) and the bot-facing
 * routes (gateway-token auth, /bot/v1/sandboxes/:sandboxId/ prefix) share
 * identical business logic. The factories here capture the boilerplate:
 * JSON parsing, Zod validation, callerId extraction, and result → HTTP mapping.
 */

import type { Context } from 'hono';
import { type ZodSchema } from 'zod';
import type { AuthContext } from '../auth';
import { withDORetry } from '@kilocode/worker-utils';
import type {
  ConversationDO,
  GetAttachmentForReadResult,
  InitAttachmentResult,
} from '../do/conversation-do';
import { createBotConversationFor, renameConversationFor } from '../services/conversations';
import type { DeferCtx } from '../services/messages';
import {
  createMessageFor,
  deleteMessageFor,
  editMessageFor,
  executeActionFor,
} from '../services/messages';
import { addReactionFor, removeReactionFor } from '../services/reactions';
import { notifyMessageDeliveryFailed } from '../webhook/deliver';
import { getConversationContext, pushEventToHumanMembers } from '../services/event-push';
import { setTypingFor, stopTypingFor } from '../services/typing';
import { resolveUserDisplayInfo, type UserDisplayInfo } from '../services/user-lookup';
import contentDisposition from 'content-disposition';
import { mintGetUrl, mintPutUrl } from '../util/presigner';
import { readKiloChatSecrets } from '../secrets';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import { honoExecutionCtx } from '@kilocode/worker-utils/sts-sender';
import type {
  CreateMessageResponse,
  EditMessageResponse,
  OkResponse,
  AddReactionResponse,
  RemoveReactionResponse,
  MessageListResponse,
  BotGetMembersResponse,
  BotListConversationsResponse,
  CreateConversationResponse,
  ExecuteActionResponse,
} from '@kilocode/kilo-chat';
import {
  ulidSchema,
  sandboxIdSchema,
  attachmentGetUrlRequestSchema,
  attachmentInitRequestSchema,
  createMessageRequestSchema,
  createBotConversationRequestSchema,
  editMessageRequestSchema,
  executeActionRequestSchema,
  listMessagesQuerySchema,
  cursorPaginationQuerySchema,
  reactionRequestBodySchema,
  renameConversationRequestSchema,
  deleteMessageQuerySchema,
  messageDeliveryFailedRequestSchema,
  actionDeliveryFailedRequestSchema,
  actionGroupIdSchema,
  decodeConversationCursor,
} from '@kilocode/kilo-chat';

type HonoCtx = Context<{ Bindings: Env; Variables: AuthContext }>;

// ─── helpers ────────────────────────────────────────────────────────────────

async function parseBody<T>(c: HonoCtx, schema: ZodSchema<T>) {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { ok: false as const, response: c.json({ error: 'Invalid JSON' }, 400) };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false as const,
      response: c.json({ error: 'Invalid request', issues: parsed.error.issues }, 400),
    };
  }
  return { ok: true as const, data: parsed.data };
}

function parseMessageId(c: HonoCtx) {
  const result = ulidSchema.safeParse(c.req.param('messageId'));
  if (!result.success) {
    return { ok: false as const, response: c.json({ error: 'Invalid message ID' }, 400) };
  }
  return { ok: true as const, data: result.data };
}

function parseConversationId(c: HonoCtx) {
  const result = ulidSchema.safeParse(c.req.param('conversationId'));
  if (!result.success) {
    return { ok: false as const, response: c.json({ error: 'Invalid conversation ID' }, 400) };
  }
  return { ok: true as const, data: result.data };
}

function parseSandboxId(c: HonoCtx) {
  const result = sandboxIdSchema.safeParse(c.req.param('sandboxId'));
  if (!result.success) {
    return { ok: false as const, response: c.json({ error: 'Invalid sandboxId' }, 400) };
  }
  return { ok: true as const, data: result.data };
}

const R2_RETRY_AFTER_SECONDS = 5;

/**
 * The R2 media credentials of one attachment request. A bundle STS could not serve is an outage
 * to retry; a name the bundle does not hold stays the caller's plain 503, and every other
 * failure propagates unchanged.
 */
async function readR2Credentials(c: HonoCtx) {
  try {
    const credentials = await readKiloChatSecrets(
      c.env,
      ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'],
      honoExecutionCtx(c)
    );
    const accessKeyId = credentials.R2_ACCESS_KEY_ID;
    const secretAccessKey = credentials.R2_SECRET_ACCESS_KEY;
    if (!accessKeyId || !secretAccessKey) {
      return {
        ok: false as const,
        response: c.json({ error: 'R2 credentials unavailable' }, 503),
      };
    }
    return { ok: true as const, accessKeyId, secretAccessKey };
  } catch (error) {
    if (!(error instanceof SecretUnavailableError && error.retryable)) throw error;
    return {
      ok: false as const,
      response: c.json({ error: 'R2 credentials temporarily unavailable' }, 503, {
        'cache-control': 'no-store',
        'retry-after': String(R2_RETRY_AFTER_SECONDS),
      }),
    };
  }
}

/**
 * Verifies the authenticated caller is a member of the given conversation.
 * Used by bot-facing routes that would otherwise accept any valid gateway
 * token regardless of whether the conversation belongs to that sandbox.
 */
async function assertCallerIsMember(c: HonoCtx, conversationId: string, callerId: string) {
  const info = await withDORetry(
    () => c.env.CONVERSATION_DO.get(c.env.CONVERSATION_DO.idFromName(conversationId)),
    stub => stub.getInfo(),
    'ConversationDO.getInfo'
  );
  if (!info || !info.members.some(m => m.id === callerId)) {
    return { ok: false as const, response: c.json({ error: 'Forbidden' }, 403) };
  }
  return { ok: true as const };
}

export function makeSchedule(c: HonoCtx): DeferCtx {
  return { waitUntil: p => c.executionCtx.waitUntil(p) };
}

// ─── createMessage ──────────────────────────────────────────────────────────

export async function handleCreateMessage(c: HonoCtx) {
  const body = await parseBody(c, createMessageRequestSchema);
  if (!body.ok) return body.response;

  const callerId = c.get('callerId');
  const result = await createMessageFor(c.env, callerId, body.data, makeSchedule(c));
  if (!result.ok) {
    if (result.code === 'forbidden') return c.json({ error: result.error }, 403);
    if (result.code === 'invalid') return c.json({ error: result.error }, 400);
    if (result.code === 'conflict') return c.json({ error: result.error }, 409);
    return c.json({ error: result.error }, 500);
  }
  return c.json(
    {
      messageId: result.messageId,
      clientId: result.clientId,
      message: result.message,
    } satisfies CreateMessageResponse,
    201
  );
}

// ─── editMessage ────────────────────────────────────────────────────────────

export async function handleEditMessage(c: HonoCtx) {
  const msgId = parseMessageId(c);
  if (!msgId.ok) return msgId.response;

  const body = await parseBody(c, editMessageRequestSchema);
  if (!body.ok) return body.response;

  const callerId = c.get('callerId');
  const result = await editMessageFor(
    c.env,
    callerId,
    {
      ...body.data,
      messageId: msgId.data,
    },
    makeSchedule(c)
  );
  if (!result.ok) {
    if (result.code === 'forbidden') return c.json({ error: result.error }, 403);
    if (result.code === 'not_found') return c.json({ error: result.error }, 404);
    if (result.code === 'conflict') return c.json({ error: result.error }, 409);
    return c.json({ error: result.error }, 500);
  }
  if (result.stale) {
    return c.json({ error: 'Edit conflict', messageId: result.messageId }, 409);
  }
  return c.json({ messageId: result.messageId } satisfies EditMessageResponse);
}

// ─── deleteMessage ──────────────────────────────────────────────────────────

export async function handleDeleteMessage(c: HonoCtx) {
  const msgId = parseMessageId(c);
  if (!msgId.ok) return msgId.response;

  const query = deleteMessageQuerySchema.safeParse({
    conversationId: c.req.query('conversationId'),
  });
  if (!query.success) {
    return c.json({ error: 'Invalid or missing conversationId query parameter' }, 400);
  }

  const callerId = c.get('callerId');
  const result = await deleteMessageFor(
    c.env,
    callerId,
    {
      conversationId: query.data.conversationId,
      messageId: msgId.data,
    },
    makeSchedule(c)
  );
  if (!result.ok) {
    if (result.code === 'forbidden') return c.json({ error: result.error }, 403);
    if (result.code === 'not_found') return c.json({ error: result.error }, 404);
    return c.json({ error: result.error }, 500);
  }
  return c.json({ ok: true } satisfies OkResponse);
}

// ─── executeAction ──────────────────────────────────────────────────────────

export async function handleExecuteAction(c: HonoCtx) {
  const convId = parseConversationId(c);
  if (!convId.ok) return convId.response;

  const msgId = parseMessageId(c);
  if (!msgId.ok) return msgId.response;

  const body = await parseBody(c, executeActionRequestSchema);
  if (!body.ok) return body.response;

  const callerId = c.get('callerId');
  const result = await executeActionFor(
    c.env,
    callerId,
    {
      conversationId: convId.data,
      messageId: msgId.data,
      groupId: body.data.groupId,
      value: body.data.value,
    },
    makeSchedule(c)
  );

  if (!result.ok) {
    if (result.code === 'forbidden') return c.json({ error: result.error }, 403);
    if (result.code === 'not_found') return c.json({ error: result.error }, 404);
    if (result.code === 'already_resolved') return c.json({ error: result.error }, 409);
    if (result.code === 'invalid_value') return c.json({ error: result.error }, 400);
    return c.json({ error: result.error }, 500);
  }

  return c.json(result satisfies ExecuteActionResponse);
}

// ─── redeliverMessage ───────────────────────────────────────────────────────

export async function handleRedeliverMessage(c: HonoCtx) {
  const convId = parseConversationId(c);
  if (!convId.ok) return convId.response;
  const msgId = parseMessageId(c);
  if (!msgId.ok) return msgId.response;

  const callerId = c.get('callerId');
  const convStub = c.env.CONVERSATION_DO.get(c.env.CONVERSATION_DO.idFromName(convId.data));
  const result = await convStub.redeliverMessage({ messageId: msgId.data, senderId: callerId });
  if (!result.ok) {
    if (result.code === 'forbidden') return c.json({ error: result.error }, 403);
    if (result.code === 'conflict') return c.json({ error: result.error }, 409);
    return c.json({ error: result.error }, 404);
  }

  // The DO publishes message.redelivered itself, ordered before the delivery
  // attempt is enqueued, so a fresh delivery failure can never be clobbered
  // by a delayed clear event.
  return c.json({ ok: true } satisfies OkResponse);
}

// ─── messageDeliveryFailed (bot-reported) ───────────────────────────────────

export async function handleMessageDeliveryFailed(c: HonoCtx) {
  const convId = parseConversationId(c);
  if (!convId.ok) return convId.response;
  const msgId = parseMessageId(c);
  if (!msgId.ok) return msgId.response;

  const callerId = c.get('callerId');
  const membership = await assertCallerIsMember(c, convId.data, callerId);
  if (!membership.ok) return membership.response;

  // Existing clients may omit this diagnostic body; validate it when supplied.
  let body: unknown = {};
  const rawBody = await c.req.text();
  if (rawBody.length > 0) {
    try {
      body = JSON.parse(rawBody);
    } catch {
      return c.json({ error: 'Invalid JSON' }, 400);
    }
  }
  const parsed = messageDeliveryFailedRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request', issues: parsed.error.issues }, 400);
  }

  const result = await notifyMessageDeliveryFailed(c.env, {
    conversationId: convId.data,
    messageId: msgId.data,
  });
  if (!result.ok) {
    return c.json({ error: result.error }, 404);
  }
  return c.json({ ok: true } satisfies OkResponse);
}

// ─── actionDeliveryFailed (bot-reported) ────────────────────────────────────

export async function handleActionDeliveryFailed(c: HonoCtx) {
  const convId = parseConversationId(c);
  if (!convId.ok) return convId.response;

  const groupId = actionGroupIdSchema.safeParse(c.req.param('groupId'));
  if (!groupId.success) {
    return c.json({ error: 'Invalid groupId' }, 400);
  }

  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON' }, 400);
  }
  const parsed = actionDeliveryFailedRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request', issues: parsed.error.issues }, 400);
  }

  const callerId = c.get('callerId');
  const membership = await assertCallerIsMember(c, convId.data, callerId);
  if (!membership.ok) return membership.response;

  const { messageId } = parsed.data;
  const convStub = c.env.CONVERSATION_DO.get(c.env.CONVERSATION_DO.idFromName(convId.data));
  const result = await convStub.revertActionResolution({ messageId, groupId: groupId.data });
  if (!result.ok) {
    return c.json({ error: result.error }, 404);
  }
  if (!result.reverted) {
    return c.json({ ok: true } satisfies OkResponse);
  }

  const ctx = await getConversationContext(c.env, convId.data);
  if (ctx?.sandboxId) {
    await pushEventToHumanMembers(
      c.env,
      convId.data,
      ctx.sandboxId,
      ctx.humanMemberIds,
      'action.delivery_failed',
      { conversationId: convId.data, messageId, groupId: groupId.data }
    );
  }
  return c.json({ ok: true } satisfies OkResponse);
}

// ─── addReaction ─────────────────────────────────────────────────────────────

export async function handleAddReaction(c: HonoCtx) {
  const msgId = parseMessageId(c);
  if (!msgId.ok) return msgId.response;

  const body = await parseBody(c, reactionRequestBodySchema);
  if (!body.ok) return body.response;

  const callerId = c.get('callerId');
  const result = await addReactionFor(
    c.env,
    callerId,
    {
      conversationId: body.data.conversationId,
      messageId: msgId.data,
      emoji: body.data.emoji,
    },
    makeSchedule(c)
  );
  if (!result.ok) {
    if (result.code === 'forbidden') return c.json({ error: result.error }, 403);
    if (result.code === 'not_found') return c.json({ error: result.error }, 404);
    return c.json({ error: result.error }, 500);
  }
  return c.json({ id: result.id } satisfies AddReactionResponse, result.added ? 201 : 200);
}

// ─── removeReaction ──────────────────────────────────────────────────────────

export async function handleRemoveReaction(c: HonoCtx) {
  const msgId = parseMessageId(c);
  if (!msgId.ok) return msgId.response;

  const parsed = reactionRequestBodySchema.safeParse({
    conversationId: c.req.query('conversationId'),
    emoji: c.req.query('emoji'),
  });
  if (!parsed.success) {
    return c.json({ error: 'Invalid request', issues: parsed.error.issues }, 400);
  }

  const callerId = c.get('callerId');
  const result = await removeReactionFor(
    c.env,
    callerId,
    {
      conversationId: parsed.data.conversationId,
      messageId: msgId.data,
      emoji: parsed.data.emoji,
    },
    makeSchedule(c)
  );
  if (!result.ok) {
    if (result.code === 'forbidden') return c.json({ error: result.error }, 403);
    if (result.code === 'not_found') return c.json({ error: result.error }, 404);
    return c.json({ error: result.error }, 500);
  }
  const response = result.removed
    ? ({ removed: true, id: result.removed_id } satisfies RemoveReactionResponse)
    : ({ removed: false, id: result.id } satisfies RemoveReactionResponse);
  return c.json(response, 200);
}

// ─── listMessages ────────────────────────────────────────────────────────────

export async function handleListMessages(c: HonoCtx) {
  const convId = parseConversationId(c);
  if (!convId.ok) return convId.response;

  const query = listMessagesQuerySchema.safeParse({
    limit: c.req.query('limit'),
    before: c.req.query('before'),
  });
  if (!query.success) {
    return c.json({ error: 'Invalid query parameters', issues: query.error.issues }, 400);
  }

  const callerId = c.get('callerId');

  // Single RPC: membership check + message fetch combined.
  const result = await withDORetry(
    () => c.env.CONVERSATION_DO.get(c.env.CONVERSATION_DO.idFromName(convId.data)),
    stub =>
      stub.listMessagesIfMember(callerId, {
        limit: query.data.limit,
        before: query.data.before,
      }),
    'ConversationDO.listMessagesIfMember'
  );

  if (result === null) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  return c.json(result satisfies MessageListResponse);
}

// ─── getMembers ──────────────────────────────────────────────────────────────

export async function handleGetMembers(c: HonoCtx) {
  const convId = parseConversationId(c);
  if (!convId.ok) return convId.response;

  const callerId = c.get('callerId');

  const info = await withDORetry(
    () => c.env.CONVERSATION_DO.get(c.env.CONVERSATION_DO.idFromName(convId.data)),
    stub => stub.getInfo(),
    'ConversationDO.getInfo'
  );
  if (!info || !info.members.some(m => m.id === callerId)) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  const userIds = info.members.filter(m => m.kind === 'user').map(m => m.id);
  const displayInfo =
    userIds.length > 0
      ? await resolveUserDisplayInfo(c.env.HYPERDRIVE.connectionString, userIds)
      : new Map<string, UserDisplayInfo>();

  const enrichedMembers = info.members.map(m => ({
    ...m,
    displayName: displayInfo.get(m.id)?.displayName ?? null,
    avatarUrl: displayInfo.get(m.id)?.avatarUrl ?? null,
  }));

  return c.json({ members: enrichedMembers } satisfies BotGetMembersResponse);
}

// ─── setTyping ───────────────────────────────────────────────────────────────

export async function handleSetTyping(c: HonoCtx) {
  const convId = parseConversationId(c);
  if (!convId.ok) return convId.response;

  const callerId = c.get('callerId');
  const result = await setTypingFor(c.env, callerId, { conversationId: convId.data });
  if (!result.ok) {
    return c.json({ error: result.error }, 403);
  }
  return c.json({ ok: true } satisfies OkResponse);
}

export async function handleStopTyping(c: HonoCtx) {
  const convId = parseConversationId(c);
  if (!convId.ok) return convId.response;

  const callerId = c.get('callerId');
  const result = await stopTypingFor(c.env, callerId, { conversationId: convId.data });
  if (!result.ok) {
    return c.json({ error: result.error }, 403);
  }
  return c.json({ ok: true } satisfies OkResponse);
}

// ─── listBotConversations ────────────────────────────────────────────────────

export async function handleListBotConversations(c: HonoCtx) {
  const sbx = parseSandboxId(c);
  if (!sbx.ok) return sbx.response;
  const sandboxId = sbx.data;

  const query = cursorPaginationQuerySchema.safeParse({
    limit: c.req.query('limit'),
    cursor: c.req.query('cursor'),
  });
  if (!query.success) {
    return c.json({ error: 'Invalid query parameters', issues: query.error.issues }, 400);
  }

  const botCallerId = `bot:kiloclaw:${sandboxId}`;
  const { limit, cursor: cursorRaw } = query.data;
  const cursor = cursorRaw ? decodeConversationCursor(cursorRaw) : null;
  if (cursorRaw && !cursor) {
    return c.json({ error: 'Invalid cursor' }, 400);
  }

  const { conversations, hasMore, nextCursor } = await withDORetry(
    () => c.env.MEMBERSHIP_DO.get(c.env.MEMBERSHIP_DO.idFromName(botCallerId)),
    stub => stub.listConversations({ sandboxId, limit, cursor }),
    'MembershipDO.listConversations'
  );

  // Step 1: Fetch info for all conversations in parallel
  const conversationsWithInfo = await Promise.all(
    conversations.map(async conv => {
      const info = await withDORetry(
        () => c.env.CONVERSATION_DO.get(c.env.CONVERSATION_DO.idFromName(conv.conversationId)),
        stub => stub.getInfo(),
        'ConversationDO.getInfo'
      );
      return { conv, members: info?.members ?? [] };
    })
  );

  // Step 2: Batch-resolve all user display info
  const allUserIds = [
    ...new Set(
      conversationsWithInfo.flatMap(({ members }) =>
        members.filter(m => m.kind === 'user').map(m => m.id)
      )
    ),
  ];
  const displayInfo =
    allUserIds.length > 0
      ? await resolveUserDisplayInfo(c.env.HYPERDRIVE.connectionString, allUserIds)
      : new Map<string, UserDisplayInfo>();

  // Step 3: Build enriched response
  const enriched = conversationsWithInfo.map(({ conv, members }) => ({
    conversationId: conv.conversationId,
    title: conv.title,
    lastActivityAt: conv.lastActivityAt,
    members: members.map(m => ({
      ...m,
      displayName: displayInfo.get(m.id)?.displayName ?? null,
      avatarUrl: displayInfo.get(m.id)?.avatarUrl ?? null,
    })),
  }));

  return c.json({
    conversations: enriched,
    hasMore,
    nextCursor,
  } satisfies BotListConversationsResponse);
}

// ─── createBotConversation ──────────────────────────────────────────────────

export async function handleCreateBotConversation(c: HonoCtx) {
  const sbx = parseSandboxId(c);
  if (!sbx.ok) return sbx.response;
  const sandboxId = sbx.data;

  const body = await parseBody(c, createBotConversationRequestSchema);
  if (!body.ok) return body.response;

  const result = await createBotConversationFor(c.env, {
    sandboxId,
    title: body.data.title,
    additionalMembers: body.data.additionalMembers,
  });

  if (!result.ok) {
    if (result.code === 'not_found') return c.json({ error: result.error }, 404);
    if (result.code === 'invalid_members') {
      return c.json({ error: result.error, invalidMembers: result.invalidMembers }, 400);
    }
    return c.json({ error: result.error }, 500);
  }

  return c.json(
    {
      conversationId: result.conversationId,
      conversation: result.conversation,
    } satisfies CreateConversationResponse,
    201
  );
}

// ─── attachmentInit ─────────────────────────────────────────────────────────

export async function handleAttachmentInit(c: HonoCtx) {
  const body = await parseBody(c, attachmentInitRequestSchema);
  if (!body.ok) return body.response;

  const callerId = c.get('callerId');
  const { conversationId, mimeType, size, filename, idempotencyKey } = body.data;

  const init = await withDORetry<DurableObjectStub<ConversationDO>, InitAttachmentResult>(
    () => c.env.CONVERSATION_DO.get(c.env.CONVERSATION_DO.idFromName(conversationId)),
    stub => stub.initAttachment({ uploaderId: callerId, mimeType, size, filename, idempotencyKey }),
    'ConversationDO.initAttachment'
  );
  if (!init.ok) {
    if (init.code === 'forbidden') return c.json({ error: init.error }, 403);
    return c.json({ error: init.error }, 400);
  }

  const r2 = await readR2Credentials(c);
  if (!r2.ok) return r2.response;
  const { accessKeyId, secretAccessKey } = r2;

  const { url, headers } = await mintPutUrl({
    accountId: c.env.R2_ACCOUNT_ID,
    bucket: c.env.R2_BUCKET_NAME,
    accessKeyId,
    secretAccessKey,
    key: init.r2Key,
    contentType: mimeType,
    contentLength: size,
    expiresSeconds: PUT_URL_TTL_SECONDS,
  });

  return c.json({
    attachmentId: init.attachmentId,
    putUrl: url,
    putHeaders: headers,
    putUrlExpiresAt: Math.floor(Date.now() / 1000) + PUT_URL_TTL_SECONDS,
  });
}

// ─── attachmentGetUrl ───────────────────────────────────────────────────────

const PUT_URL_TTL_SECONDS = 900;
const GET_URL_TTL_SECONDS = 3600;

export async function handleAttachmentGetUrl(c: HonoCtx) {
  const conversationIdRaw = c.req.query('conversationId');
  const request = attachmentGetUrlRequestSchema.safeParse({
    attachmentId: c.req.param('id'),
    conversationId: conversationIdRaw,
  });
  if (!request.success) {
    const firstPath = request.error.issues[0]?.path[0];
    if (firstPath === 'attachmentId') {
      return c.json({ error: 'Invalid attachment ID' }, 400);
    }
    if (!conversationIdRaw) {
      return c.json({ error: 'Missing conversationId query parameter' }, 400);
    }
    return c.json({ error: 'Invalid conversationId' }, 400);
  }
  const { attachmentId, conversationId } = request.data;

  const callerId = c.get('callerId');

  const lookup = await withDORetry<DurableObjectStub<ConversationDO>, GetAttachmentForReadResult>(
    () => c.env.CONVERSATION_DO.get(c.env.CONVERSATION_DO.idFromName(conversationId)),
    stub => stub.getAttachmentForRead({ requesterId: callerId, attachmentId }),
    'ConversationDO.getAttachmentForRead'
  );
  if (!lookup.ok) {
    return c.json({ error: lookup.error }, 403);
  }
  const row = lookup.row;
  if (!row) {
    return c.json({ error: 'Attachment not found' }, 404);
  }

  const r2 = await readR2Credentials(c);
  if (!r2.ok) return r2.response;
  const { accessKeyId, secretAccessKey } = r2;

  const responseContentDisposition = row.mimeType.startsWith('image/')
    ? undefined
    : contentDisposition(row.filename, { type: 'attachment' });

  const { url } = await mintGetUrl({
    accountId: c.env.R2_ACCOUNT_ID,
    bucket: c.env.R2_BUCKET_NAME,
    accessKeyId,
    secretAccessKey,
    key: row.r2Key,
    expiresSeconds: GET_URL_TTL_SECONDS,
    responseContentDisposition,
  });

  return c.json({
    url,
    mimeType: row.mimeType,
    size: row.size,
    filename: row.filename,
    expiresAt: Math.floor(Date.now() / 1000) + GET_URL_TTL_SECONDS,
  });
}

// ─── renameConversation ─────────────────────────────────────────────────────

export async function handleRenameConversation(c: HonoCtx) {
  const convId = parseConversationId(c);
  if (!convId.ok) return convId.response;

  const body = await parseBody(c, renameConversationRequestSchema);
  if (!body.ok) return body.response;

  const callerId = c.get('callerId');
  const result = await renameConversationFor(
    c.env,
    callerId,
    {
      conversationId: convId.data,
      title: body.data.title,
    },
    makeSchedule(c)
  );
  if (!result.ok) {
    return c.json({ error: result.error }, 403);
  }

  return c.json({ ok: true } satisfies OkResponse);
}
