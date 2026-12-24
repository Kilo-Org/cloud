import type { Context } from 'hono';
import type { HonoContext } from '../hono-context.js';
import { readCloudAgentNextSecret } from '../secrets.js';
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
const DEFAULT_READ_TIMEOUT_MS = 30_000;
const MAX_CONSECUTIVE_EMPTY_CHUNKS = 1024;

export type BoundedBodyReadFailureReason = 'too_large' | 'timeout' | 'aborted' | 'stream_error';

export type BoundedBodyReadOptions = {
  /** Total deadline for the body read, including time between chunks. */
  timeoutMs?: number;
  /** Overrides the request signal the read listens to. */
  signal?: AbortSignal;
};

export type BoundedBodyReadResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: BoundedBodyReadFailureReason; error?: unknown };

export type BoundedBodyReadErrorReason = Exclude<BoundedBodyReadFailureReason, 'too_large'>;

export class BoundedBodyReadError extends Error {
  readonly reason: BoundedBodyReadErrorReason;

  constructor(reason: BoundedBodyReadErrorReason, error?: unknown) {
    super(`Request body read failed: ${reason}`);
    this.name = 'BoundedBodyReadError';
    this.reason = reason;
    if (error !== undefined) this.cause = error;
  }
}

type BoundedBodyReadOutcome =
  | { kind: 'read'; result: ReadableStreamReadResult<Uint8Array> }
  | { kind: 'failure'; reason: 'timeout' | 'aborted' };

/**
 * Reads a body up to `maxBytes` into one growing buffer under a total deadline. The sender picks
 * the chunk sizes, so no chunk is retained: a body of one-byte chunks costs its byte length, not
 * an object per byte. Failures resolve as a result instead of rejecting, and the reader is always
 * cancelled at most once and released.
 */
export async function readBoundedBytesResult(
  request: Request,
  maxBytes: number,
  options: BoundedBodyReadOptions = {}
): Promise<BoundedBodyReadResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const signal = options.signal ?? request.signal;
  const stream: ReadableStream<Uint8Array> | null = request.body;
  if (!stream) {
    return signal?.aborted
      ? { ok: false, reason: 'aborted' }
      : { ok: true, bytes: new Uint8Array() };
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = stream.getReader();
  } catch (error) {
    return { ok: false, reason: 'stream_error', error };
  }

  let cancelPromise: Promise<unknown> | undefined;
  const cancelOnce = () => {
    if (cancelPromise !== undefined) return;
    try {
      cancelPromise = reader.cancel().catch(() => undefined);
    } catch {
      cancelPromise = Promise.resolve();
    }
  };

  let failureReason: 'timeout' | 'aborted' | undefined;
  let resolveFailure: ((outcome: BoundedBodyReadOutcome) => void) | undefined;
  const failureOutcome = new Promise<BoundedBodyReadOutcome>(resolve => {
    resolveFailure = resolve;
  });
  const fail = (reason: 'timeout' | 'aborted') => {
    if (failureReason !== undefined) return;
    failureReason = reason;
    resolveFailure?.({ kind: 'failure', reason });
    cancelOnce();
  };
  const onAbort = () => fail('aborted');
  let deadline: ReturnType<typeof setTimeout> | undefined;

  try {
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      fail('aborted');
      return { ok: false, reason: 'aborted' };
    }
    if (timeoutMs <= 0) {
      fail('timeout');
      return { ok: false, reason: 'timeout' };
    }
    deadline = setTimeout(() => fail('timeout'), timeoutMs);

    let bytes = new Uint8Array(Math.min(INITIAL_BODY_BYTES, maxBytes));
    let length = 0;
    let emptyChunks = 0;
    try {
      while (true) {
        if (failureReason !== undefined) return { ok: false, reason: failureReason };
        const outcome = await Promise.race<BoundedBodyReadOutcome>([
          reader.read().then(result => ({ kind: 'read' as const, result })),
          failureOutcome,
        ]);
        if (outcome.kind === 'failure') return { ok: false, reason: outcome.reason };
        if (failureReason !== undefined) return { ok: false, reason: failureReason };
        const { value, done } = outcome.result;
        if (done) break;
        if (!(value instanceof Uint8Array)) {
          return {
            ok: false,
            reason: 'stream_error',
            error: new Error('Request body stream produced a non-byte chunk'),
          };
        }
        if (value.byteLength === 0) {
          emptyChunks += 1;
          if (emptyChunks > MAX_CONSECUTIVE_EMPTY_CHUNKS) {
            return {
              ok: false,
              reason: 'stream_error',
              error: new Error('Request body stream produced too many empty chunks'),
            };
          }
          continue;
        }
        emptyChunks = 0;
        const required = length + value.byteLength;
        if (required > maxBytes) return { ok: false, reason: 'too_large' };
        if (required > bytes.byteLength) {
          const grown = new Uint8Array(
            Math.min(maxBytes, Math.max(required, bytes.byteLength * 2))
          );
          grown.set(bytes.subarray(0, length));
          bytes = grown;
        }
        bytes.set(value, length);
        length = required;
      }
    } catch (error) {
      if (failureReason !== undefined) return { ok: false, reason: failureReason };
      return { ok: false, reason: 'stream_error', error };
    }
    return { ok: true, bytes: length === bytes.byteLength ? bytes : bytes.slice(0, length) };
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    signal?.removeEventListener('abort', onAbort);
    cancelOnce();
    try {
      reader.releaseLock();
    } catch {
      // The cancel above resolves any pending read, which releases the lock.
    }
  }
}

/**
 * Backward-compatible wrapper: returns the bytes, `undefined` for a body over the cap, and throws
 * `BoundedBodyReadError` for a timeout, abort or stream failure.
 */
export async function readBoundedBytes(
  request: Request,
  maxBytes: number,
  options: BoundedBodyReadOptions = {}
): Promise<Uint8Array | undefined> {
  const result = await readBoundedBytesResult(request, maxBytes, options);
  if (result.ok) return result.bytes;
  if (result.reason === 'too_large') return undefined;
  throw new BoundedBodyReadError(result.reason, result.error);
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
  const secret = await readCloudAgentNextSecret(c.env, 'NEXTAUTH_SECRET', requestContext(c)).catch(
    () => null
  );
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
