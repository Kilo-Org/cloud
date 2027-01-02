import { chatCleanup, chatHandle } from './chat.js';
import { configCollections } from './config.js';
import { routes } from './endpoints.js';
import { sandboxCleanup, sandboxHandle } from './sandbox.js';
import { terminalHandle } from './terminal.js';
import { createTransport, validateInput, within } from './transport.js';
import {
  input,
  wire,
  type ChatListQuery,
  type ClientOptions,
  type CreateSandboxInput,
  type PageQuery,
  type RequestOptions,
  type SandboxPreflightInput,
  type WriteOptions,
} from './types.js';

export type { Sandbox } from './sandbox.js';
export type { Chat } from './chat.js';
export type { Process } from './process.js';
export type { FileContent, Files } from './files.js';
export type {
  ConnectOptions,
  Terminal,
  TerminalClosed,
  TerminalConnection,
  TerminalExit,
  TerminalInput,
} from './terminal.js';
export { SandboxError } from './transport.js';
export {
  SANDBOX_DELETION_STATES,
  SANDBOX_LIVE_PROCESS_STATES,
  SANDBOX_PERSISTENCE_MODES,
  SANDBOX_PROCESS_RECORD_STATES,
  SANDBOX_PROCESS_SIGNALS,
  SANDBOX_REPOSITORY_PLATFORMS,
  SANDBOX_SIZES,
  SANDBOX_STATUSES,
  SANDBOX_WORKSPACE_MODES,
  sandboxRepositorySchema,
  sandboxUpdateSchema,
} from './sandbox-v1-contracts.js';
export { sandboxScopes } from './types.js';
export type * from './types.js';

export function createClient(options: ClientOptions) {
  const transport = createTransport(options);
  return {
    me: (options: RequestOptions = {}) =>
      within(options, op => transport.json(op, routes.me, wire.me)),
    sandboxes: {
      preflight(body: SandboxPreflightInput, options: RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.sandboxPreflight, wire.sandboxPreflight, {
            json: validateInput(input.sandbox, body),
          })
        );
      },
      create(body: CreateSandboxInput = {}, options: WriteOptions = {}) {
        return within(options, async op =>
          sandboxHandle(
            transport,
            await transport.json(op, routes.sandboxCreate, wire.sandbox, {
              json: validateInput(input.sandbox, body),
              idempotencyKey: options.idempotencyKey ?? globalThis.crypto.randomUUID(),
            })
          )
        );
      },
      get(sandboxId: string, options: RequestOptions = {}) {
        return within(options, async op =>
          sandboxHandle(
            transport,
            await transport.json(op, routes.sandbox, wire.sandbox, { params: { sandboxId } })
          )
        );
      },
      terminal(sandboxId: string, terminalId: string) {
        return terminalHandle(transport, sandboxId, terminalId);
      },
      list(options: PageQuery & RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.sandboxes, wire.sandboxPage, {
            query: { cursor: options.cursor, limit: options.limit },
          })
        );
      },
      options: (options: RequestOptions = {}) =>
        within(options, op => transport.json(op, routes.options, wire.options)),
      stop: (sandboxId: string, options?: WriteOptions) =>
        sandboxCleanup(transport, sandboxId).stop(options),
      delete: (sandboxId: string, options?: RequestOptions) =>
        sandboxCleanup(transport, sandboxId).delete(options),
    },
    chats: {
      get(chatId: string, options: RequestOptions = {}) {
        return within(options, async op =>
          chatHandle(
            transport,
            await transport.json(op, routes.chat, wire.chat, { params: { chatId } })
          )
        );
      },
      list(options: ChatListQuery & RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.chats, wire.chats, {
            query: { limit: options.limit },
          })
        );
      },
      interrupt: (chatId: string, options?: RequestOptions) =>
        chatCleanup(transport, chatId).interrupt(options),
      stop: (chatId: string, options?: RequestOptions) =>
        chatCleanup(transport, chatId).stop(options),
      delete: (chatId: string, options?: WriteOptions) =>
        chatCleanup(transport, chatId).delete(options),
      rejectInteraction: (chatId: string, interactionId: string, options?: RequestOptions) =>
        chatCleanup(transport, chatId).rejectInteraction(interactionId, options),
    },
    ...configCollections(transport),
  };
}

export type Client = ReturnType<typeof createClient>;
