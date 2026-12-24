import 'server-only';
import {
  readBoundedBody,
  type BoundedBodyReadResult,
} from '@kilocode/worker-utils/bounded-stream-reader';

/** Default total deadline for reading a bounded request body stream. */
export const DEFAULT_BOUNDED_BODY_DEADLINE_MS = 10_000;

/** Thrown when a request body exceeds the byte bound its route accepts. */
export class BoundedJsonTooLargeError extends Error {
  constructor() {
    super('Request body too large');
    this.name = 'BoundedJsonTooLargeError';
  }
}

export type ReadBoundedJsonOptions = {
  deadlineMs?: number;
};

/**
 * Reads a request body stream under both a byte bound and a total read
 * deadline, bound to `request.signal`. An absent body (`request.body === null`)
 * resolves `{ ok: true, bytes: new Uint8Array(0) }`. An over-limit body
 * (declared via Content-Length or streamed) cancels the stream and answers
 * `{ ok: false, reason: 'too_large' }`; a timed-out, aborted, or failing read
 * cancels the stream and answers its failure reason.
 */
export async function readBoundedRequestBytes(
  request: Request,
  maxBytes: number,
  options?: ReadBoundedJsonOptions
): Promise<BoundedBodyReadResult> {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    void request.body?.cancel().catch(() => undefined);
    return { ok: false, reason: 'too_large' };
  }
  if (!request.body) return { ok: true, bytes: new Uint8Array(0) };
  return readBoundedBody(request.body, maxBytes, {
    signal: request.signal,
    deadlineMs: options?.deadlineMs ?? DEFAULT_BOUNDED_BODY_DEADLINE_MS,
  });
}

/**
 * Reads and parses a JSON request body under a byte bound and a total read
 * deadline, so an unbounded `request.json()` never lets a caller make the
 * route buffer (and parse) an arbitrarily large body or stall a slow body
 * stream indefinitely — including a chunked body with no Content-Length. An
 * over-limit body throws {@link BoundedJsonTooLargeError} (the route answers
 * 413); a body that is absent, timed out, aborted, unreadable, or not JSON
 * resolves `undefined`, so each route's existing validation refusal rejects it.
 */
export async function readBoundedJson(
  request: Request,
  maxBytes: number,
  options?: ReadBoundedJsonOptions
): Promise<unknown> {
  const read = await readBoundedRequestBytes(request, maxBytes, options);
  if (!read.ok) {
    if (read.reason === 'too_large') throw new BoundedJsonTooLargeError();
    return undefined;
  }
  if (read.bytes.byteLength === 0) return undefined;
  try {
    return JSON.parse(new TextDecoder().decode(read.bytes)) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Reads and parses a multipart or urlencoded form body under the same bounds as
 * {@link readBoundedJson}: an over-limit body throws {@link BoundedJsonTooLargeError}; a body that
 * is timed out, aborted, unreadable, or not a form resolves `undefined`.
 */
export async function readBoundedFormData(
  request: Request,
  maxBytes: number,
  options?: ReadBoundedJsonOptions
): Promise<FormData | undefined> {
  const read = await readBoundedRequestBytes(request, maxBytes, options);
  if (!read.ok) {
    if (read.reason === 'too_large') throw new BoundedJsonTooLargeError();
    return undefined;
  }
  const contentType = request.headers.get('content-type');
  if (contentType === null) return undefined;
  try {
    return await new Response(read.bytes, {
      headers: { 'content-type': contentType },
    }).formData();
  } catch {
    return undefined;
  }
}
