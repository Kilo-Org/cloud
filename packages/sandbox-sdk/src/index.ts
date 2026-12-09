import { chatHandle } from './chat.js';
import { configCollections } from './config.js';
import { routes } from './endpoints.js';
import { sandboxHandle } from './sandbox.js';
import { createTransport, validateInput, within } from './transport.js';
import {
  input,
  wire,
  type ClientOptions,
  type CreateSandboxInput,
  type PageQuery,
  type RequestOptions,
  type WriteOptions,
} from './types.js';

export type { Sandbox } from './sandbox.js';
export type { Chat } from './chat.js';
export type { Process } from './process.js';
export type { FileContent, Files } from './files.js';
export { SandboxError } from './transport.js';
export { sandboxScopes } from './types.js';
export type * from './types.js';

export function createClient(options: ClientOptions) {
  const transport = createTransport(options);
  return {
    me: (options: RequestOptions = {}) =>
      within(options, op => transport.json(op, routes.me, wire.me)),
    sandboxes: {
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
      list(options: PageQuery & RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.sandboxes, wire.sandboxPage, {
            query: { cursor: options.cursor, limit: options.limit },
          })
        );
      },
      options: (options: RequestOptions = {}) =>
        within(options, op => transport.json(op, routes.options, wire.options)),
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
      list(options: PageQuery & RequestOptions = {}) {
        return within(options, op =>
          transport.json(op, routes.chats, wire.chats, {
            query: { cursor: options.cursor, limit: options.limit },
          })
        );
      },
    },
    ...configCollections(transport),
  };
}

export type Client = ReturnType<typeof createClient>;
