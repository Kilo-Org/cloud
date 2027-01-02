import type { Context } from 'hono';
import type { HonoContext } from '../hono-context.js';
import { logger } from '../logger.js';
import { readCloudAgentNextSecret, secretReadFailure } from '../secrets.js';
import { requestContext } from '../request-context.js';
import {
  controlLogIdentitySchema,
  type ControlLogIdentity,
  type SandboxTransferScope,
} from '../shared/control-diagnostics.js';
import { WORKSPACE_ARTIFACT_TRANSFER_TIMEOUT_MS } from '../shared/workspace-artifacts.js';
import { validateSandboxTransferAuthorization } from './sandbox-transfer-grant.js';

export type SandboxTransferAuthorization = {
  identity: ControlLogIdentity;
  scopes: readonly SandboxTransferScope[];
};

export function mediaType(header: string | null | undefined): string | undefined {
  return header?.split(';')[0].trim();
}

const INITIAL_BODY_BYTES = 16 * 1024;
export const SANDBOX_TRANSFER_BODY_READ_DEADLINE_MS = 30_000;

export type BoundedBodyReadFailureReason = 'timeout' | 'aborted' | 'read_failed';

export class BoundedBodyReadError extends Error {
  readonly reason: BoundedBodyReadFailureReason;
  readonly cause?: unknown;

  constructor(reason: BoundedBodyReadFailureReason, cause?: unknown) {
    super(`Bounded body read failed: ${reason}`);
    this.name = 'BoundedBodyReadError';
    this.reason = reason;
    this.cause = cause;
  }
}

export function boundedBodyReadFailureResponse(
  c: Context<HonoContext>,
  error: unknown,
  fallback: string
): Response {
  if (error instanceof BoundedBodyReadError) {
    if (error.reason === 'timeout') return c.text('Request timeout', 408);
    if (error.reason === 'aborted') {
      return new Response('Request aborted', {
        status: 499,
        headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
      });
    }
  }
  return c.text(fallback, 400);
}

/**
 * Reads a body up to `maxBytes` into one growing buffer. The sender picks the chunk sizes, so no
 * chunk is retained: a body of one-byte chunks costs its byte length, not an object per byte. The
 * read is bounded by both a total deadline and the request signal so a stalled or aborted upload
 * releases its stream instead of hanging.
 */
export async function readBoundedBytes(
  request: Request,
  maxBytes: number,
  deadlineMs = SANDBOX_TRANSFER_BODY_READ_DEADLINE_MS
): Promise<Uint8Array | undefined> {
  const stream: ReadableStream<Uint8Array> | null = request.body;
  const signal: AbortSignal | undefined = request.signal;
  if (signal?.aborted) {
    void stream?.cancel().catch(() => undefined);
    throw new BoundedBodyReadError('aborted');
  }
  if (!stream) return new Uint8Array();

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let interrupted: 'timeout' | 'aborted' | null = null;
  let rejectInterruption!: (error: BoundedBodyReadError) => void;
  // One interruption promise races the whole read loop, never individual chunks, so listener
  // reactions cannot accumulate per chunk while a slow sender streams.
  const interruption = new Promise<never>((_, reject) => {
    rejectInterruption = reject;
  });
  interruption.catch(() => undefined);

  const cancelStream = (reason: 'timeout' | 'aborted') => {
    if (interrupted !== null) return;
    interrupted = reason;
    if (reader !== undefined) void reader.cancel().catch(() => undefined);
    else void stream.cancel().catch(() => undefined);
    rejectInterruption(new BoundedBodyReadError(reason));
  };
  const abortHandler = () => cancelStream('aborted');
  signal?.addEventListener('abort', abortHandler, { once: true });
  const deadlineTimer = setTimeout(() => cancelStream('timeout'), deadlineMs);

  const readStream = async (
    activeReader: ReadableStreamDefaultReader<Uint8Array>
  ): Promise<Uint8Array | undefined> => {
    let bytes = new Uint8Array(Math.min(INITIAL_BODY_BYTES, maxBytes));
    let length = 0;
    while (true) {
      if (interrupted !== null) throw new BoundedBodyReadError(interrupted);
      if (signal?.aborted) {
        cancelStream('aborted');
        throw new BoundedBodyReadError('aborted');
      }
      const { value, done } = await activeReader.read();
      if (interrupted !== null) throw new BoundedBodyReadError(interrupted);
      if (signal?.aborted) {
        cancelStream('aborted');
        throw new BoundedBodyReadError('aborted');
      }
      if (done) break;
      const required = length + (value?.byteLength ?? 0);
      if (required > maxBytes) return undefined;
      if (required > bytes.byteLength) {
        const grown = new Uint8Array(Math.min(maxBytes, Math.max(required, bytes.byteLength * 2)));
        grown.set(bytes.subarray(0, length));
        bytes = grown;
      }
      if (value) {
        bytes.set(value, length);
        length = required;
      }
    }
    return length === bytes.byteLength ? bytes : bytes.slice(0, length);
  };

  try {
    reader = stream.getReader();
    return await Promise.race([readStream(reader), interruption]);
  } catch (error) {
    if (error instanceof BoundedBodyReadError) throw error;
    if (interrupted === 'timeout') throw new BoundedBodyReadError('timeout', error);
    if (interrupted === 'aborted' || signal?.aborted) {
      throw new BoundedBodyReadError('aborted', error);
    }
    throw new BoundedBodyReadError('read_failed', error);
  } finally {
    clearTimeout(deadlineTimer);
    signal?.removeEventListener('abort', abortHandler);
    if (reader !== undefined) void reader.cancel().catch(() => undefined);
    else void stream.cancel().catch(() => undefined);
  }
}

