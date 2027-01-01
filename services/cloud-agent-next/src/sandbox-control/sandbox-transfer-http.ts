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
import {
  validateControlLogUploadGrant,
  validateSandboxTransferGrant,
} from './sandbox-transfer-grant.js';

export type SandboxTransferAuthorization = {
  identity: ControlLogIdentity;
  scopes: readonly SandboxTransferScope[];
};

export function mediaType(header: string | null | undefined): string | undefined {
  return header?.split(';')[0].trim();
}

const INITIAL_BODY_BYTES = 16 * 1024;
// Bound the allocation dictated by an unvalidated Content-Length header; larger bodies grow as
// bytes actually arrive instead of reserving up to maxBytes for a stalled stream.
const MAX_PREALLOC_BYTES = INITIAL_BODY_BYTES * 16;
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
    const declared = declaredLength(request.headers?.get('Content-Length'));
    const initialBytes =
      typeof declared === 'number' &&
      Number.isSafeInteger(declared) &&
      declared >= 0 &&
      declared <= maxBytes
        ? Math.min(declared, MAX_PREALLOC_BYTES)
        : Math.min(INITIAL_BODY_BYTES, maxBytes);
    let bytes = new Uint8Array(initialBytes);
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
    if (length === bytes.byteLength) return bytes;
    // Copy instead of retaining a much larger backing buffer when the body over-declared.
    return length * 4 < bytes.byteLength ? bytes.slice(0, length) : bytes.subarray(0, length);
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
  const grant = validateSandboxTransferGrant(authorization, secret);
  if (grant) {
    if (!matchesIdentity(grant.identity, identity.data)) {
      return c.text('Transfer identity mismatch', 403);
    }
    if (!grant.scopes.includes(scope)) return c.text('Transfer scope mismatch', 403);
    return { identity: identity.data, scopes: grant.scopes };
  }
  if (scope === 'logs' && options.allowLegacyControlLogGrant) {
    const legacy = validateControlLogUploadGrant(authorization, secret);
    if (!legacy) return c.text('Unauthorized', 401);
    if (!matchesIdentity(legacy, identity.data)) return c.text('Transfer identity mismatch', 403);
    return { identity: identity.data, scopes: ['logs'] };
  }
  return c.text('Unauthorized', 401);
}

export type StreamToBucketOptions = {
  maxBytes: number;
  sha256: string;
  contentType: string;
  customMetadata?: Record<string, string>;
};

export type StreamToBucketResult =
  | { status: 'stored'; object: R2Object }
  | { status: 'missing_length' }
  | { status: 'invalid_length' }
  | { status: 'too_large' }
  | { status: 'missing_body' }
  | { status: 'hash_mismatch' }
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
  if (request.body === null) return { status: 'missing_body' };
  try {
    const body = request.body.pipeThrough(new FixedLengthStream(length));
    const object = await bucket.put(key, body, {
      sha256: options.sha256,
      httpMetadata: { contentType: options.contentType },
      onlyIf: { etagDoesNotMatch: '*' },
      ...(options.customMetadata === undefined ? {} : { customMetadata: options.customMetadata }),
    });
    if (object === null) return { status: 'storage_unavailable' };
    return { status: 'stored', object };
  } catch (error) {
    if (error instanceof Error) {
      if (/sha-?256|checksum/i.test(error.message)) return { status: 'hash_mismatch' };
      if (/too many bytes/i.test(error.message)) return { status: 'too_large' };
      if (/did not see all expected bytes/i.test(error.message)) {
        return { status: 'invalid_length' };
      }
    }
    return { status: 'storage_unavailable', error };
  }
}
