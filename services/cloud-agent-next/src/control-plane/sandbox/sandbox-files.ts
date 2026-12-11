import {
  SANDBOX_FILE_CHUNK_BYTES,
  SANDBOX_FILE_MAX_BYTES,
  type ControlPlaneControlResult,
  type ControlPlaneRequestError,
  type ControlPlaneSandboxFileDataFrame,
  type ControlPlaneSandboxFileOperationFrame,
  type ControlPlaneSandboxFileWriteBeginFrame,
  type ControlPlaneSandboxFileWriteChunkFrame,
  type ControlPlaneSandboxFileWriteEndFrame,
} from '../../shared/control-plane-protocol.js';

/** At most this many file transfers run in one sandbox at a time. */
export const SANDBOX_FILE_MAX_CONCURRENT_TRANSFERS = 4;

/** Bound on decoded bytes held by all in-flight file transfers in this DO. */
export const SANDBOX_FILE_MAX_IN_FLIGHT_BYTES = 16 * 1024 * 1024;

export type SandboxFileEntry = {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number | null;
  mtimeMs: number | null;
};

export type SandboxFileList = {
  entries: SandboxFileEntry[];
  nextCursor: string | null;
};

export type SandboxFileError = {
  code: string;
  message: string;
  retryable: boolean;
};

export type SandboxFileResult<T> = { ok: true; value: T } | { ok: false; error: SandboxFileError };

export type SandboxFileTransferPorts = {
  /** The connection that accepted this upload. */
  send(frame: ControlPlaneSandboxFileWriteChunkFrame): boolean;
  finishWrite?(requestId: string): void;
  request(
    frame:
      | ControlPlaneSandboxFileOperationFrame
      | ControlPlaneSandboxFileWriteBeginFrame
      | ControlPlaneSandboxFileWriteEndFrame,
    timeoutMs: number
  ): Promise<ControlPlaneControlResult>;
};

const LIST_LIMIT_DEFAULT = 200;
const TRANSFER_TIMEOUT_MS = 60_000;

function failure(code: string, message: string, retryable = false): SandboxFileError {
  return { code, message, retryable };
}

function wrapperFailure(
  result: Extract<ControlPlaneControlResult, { ok: false }>
): SandboxFileError {
  return {
    code: result.error.code,
    message: result.error.message,
    retryable: result.error.retryable,
  };
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64 without a runtime global, so the DO bundle needs no extra polyfill. */
function decodeBase64(value: string): Uint8Array {
  const clean = value.replace(/=+$/, '');
  const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let offset = 0;
  for (const character of clean) {
    const index = BASE64_ALPHABET.indexOf(character);
    if (index < 0) throw new Error('Invalid base64');
    buffer = (buffer << 6) | index;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[offset] = (buffer >> bits) & 0xff;
      offset += 1;
    }
  }
  return bytes.subarray(0, offset);
}

function encodeBase64(value: Uint8Array): string {
  let output = '';
  for (let offset = 0; offset < value.byteLength; offset += 3) {
    const first = value[offset] ?? 0;
    const second = value[offset + 1];
    const third = value[offset + 2];
    const triple = (first << 16) | ((second ?? 0) << 8) | (third ?? 0);
    output += BASE64_ALPHABET[(triple >> 18) & 0x3f];
    output += BASE64_ALPHABET[(triple >> 12) & 0x3f];
    output += second === undefined ? '=' : BASE64_ALPHABET[(triple >> 6) & 0x3f];
    output += third === undefined ? '=' : BASE64_ALPHABET[triple & 0x3f];
  }
  return output;
}

