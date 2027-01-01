import { Buffer } from 'node:buffer';
import {
  SANDBOX_FILE_CHUNK_BYTES,
  SANDBOX_FILE_MAX_BYTES,
  type ControlPlaneControlResult,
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

/** Bound on chunks accepted for one read transfer. */
export const SANDBOX_FILE_MAX_CHUNKS = Math.ceil(SANDBOX_FILE_MAX_BYTES / SANDBOX_FILE_CHUNK_BYTES);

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
  /** Admits one upload once before its synchronous chunk batch. */
  admitWrite?(requestId: string): boolean;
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

const BASE64_VALIDATION_PATTERN = /^[A-Za-z0-9+/]*=*$/;

function decodeBase64(value: string): Uint8Array {
  if (!BASE64_VALIDATION_PATTERN.test(value)) throw new Error('Invalid base64');
  return Buffer.from(value, 'base64');
}

function encodeBase64(value: Uint8Array): string {
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64');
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

type TransferRefusal =
  | 'busy'
  | 'payload_too_large'
  | 'invalid_sequence'
  | 'too_many_chunks'
  | 'empty_chunk';

type ReadTransferRecord = {
  kind: 'read';
  chargedBytes: number;
  chunks: Uint8Array[];
  bytes: number;
  nextSeq: number;
  refusal?: TransferRefusal;
};

type WriteTransferRecord = {
  kind: 'write';
  chargedBytes: number;
};

type TransferRecord = ReadTransferRecord | WriteTransferRecord;

function refusalFailure(refusal: TransferRefusal): SandboxFileError {
  switch (refusal) {
    case 'busy':
      return failure('busy', 'Too many file bytes in flight', true);
    case 'payload_too_large':
      return failure('payload_too_large', 'Files are at most 10 MiB');
    case 'invalid_sequence':
      return failure('protocol_error', 'File read chunk sequence is out of order');
    case 'too_many_chunks':
      return failure('protocol_error', 'File read exceeded the maximum chunk count');
    case 'empty_chunk':
      return failure('protocol_error', 'File read contained an empty chunk');
  }
}

/**
 * The Sandbox DO side of the workspace file API. It bounds concurrency and
 * in-flight bytes, chunks writes and assembles reads, and owns the transfer
 * registry so a heavy upload cannot grow DO memory without limit. The wrapper
 * owns path containment and atomic publication; this module never resolves a
 * path itself.
 */
export class SandboxFileTransfers {
  private readonly transfers = new Map<string, TransferRecord>();

  constructor(private readonly ports: SandboxFileTransferPorts) {}

  private isActive(record: TransferRecord): boolean {
    return record.kind !== 'read' || record.refusal === undefined;
  }

  get activeTransfers(): number {
    let count = 0;
    for (const record of this.transfers.values()) if (this.isActive(record)) count += 1;
    return count;
  }

  get inFlightBytes(): number {
    let total = 0;
    for (const record of this.transfers.values()) total += record.chargedBytes;
    return total;
  }

  private refuseRead(record: ReadTransferRecord, refusal: TransferRefusal): void {
    // Release the retained chunks, byte budget, and concurrency slot right away
    // while keeping the refusal observable to the pending readFile call.
    record.chunks = [];
    record.bytes = 0;
    record.chargedBytes = 0;
    record.refusal = refusal;
  }

  /** Captures a `sandbox.file.data` frame for the read that requested it. */
  acceptData(frame: ControlPlaneSandboxFileDataFrame): void {
    const record = this.transfers.get(frame.requestId);
    if (record === undefined || record.kind !== 'read') return;
    if (record.refusal !== undefined) return;
    if (frame.seq !== record.nextSeq) {
      this.refuseRead(record, 'invalid_sequence');
      return;
    }
    if (record.chunks.length >= SANDBOX_FILE_MAX_CHUNKS) {
      this.refuseRead(record, 'too_many_chunks');
      return;
    }
    const bytes = decodeBase64(frame.data);
    if (bytes.byteLength === 0) {
      this.refuseRead(record, 'empty_chunk');
      return;
    }
    const accepted = record.bytes + bytes.byteLength;
    // Accepted read bytes replace the initial reservation rather than adding to
    // it: four 10 MiB reads must not buffer 40 MiB in the Durable Object.
    const otherBytes = this.inFlightBytes - record.chargedBytes;
    if (otherBytes + accepted > SANDBOX_FILE_MAX_IN_FLIGHT_BYTES) {
      this.refuseRead(record, 'busy');
      return;
    }
    record.chargedBytes = accepted;
    record.chunks.push(bytes);
    record.bytes = accepted;
    record.nextSeq += 1;
    if (record.bytes > SANDBOX_FILE_MAX_BYTES) this.refuseRead(record, 'payload_too_large');
  }

  private reserve(requestId: string, record: TransferRecord): SandboxFileError | null {
    if (this.activeTransfers >= SANDBOX_FILE_MAX_CONCURRENT_TRANSFERS)
      return failure('busy', 'Too many file transfers in progress', true);
    if (this.inFlightBytes + record.chargedBytes > SANDBOX_FILE_MAX_IN_FLIGHT_BYTES)
      return failure('busy', 'Too many file bytes in flight', true);
    this.transfers.set(requestId, record);
    return null;
  }

  private release(requestId: string): void {
    this.transfers.delete(requestId);
  }

  async readFile(path: string): Promise<SandboxFileResult<Uint8Array>> {
    const requestId = crypto.randomUUID();
    const record: ReadTransferRecord = {
      kind: 'read',
      chargedBytes: SANDBOX_FILE_CHUNK_BYTES,
      chunks: [],
      bytes: 0,
      nextSeq: 0,
    };
    const reserved = this.reserve(requestId, record);
    if (reserved !== null) return { ok: false, error: reserved };
    try {
      const result = await this.ports.request(
        { type: 'sandbox.file.op', requestId, op: 'read', path },
        TRANSFER_TIMEOUT_MS
      );
      if (!result.ok) return { ok: false, error: wrapperFailure(result) };
      const size = parseSize(result.result);
      if (record.refusal !== undefined) return { ok: false, error: refusalFailure(record.refusal) };
      if (size === null)
        return { ok: false, error: failure('protocol_error', 'Invalid file read result') };
      const content = concatChunks(record.chunks, record.bytes);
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
    const reserved = this.reserve(requestId, {
      kind: 'write',
      chargedBytes: content.byteLength,
    });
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
      if (
        content.byteLength > 0 &&
        this.ports.admitWrite !== undefined &&
        !this.ports.admitWrite(requestId)
      )
        return { ok: false, error: failure('not_ready', 'The sandbox disconnected', true) };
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
    const result = await this.ports.request(
      { type: 'sandbox.file.op', requestId: crypto.randomUUID(), op: 'remove', path },
      TRANSFER_TIMEOUT_MS
    );
    return result.ok ? { ok: true, value: null } : { ok: false, error: wrapperFailure(result) };
  }
}
