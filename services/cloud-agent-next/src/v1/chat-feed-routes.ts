import { withCallScope } from '@kilocode/worker-utils';
import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import { readChatEvents } from '../sandbox-session/session-rpc.js';
import type { V1Auth } from './auth.js';
import { requireChat, type ChatHandle } from './chats.js';
import {
  chatEventsQuerySchema,
  chatEventsResponseSchema,
  decodeChatCursor,
  encodeChatCursor,
  toolRefSchema,
  turnDigestQuerySchema,
  turnDigestSchema,
} from './chat-feed-schemas.js';
import { invalid, notFound, parseQuery, unauthorized, unavailable, V1Failure } from './errors.js';
import { json, type V1Handler } from './http.js';
import type { V1RouteId } from './scopes.js';

/**
 * Chat reads that never wake compute: the entity-change feed, a turn digest and one tool output.
 * Each request authorizes the chat for its exact owner and tenant again before it reads.
 */

type ChatFeedRouteId = Extract<
  V1RouteId,
  | 'GET /v1/chats/:id/events'
  | 'GET /v1/chats/:id/turns/:messageId/digest'
  | 'GET /v1/chats/:id/tools/:ref'
>;

const NOT_FOUND_MESSAGES = {
  chat_not_found: 'No such chat',
  turn_not_found: 'No such turn',
  tool_not_found: 'No such tool call',
} as const;

/** Worker-side deadline for a chat read, beyond any event long-poll wait. */
const CHAT_READ_TIMEOUT_MS = 5_000;

function requestAborted(): V1Failure {
  return new V1Failure(499, 'request_aborted', 'The request was aborted', { retryable: false });
}

/**
 * A Session DO call that exceeds its Worker-side deadline or fails in transport, such as an
 * eviction mid-wait, is retryable. A request the client already cancelled is not.
 * A long-poll can outlive its credential, so a read that waited checks it again before answering.
 */
async function readSession<T>(
  route: ChatFeedRouteId,
  auth: V1Auth,
  scope: { deadlineAt: number; signal: AbortSignal },
  read: () => Promise<T>,
  waited = false
): Promise<T> {
  let result: T;
  try {
    result = await withCallScope(scope, read);
  } catch (error) {
    if (scope.signal.aborted) throw requestAborted();
    if (error instanceof V1Failure) throw error;
    logControlDiagnostic(
      'cloud_agent_sandbox_v1_chat_read_unavailable',
      { route, error: error instanceof Error ? error.name : typeof error },
      'warn'
    );
    throw unavailable('chat_unavailable', 'The chat could not be read; retry the request', 1);
  }
  if (auth.factory) {
    if (!(await auth.revalidate())) throw unauthorized('Workflow access expired');
  } else if (waited) {
    if (!(await auth.revalidate(undefined, { fresh: false }))) {
      throw unauthorized('Access expired');
    }
  }
  return result;
}

function refused(route: ChatFeedRouteId, reason: keyof typeof NOT_FOUND_MESSAGES): V1Failure {
  logControlDiagnostic('cloud_agent_sandbox_v1_chat_read_refused', { route, reason }, 'warn');
  return notFound(NOT_FOUND_MESSAGES[reason]);
}

async function chatFor(
  route: ChatFeedRouteId,
  c: Parameters<V1Handler>[0],
  auth: V1Auth
): Promise<ChatHandle> {
  try {
    return await requireChat(c.env, auth, c.req.param('id') ?? '');
  } catch (error) {
    if (error instanceof V1Failure && error.status === 404) throw refused(route, 'chat_not_found');
    throw error;
  }
}

export const chatFeedHandlers: Readonly<Record<ChatFeedRouteId, V1Handler>> = {
  'GET /v1/chats/:id/events': async (c, auth) => {
    const route = 'GET /v1/chats/:id/events';
    const query = parseQuery(chatEventsQuerySchema, new URL(c.req.url));
    const cursor = query.cursor === undefined ? null : decodeChatCursor(query.cursor);
    if (query.cursor !== undefined && cursor === null) {
      throw invalid('invalid_cursor', 'The cursor is not a cursor from this feed');
    }
    const chat = await chatFor(route, c, auth);
    const waitMs = query.wait * 1000;
    const result = await readSession(
      route,
      auth,
      { deadlineAt: Date.now() + waitMs + CHAT_READ_TIMEOUT_MS, signal: c.req.raw.signal },
      () => readChatEvents(chat.stub, { cursor, waitMs, limit: query.limit }),
      waitMs > 0
    );
    if (result.type === 'not-found') throw refused(route, 'chat_not_found');
    return json(
      chatEventsResponseSchema.parse({
        items: result.items,
        cursor: encodeChatCursor(result.cursor),
        ...(result.cursorExpired ? { cursorExpired: true } : {}),
        hasMore: result.hasMore,
        chatStatus: result.chatStatus,
      })
    );
  },

  'GET /v1/chats/:id/turns/:messageId/digest': async (c, auth) => {
    const route = 'GET /v1/chats/:id/turns/:messageId/digest';
    const { max } = parseQuery(turnDigestQuerySchema, new URL(c.req.url));
    const messageId = c.req.param('messageId') ?? '';
    const chat = await chatFor(route, c, auth);
    const digest = await readSession(
      route,
      auth,
      { deadlineAt: Date.now() + CHAT_READ_TIMEOUT_MS, signal: c.req.raw.signal },
      async () => await chat.stub.readTurnDigest({ messageId, max })
    );
    if (digest.type === 'not-found') throw refused(route, 'turn_not_found');
    return json(
      turnDigestSchema.parse({ messageId, text: digest.text, truncated: digest.truncated })
    );
  },

  'GET /v1/chats/:id/tools/:ref': async (c, auth) => {
    const route = 'GET /v1/chats/:id/tools/:ref';
    const ref = c.req.param('ref') ?? '';
    const chat = await chatFor(route, c, auth);
    const read = await readSession(
      route,
      auth,
      { deadlineAt: Date.now() + CHAT_READ_TIMEOUT_MS, signal: c.req.raw.signal },
      async () => await chat.stub.readToolRef(ref)
    );
    if (read.kind === 'not_found') throw refused(route, 'tool_not_found');
    return json(
      toolRefSchema.parse({
        content: read.content,
        truncated: read.truncated,
        totalBytes: read.totalBytes,
        ...(read.unavailableReason === undefined
          ? {}
          : { unavailableReason: read.unavailableReason }),
      })
    );
  },
};