export function declaredLength(header: string | null | undefined): number | undefined | 'invalid' {
  if (header === undefined || header === null) return undefined;
  if (!/^\d+$/.test(header)) return 'invalid';
  return Number(header);
}

function routeIdentity(c: Context<HonoContext>) {
  return controlLogIdentitySchema.safeParse({
    sandboxId: c.req.param('sandboxId'),
    allocationId: c.req.param('allocationId'),
    wrapperInstanceId: c.req.param('wrapperInstanceId'),
  });
}

function matchesIdentity(grant: ControlLogIdentity, identity: ControlLogIdentity): boolean {
  return (
    grant.sandboxId === identity.sandboxId &&
    grant.allocationId === identity.allocationId &&
    grant.wrapperInstanceId === identity.wrapperInstanceId
  );
}

function reportSecretReadFailure(
  scope: SandboxTransferScope,
  reason: string,
  retryable: boolean
): void {
  logger
    .withFields({
      logTag: 'sandbox_transfer_secret_read_failed',
      scope,
      stage: 'secret_read',
      secretReason: reason,
      retryable,
    })
    .error('Sandbox transfer authorization failed');
}

/**
 * Validates the transfer grant against the route identity and the scope the
 * route serves. Legacy log grants are accepted only where a caller opts in.
 */
export async function authorizeTransfer(
  c: Context<HonoContext>,
  scope: SandboxTransferScope,
  options: { allowLegacyControlLogGrant?: boolean } = {}
): Promise<SandboxTransferAuthorization | Response> {
  const identity = routeIdentity(c);
  if (!identity.success) return c.text('Invalid transfer identity', 400);
  const authorization = c.req.header('Authorization') ?? null;
  let secret: string | null = null;
  try {
    secret = await readCloudAgentNextSecret(c.env, 'NEXTAUTH_SECRET', requestContext(c));
    if (!secret) reportSecretReadFailure(scope, 'empty', false);
  } catch (error) {
    const failure = secretReadFailure(error);
    reportSecretReadFailure(scope, failure?.reason ?? 'unclassified', failure?.retryable ?? false);
    secret = null;
  }
  const grant = validateSandboxTransferAuthorization(authorization, secret, {
    allowLegacyControlLogGrant: scope === 'logs' && options.allowLegacyControlLogGrant === true,
  });
  if (!grant) return c.text('Unauthorized', 401);
  if (!matchesIdentity(grant.identity, identity.data)) {
    return c.text('Transfer identity mismatch', 403);
  }
  if (!grant.scopes.includes(scope)) return c.text('Transfer scope mismatch', 403);
  return { identity: identity.data, scopes: grant.scopes };
}

export type StreamToBucketOptions = {
  maxBytes: number;
  sha256: string;
  contentType: string;
  customMetadata?: Record<string, string>;
  deadlineMs?: number;
};

export type StreamToBucketResult =
  | { status: 'stored'; object: R2Object }
  | { status: 'missing_length' }
  | { status: 'invalid_length' }
  | { status: 'too_large' }
  | { status: 'missing_body' }
  | { status: 'hash_mismatch' }
  | { status: 'timeout' }
  | { status: 'aborted' }
  | { status: 'storage_unavailable'; error?: unknown };

