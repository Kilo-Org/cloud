import { routes } from './endpoints.js';
import {
  SandboxError,
  readBytes,
  readText,
  within,
  type Operation,
  type Transport,
} from './transport.js';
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

function checkStringSize(value: string): void {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index++;
      } else bytes += 3;
    } else bytes += 3;
    if (bytes > maxFileBytes) tooLarge();
  }
}

async function bufferUpload(
  op: Operation,
  content: FileContent
): Promise<string | Blob | ArrayBuffer | Uint8Array<ArrayBuffer>> {
  if (content instanceof ReadableStream) return readBytes(op, content, maxFileBytes);
  if (typeof content === 'string') {
    checkStringSize(content);
    return content;
  }
  if (content instanceof Blob) {
    if (content.size > maxFileBytes) tooLarge();
    return content;
  }
  if (content.byteLength > maxFileBytes) tooLarge();
  if (content instanceof Uint8Array) {
    if (content.buffer instanceof ArrayBuffer) return content as Uint8Array<ArrayBuffer>;
    return new Uint8Array(content);
  }
  return content;
}

export function readFileBytes(op: Operation, response: Response): Promise<Uint8Array<ArrayBuffer>> {
  return readBytes(op, response.body, maxFileBytes);
}

export function fileCollection(
  transport: Transport,
  sandboxId: string,
  ready: <T>(op: Operation, action: () => Promise<T>) => Promise<T>
) {
  const params = { id: sandboxId };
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
      if (format === 'text') return readText(op, response.body, maxFileBytes);
      return readFileBytes(op, response);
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
        await op.run(() => response.body?.cancel()).catch(() => undefined);
      });
    },
  };
}

export type Files = ReturnType<typeof fileCollection>;
