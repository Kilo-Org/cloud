import { routes } from './endpoints.js';
import { sandboxReadiness } from './readiness.js';
import {
  SandboxError,
  invalidResponse,
  pollInterval,
  validateInput,
  within,
  operation,
  type Operation,
  type Transport,
} from './transport.js';
import {
  input,
  wire,
  type ChatInfo,
  type CreateChatInput,
  type DigestQuery,
  type EventsOptions,
  type InteractionReply,
  type MessageOptions,
  type RequestOptions,
  type WaitOptions,
  type WriteOptions,
} from './types.js';

export function chatCleanup(transport: Transport, chatId: string) {
  const params = { id: chatId };
  return {
    interrupt(options: RequestOptions = {}) {
      return within(options, op =>
        transport.json(op, routes.interrupt, wire.action, { params, acceptsDeferred: true })
      );
    },
    stop(options: RequestOptions = {}) {
      return within(options, op =>
        transport.json(op, routes.chatStop, wire.action, { params, acceptsDeferred: true })
      );
    },
    delete(options: WriteOptions = {}) {
      return within(options, op =>
        transport.json(op, routes.chatDelete, wire.chatDeleted, {
          params,
          idempotencyKey: options.idempotencyKey ?? globalThis.crypto.randomUUID(),
          acceptsDeferred: true,
        })
      );
    },
    rejectInteraction: (interactionId: string, options: RequestOptions = {}) =>
      within(options, op =>
        transport.json(op, routes.interactionReject, wire.action, {
          params: { ...params, iid: interactionId },
          json: {},
        })
      ),
  };
}

export function chatHandle(transport: Transport, initial: ChatInfo) {
  const chatId = initial.id;
  const params = { id: chatId };
  const { rejectInteraction, ...cleanup } = chatCleanup(transport, chatId);
  let info = initial;

  return {
    id: chatId,
    get info() {
      return info;
    },
    async refresh(options: RequestOptions = {}) {
      info = await within(options, op => transport.json(op, routes.chat, wire.chat, { params }));
      return info;
    },
    async send(text: string, options: MessageOptions & WriteOptions) {
      const json = validateInput(input.message, { ...options, prompt: text });
      const idempotencyKey = options.idempotencyKey ?? globalThis.crypto.randomUUID();
      const readiness = sandboxReadiness(transport, info.sandboxId);
      return within(options, op =>
        readiness.onReady(op, () =>
          transport.json(op, routes.send, wire.sentTurn, {
            params,
            json,
            idempotencyKey,
          })
        )
      );
    },
    turn(messageId: string, options: RequestOptions = {}) {
      return within(options, op =>
        transport.json(op, routes.turn, wire.turn, {
          params: { ...params, messageId },
        })
      );
    },
    waitTurn(messageId: string, options: WaitOptions = {}) {
      return within(
        options,
        async op => {
          const interval = pollInterval(options.pollIntervalMs);
          for (;;) {
            const turn = await transport.json(op, routes.turn, wire.turn, {
              params: { ...params, messageId },
            });
            if (turn.status !== 'queued' && turn.status !== 'running') return turn;
            await op.sleep(interval);
          }
        },
        360_000
      );
    },
    digest(messageId: string, options: RequestOptions & DigestQuery = {}) {
      return within(options, op =>
        transport.json(op, routes.digest, wire.digest, {
          params: { ...params, messageId },
          query: { max: options.max },
        })
      );
    },
    tool(ref: string, options: RequestOptions = {}) {
      return within(options, op =>
        transport.json(op, routes.tool, wire.tool, { params: { ...params, ref } })
      );
    },
    async *events(options: EventsOptions = {}) {
      const op = operation(options, 360_000);
      let cursor = options.cursor;
      let wait = options.follow ? 25 : 0;
      try {
        for (;;) {
          const page = await transport.json(op, routes.events, wire.events, {
            params,
            query: { cursor, limit: options.limit, wait },
          });
          if (page.cursorExpired) {
            throw new SandboxError(
              'The chat event cursor expired.',
              'Conflict',
              'cursor_expired',
              200,
              false,
              {
                cursor: page.cursor,
              }
            );
          }
          if (page.hasMore && page.cursor === cursor) {
            throw invalidResponse('The chat event cursor did not advance.');
          }
          for (const item of page.items) {
            op.signal.throwIfAborted();
            yield item;
          }
          cursor = page.cursor;
          op.signal.throwIfAborted();
          if (!page.hasMore && (!options.follow || page.chatStatus === 'idle')) return;
          wait = page.hasMore ? 0 : 25;
        }
      } catch (error) {
        if (!op.signal.aborted || error !== op.signal.reason) throw error;
        const deadline = error instanceof SandboxError && error.code === 'deadline_exceeded';
        throw new SandboxError(
          deadline ? error.message : 'The chat event operation was aborted.',
          deadline ? 'Timeout' : 'Aborted',
          deadline ? error.code : 'aborted',
          null,
          false,
          { cursor: cursor ?? null }
        );
      } finally {
        op.dispose();
      }
    },
    ...cleanup,
    interactions: {
      list(options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.interactions, wire.interactions, { params })
        );
      },
      reply(interactionId: string, body: InteractionReply, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.interactionReply, wire.action, {
            params: { ...params, iid: interactionId },
            json: validateInput(input.interactionReply, body),
          })
        );
      },
      reject: rejectInteraction,
    },
  };
}

export type Chat = ReturnType<typeof chatHandle>;

export function chatCollection(
  transport: Transport,
  sandboxId: string,
  ready: <T>(op: Operation, action: () => Promise<T>) => Promise<T>
) {
  const params = { id: sandboxId };
  return {
    async create(body: CreateChatInput, options: WriteOptions = {}) {
      const json = validateInput(input.message, body);
      const idempotencyKey = options.idempotencyKey ?? globalThis.crypto.randomUUID();
      return within(options, async op => {
        const { chat, initialTurn } = await ready(op, () =>
          transport.json(op, routes.chatCreate, wire.chatCreated, {
            params,
            json,
            idempotencyKey,
          })
        );
        return { chat: chatHandle(transport, chat), initialTurn };
      });
    },
    list(options: RequestOptions = {}) {
      return within(options, op =>
        transport.json(op, routes.sandboxChats, wire.workspaceChats, { params })
      );
    },
  };
}