/**
 * Streams a request body into R2 without buffering. The fixed-length stream fails the upload at
 * the first byte past the declared length, which `maxBytes` bounds. R2 verifies the declared
 * SHA-256, so a body that does not match the header is rejected by storage.
 */
export async function streamToBucket(
  bucket: R2Bucket,
  key: string,
  request: Request,
  options: StreamToBucketOptions
): Promise<StreamToBucketResult> {
  const length = declaredLength(request.headers.get('Content-Length'));
  if (length === undefined) return { status: 'missing_length' };
  if (length === 'invalid') return { status: 'invalid_length' };
  if (length > options.maxBytes) return { status: 'too_large' };
  const signal = request.signal;
  const requestBody: ReadableStream<Uint8Array> | null = request.body;
  if (signal?.aborted) {
    void requestBody?.cancel().catch(() => undefined);
    return { status: 'aborted' };
  }
  if (requestBody === null) return { status: 'missing_body' };

  const fixed = new FixedLengthStream(length);
  const body = fixed.readable;
  const reader: ReadableStreamDefaultReader<Uint8Array> = requestBody.getReader();
  const writer = fixed.writable.getWriter();
  let interrupted: 'timeout' | 'aborted' | null = null;
  let streamsInterrupted = false;
  let rejectInterruption!: (reason: 'timeout' | 'aborted') => void;
  // One interruption promise races the whole put, never individual chunks, so the deadline
  // stays fixed at the start of the upload and listener reactions cannot accumulate per chunk.
  const interruption = new Promise<never>((_, reject) => {
    rejectInterruption = reject;
  });
  interruption.catch(() => undefined);

  const interruptStreams = (reason: unknown) => {
    if (streamsInterrupted) return;
    streamsInterrupted = true;
    // Cancel the request source and the R2-facing stream without awaiting either: a stalled
    // source or a storage client can leave cancellation pending forever.
    void reader.cancel(reason).catch(() => undefined);
    void writer.abort(reason).catch(() => undefined);
    void body.cancel(reason).catch(() => undefined);
  };
  const cancelFor = (reason: 'timeout' | 'aborted') => {
    if (interrupted !== null) return;
    interrupted = reason;
    interruptStreams(reason);
    rejectInterruption(reason);
  };
  const abortHandler = () => cancelFor('aborted');
  signal?.addEventListener('abort', abortHandler, { once: true });
  const deadlineTimer = setTimeout(
    () => cancelFor('timeout'),
    options.deadlineMs ?? WORKSPACE_ARTIFACT_TRANSFER_TIMEOUT_MS
  );

  // Preserve streaming and backpressure: each chunk is read before it is written, and the
  // FixedLengthStream fails the upload at the first byte past the declared length.
  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        await writer.write(value);
      }
      await writer.close();
    } catch (error) {
      void writer.abort(error).catch(() => undefined);
      void reader.cancel(error).catch(() => undefined);
    }
  })();
  void pump.catch(() => undefined);

  let stored = false;
  try {
    const put = bucket.put(key, body, {
      sha256: options.sha256,
      httpMetadata: { contentType: options.contentType },
      onlyIf: { etagDoesNotMatch: '*' },
      ...(options.customMetadata === undefined ? {} : { customMetadata: options.customMetadata }),
    });
    // A timed-out or aborted put may settle after streamToBucket has returned. Consume its
    // late outcome so it neither commits nor becomes an unhandled rejection; the reservation
    // release leaves the orphan row for the sweep to delete any object it stored.
    void put.catch(() => undefined);
    const outcome = await Promise.race([put.then(object => ({ object })), interruption]);
    if (outcome.object === null) {
      interruptStreams(new Error('storage_unavailable'));
      return { status: 'storage_unavailable' };
    }
    stored = true;
    return { status: 'stored', object: outcome.object };
  } catch (error) {
    if (interrupted === 'timeout') return { status: 'timeout' };
    if (interrupted === 'aborted' || signal?.aborted) return { status: 'aborted' };
    interruptStreams(error);
    if (error instanceof Error) {
      if (/sha-?256|checksum/i.test(error.message)) return { status: 'hash_mismatch' };
      if (/too many bytes/i.test(error.message)) return { status: 'too_large' };
      if (/did not see all expected bytes/i.test(error.message)) {
        return { status: 'invalid_length' };
      }
    }
    return { status: 'storage_unavailable', error };
  } finally {
    clearTimeout(deadlineTimer);
    signal?.removeEventListener('abort', abortHandler);
    if (!stored && interrupted === null && !streamsInterrupted) {
      interruptStreams(new Error('stream_to_bucket_aborted'));
    }
  }
}