function concatChunks(chunks: readonly Uint8Array[], size: number): Uint8Array {
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function parseSize(value: unknown): number | null {
  if (typeof value !== 'object' || value === null) return null;
  const size: unknown = Reflect.get(value, 'size');
  return typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? size : null;
}

function parseList(value: unknown): SandboxFileList | null {
  if (typeof value !== 'object' || value === null) return null;
  const entries: unknown = Reflect.get(value, 'entries');
  const nextCursor: unknown = Reflect.get(value, 'nextCursor');
  if (!Array.isArray(entries)) return null;
  const parsed: SandboxFileEntry[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) return null;
    const name: unknown = Reflect.get(entry, 'name');
    const path: unknown = Reflect.get(entry, 'path');
    const type: unknown = Reflect.get(entry, 'type');
    const size: unknown = Reflect.get(entry, 'size');
    const mtimeMs: unknown = Reflect.get(entry, 'mtimeMs');
    if (typeof name !== 'string' || typeof path !== 'string') return null;
    if (type !== 'file' && type !== 'directory' && type !== 'symlink' && type !== 'other')
      return null;
    parsed.push({
      name,
      path,
      type,
      size: typeof size === 'number' ? size : null,
      mtimeMs: typeof mtimeMs === 'number' ? mtimeMs : null,
    });
  }
  return { entries: parsed, nextCursor: typeof nextCursor === 'string' ? nextCursor : null };
}

/**
 * The Sandbox DO side of the workspace file API. It bounds concurrency and
 * in-flight bytes, chunks writes and assembles reads, and owns the transfer
 * registry so a heavy upload cannot grow DO memory without limit. The wrapper
 * owns path containment and atomic publication; this module never resolves a
 * path itself.
 */
export class SandboxFileTransfers {
  private readonly reads = new Map<string, { chunks: Uint8Array[]; bytes: number }>();
  private readonly readRefusals = new Map<string, ControlPlaneRequestError['code']>();
  private inFlight = new Map<string, number>();

  constructor(private readonly ports: SandboxFileTransferPorts) {}

  get activeTransfers(): number {
    return this.inFlight.size;
  }

  get inFlightBytes(): number {
    let total = 0;
    for (const bytes of this.inFlight.values()) total += bytes;
    return total;
  }

  /** Captures a `sandbox.file.data` frame for the read that requested it. */
  acceptData(frame: ControlPlaneSandboxFileDataFrame): void {
    const pending = this.reads.get(frame.requestId);
    if (pending === undefined) return;
    const bytes = decodeBase64(frame.data);
    // The aggregate budget covers accepted read bytes, not just the initial
    // reservation: four 10 MiB reads must not buffer 40 MiB in the Durable Object.
    if (this.inFlightBytes + bytes.byteLength > SANDBOX_FILE_MAX_IN_FLIGHT_BYTES) {
      this.reads.delete(frame.requestId);
      this.readRefusals.set(frame.requestId, 'busy');
      return;
    }
    this.inFlight.set(
      frame.requestId,
      (this.inFlight.get(frame.requestId) ?? 0) + bytes.byteLength
    );
    pending.chunks.push(bytes);
    pending.bytes += bytes.byteLength;
    if (pending.bytes > SANDBOX_FILE_MAX_BYTES) {
      this.reads.delete(frame.requestId);
      this.readRefusals.set(frame.requestId, 'payload_too_large');
    }
  }

  private reserve(requestId: string, bytes: number): SandboxFileError | null {
    if (this.inFlight.size >= SANDBOX_FILE_MAX_CONCURRENT_TRANSFERS)
      return failure('busy', 'Too many file transfers in progress', true);
    if (this.inFlightBytes + bytes > SANDBOX_FILE_MAX_IN_FLIGHT_BYTES)
      return failure('busy', 'Too many file bytes in flight', true);
    this.inFlight.set(requestId, bytes);
    return null;
  }

  private release(requestId: string): void {
    this.inFlight.delete(requestId);
    this.reads.delete(requestId);
    this.readRefusals.delete(requestId);
  }

  async readFile(path: string): Promise<SandboxFileResult<Uint8Array>> {
    const requestId = crypto.randomUUID();
    const reserved = this.reserve(requestId, SANDBOX_FILE_CHUNK_BYTES);
    if (reserved !== null) return { ok: false, error: reserved };
    this.reads.set(requestId, { chunks: [], bytes: 0 });
    try {
      const result = await this.ports.request(
        { type: 'sandbox.file.op', requestId, op: 'read', path },
        TRANSFER_TIMEOUT_MS
      );
      if (!result.ok) return { ok: false, error: wrapperFailure(result) };
      const size = parseSize(result.result);
      const refused = this.readRefusals.get(requestId);
      if (refused !== undefined)
        return {
          ok: false,
          error:
            refused === 'busy'
              ? failure('busy', 'Too many file bytes in flight', true)
              : failure('payload_too_large', 'Files are at most 10 MiB'),
        };
      const pending = this.reads.get(requestId);
      if (size === null || pending === undefined)
        return { ok: false, error: failure('protocol_error', 'Invalid file read result') };
      const content = concatChunks(pending.chunks, pending.bytes);
      if (content.byteLength !== size)
        return { ok: false, error: failure('protocol_error', 'File read size mismatch') };
      return { ok: true, value: content };
    } finally {
      this.release(requestId);
    }
  }

