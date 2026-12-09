import { routes } from './endpoints.js';
import { SandboxError, within, type Operation, type Transport } from './transport.js';
import { wire, type FileListQuery, type FileWriteQuery, type RequestOptions } from './types.js';

const maxFileBytes = 10 * 1024 * 1024;
export type FileContent = string | Blob | ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>;

function tooLarge(): never {
  throw new SandboxError(
    'Sandbox files can be at most 10 MiB.',
    'PayloadTooLarge',
    'payload_too_large'
  );
}

async function bufferUpload(op: Operation, content: FileContent): Promise<Blob> {
  if (content instanceof ReadableStream) {
    const reader = content.getReader();
    const chunks: ArrayBuffer[] = [];
    let length = 0;
    try {
      for (;;) {
        const part = await op.run(() => reader.read());
        if (part.done) break;
        length += part.value.byteLength;
        if (length > maxFileBytes) tooLarge();
        chunks.push(Uint8Array.from(part.value).buffer);
      }
    } finally {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    return new Blob(chunks);
  }
  if (
    typeof content !== 'string' &&
    !(content instanceof Blob) &&
    content.byteLength > maxFileBytes
  )
    tooLarge();
  const blob =
    content instanceof Blob
      ? content
      : new Blob([content instanceof Uint8Array ? Uint8Array.from(content).buffer : content]);
  if (blob.size > maxFileBytes) tooLarge();
  return blob;
}

export function fileCollection(
  transport: Transport,
  sandboxId: string,
  ready: <T>(op: Operation, action: () => Promise<T>) => Promise<T>
) {
  const params = { sandboxId };
  function read(path: string, options: RequestOptions, format: 'text'): Promise<string>;
  function read(
    path: string,
    options: RequestOptions,
    format: 'bytes'
  ): Promise<Uint8Array<ArrayBuffer>>;
  function read(path: string, options: RequestOptions, format: 'text' | 'bytes') {
    return within(options, async op => {
      const response = await ready(op, () =>
        transport.request(op, routes.fileRead, {
          params,
          query: { path },
          accept: 'application/octet-stream',
        })
      );
      if (format === 'text') return op.run(() => response.text());
      return new Uint8Array(await op.run(() => response.arrayBuffer()));
    });
  }
  return {
    read: (path: string, options: RequestOptions = {}) => read(path, options, 'bytes'),
    readText: (path: string, options: RequestOptions = {}) => read(path, options, 'text'),
    write(path: string, content: FileContent, options: FileWriteQuery & RequestOptions = {}) {
      return within(options, async op => {
        const raw = await bufferUpload(op, content);
        return ready(op, () =>
          transport.json(op, routes.fileWrite, wire.fileWrite, {
            params,
            query: { path, fileMode: options.fileMode, mode: options.mode },
            raw,
          })
        );
      });
    },
    list(path = '/', options: Omit<FileListQuery, 'path'> & RequestOptions = {}) {
      return within(options, op =>
        ready(op, () =>
          transport.json(op, routes.fileList, wire.fileList, {
            params,
            query: { path, cursor: options.cursor, limit: options.limit },
          })
        )
      );
    },
    remove(path: string, options: RequestOptions = {}) {
      return within(options, async op => {
        const response = await ready(op, () =>
          transport.request(op, routes.fileRemove, { params, query: { path } })
        );
        await response.body?.cancel();
      });
    },
  };
}

export type Files = ReturnType<typeof fileCollection>;
