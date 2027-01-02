import { chatCollection } from './chat.js';
import { routes } from './endpoints.js';
import { fileCollection, readFileBytes } from './files.js';
import { execute, processCollection, processHandle } from './process.js';
import { sandboxReadiness } from './readiness.js';
import { terminalCollection } from './terminal.js';
import { pollInterval, validateInput, within, type Transport } from './transport.js';
import {
  input,
  wire,
  type ChangeScope,
  type ExecOptions,
  type PageQuery,
  type PreviewInput,
  type RequestOptions,
  type SandboxInfo,
  type SpawnOptions,
  type UpdateSandboxInput,
  type WaitOptions,
  type WriteOptions,
} from './types.js';

export function sandboxCleanup(transport: Transport, sandboxId: string) {
  const params = { id: sandboxId };
  return {
    stop(options: WriteOptions = {}) {
      return within(options, op =>
        transport.json(op, routes.stop, wire.lifecycle, {
          params,
          idempotencyKey: options.idempotencyKey,
          acceptsDeferred: true,
        })
      );
    },
    delete(options: RequestOptions = {}) {
      return within(options, op =>
        transport.json(op, routes.sandboxDelete, wire.lifecycle, { params, acceptsDeferred: true })
      );
    },
  };
}

export function sandboxHandle(transport: Transport, initial: SandboxInfo) {
  const sandboxId = initial.id;
  const params = { id: sandboxId };
  let info = initial;

  const readiness = sandboxReadiness(transport, sandboxId, current => {
    info = current;
  });
  const ready = readiness.onReady;
  const processes = processCollection(transport, sandboxId, ready);
  return {
    id: sandboxId,
    get info() {
      return info;
    },
    refresh: (options: RequestOptions = {}) => within(options, op => readiness.refresh(op)),
    async update(body: UpdateSandboxInput, options: RequestOptions = {}) {
      info = await within(options, op =>
        transport.json(op, routes.sandboxUpdate, wire.sandbox, {
          params,
          json: validateInput(input.sandboxUpdate, body),
        })
      );
      return info;
    },
    start: (options: RequestOptions = {}) => within(options, op => readiness.start(op)),
    waitReady(options: WaitOptions = {}) {
      return within(options, op =>
        readiness.wait(op, pollInterval(options.pollIntervalMs), 'wake-if-stopped')
      );
    },
    ...sandboxCleanup(transport, sandboxId),
    preview(port: number, options: PreviewInput & RequestOptions = {}) {
      return within(options, op =>
        transport.json(op, routes.preview, wire.preview, {
          params,
          json: validateInput(input.preview, { ...options, port }),
        })
      );
    },
    changes(options: RequestOptions = {}) {
      return within(options, op => transport.json(op, routes.changes, wire.changes, { params }));
    },
    changeFile(
      path: string,
      revision: number,
      options: RequestOptions & { scope?: ChangeScope } = {}
    ) {
      return within(options, async op => {
        const response = await transport.request(op, routes.changeFile, {
          params,
          query: { path, revision, scope: options.scope },
          accept: 'application/octet-stream',
        });
        return readFileBytes(op, response);
      });
    },
    audit(options: PageQuery & RequestOptions = {}) {
      return within(options, op =>
        transport.json(op, routes.audit, wire.audit, {
          params,
          query: { cursor: options.cursor, limit: options.limit },
        })
      );
    },
    files: fileCollection(transport, sandboxId, ready),
    processes,
    exec: (argv: string[], options: ExecOptions = {}) =>
      execute(transport, sandboxId, argv, options, ready),
    async spawn(argv: string[], options: SpawnOptions = {}) {
      const { pid } = await processes.create({ ...options, argv }, options);
      return processHandle(transport, sandboxId, processes, pid);
    },
    chats: chatCollection(transport, sandboxId, ready),
    terminals: terminalCollection(transport, sandboxId, ready),
  };
}

export type Sandbox = ReturnType<typeof sandboxHandle>;