  async writeFile(
    path: string,
    content: Uint8Array,
    mode?: number,
    fileMode?: ControlPlaneSandboxFileWriteBeginFrame['fileMode']
  ): Promise<SandboxFileResult<{ size: number }>> {
    if (content.byteLength > SANDBOX_FILE_MAX_BYTES)
      return { ok: false, error: failure('payload_too_large', 'Files are at most 10 MiB') };
    const requestId = crypto.randomUUID();
    const reserved = this.reserve(requestId, content.byteLength);
    if (reserved !== null) return { ok: false, error: reserved };
    try {
      const begin = await this.ports.request(
        {
          type: 'sandbox.file.write.begin',
          requestId,
          path,
          size: content.byteLength,
          ...(fileMode === undefined ? {} : { fileMode }),
          ...(mode === undefined ? {} : { mode }),
        },
        TRANSFER_TIMEOUT_MS
      );
      if (!begin.ok) return { ok: false, error: wrapperFailure(begin) };
      let seq = 0;
      for (let offset = 0; offset < content.byteLength; offset += SANDBOX_FILE_CHUNK_BYTES) {
        const chunk = content.subarray(offset, offset + SANDBOX_FILE_CHUNK_BYTES);
        const sent = this.ports.send({
          type: 'sandbox.file.write.chunk',
          requestId,
          seq,
          data: encodeBase64(chunk),
        });
        if (!sent)
          return { ok: false, error: failure('not_ready', 'The sandbox disconnected', true) };
        seq += 1;
      }
      const end = await this.ports.request(
        { type: 'sandbox.file.write.end', requestId },
        TRANSFER_TIMEOUT_MS
      );
      if (!end.ok) return { ok: false, error: wrapperFailure(end) };
      const size = parseSize(end.result);
      return {
        ok: true,
        value: { size: size ?? content.byteLength },
      };
    } finally {
      this.ports.finishWrite?.(requestId);
      this.release(requestId);
    }
  }

  async list(
    path: string,
    cursor?: string,
    limit?: number
  ): Promise<SandboxFileResult<SandboxFileList>> {
    const result = await this.ports.request(
      {
        type: 'sandbox.file.op',
        requestId: crypto.randomUUID(),
        op: 'list',
        path,
        ...(cursor === undefined ? {} : { cursor }),
        limit: Math.min(Math.max(limit ?? LIST_LIMIT_DEFAULT, 1), 1000),
      },
      TRANSFER_TIMEOUT_MS
    );
    if (!result.ok) return { ok: false, error: wrapperFailure(result) };
    const list = parseList(result.result);
    return list === null
      ? { ok: false, error: failure('protocol_error', 'Invalid file list result') }
      : { ok: true, value: list };
  }

  async remove(path: string): Promise<SandboxFileResult<null>> {
    return this.simpleOperation('remove', path);
  }

  async mkdir(path: string): Promise<SandboxFileResult<null>> {
    return this.simpleOperation('mkdir', path);
  }

  async rename(from: string, to: string): Promise<SandboxFileResult<null>> {
    const result = await this.ports.request(
      {
        type: 'sandbox.file.op',
        requestId: crypto.randomUUID(),
        op: 'rename',
        path: from,
        to,
      },
      TRANSFER_TIMEOUT_MS
    );
    return result.ok ? { ok: true, value: null } : { ok: false, error: wrapperFailure(result) };
  }

  private async simpleOperation(
    op: 'remove' | 'mkdir',
    path: string
  ): Promise<SandboxFileResult<null>> {
    const result = await this.ports.request(
      { type: 'sandbox.file.op', requestId: crypto.randomUUID(), op, path },
      TRANSFER_TIMEOUT_MS
    );
    return result.ok ? { ok: true, value: null } : { ok: false, error: wrapperFailure(result) };
  }
}
