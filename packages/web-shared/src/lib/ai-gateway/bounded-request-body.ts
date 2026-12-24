import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';

/** The most bytes a body can have, and the longest its whole upload can take. */
export type RequestBodyLimit = { maxBytes: number; deadlineMs: number };

/** Inference bodies carry inline images, documents and audio, also over a slow connection. */
export const INFERENCE_BODY_LIMIT: RequestBodyLimit = {
  maxBytes: 64 * 1024 * 1024,
  deadlineMs: 120_000,
};

/** Bodies of identifiers and settings, which carry no media. */
export const CONTROL_BODY_LIMIT: RequestBodyLimit = { maxBytes: 1024 * 1024, deadlineMs: 10_000 };

export type BoundedRequestRead<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'too_large' | 'unreadable' };

/**
 * Reads a request body up to its limit, so a caller cannot make the server buffer an unbounded
 * body or hold a request open with a stalled one; many routes read the body before they
 * authenticate. A declared `Content-Length` over the cap is refused without reading.
 */
export async function readRequestBytes(
  request: Request,
  { maxBytes, deadlineMs }: RequestBodyLimit
): Promise<BoundedRequestRead<Uint8Array<ArrayBuffer>>> {
  if (Number(request.headers.get('content-length')) > maxBytes) {
    void request.body?.cancel().catch(() => undefined);
    return { ok: false, reason: 'too_large' };
  }
  if (!request.body) return { ok: true, value: new Uint8Array(0) };
  const read = await readBoundedBody(request.body, maxBytes, {
    signal: request.signal,
    deadlineMs,
  });
  if (read.ok) return { ok: true, value: read.bytes };
  return { ok: false, reason: read.reason === 'too_large' ? 'too_large' : 'unreadable' };
}

export async function readRequestText(
  request: Request,
  limit: RequestBodyLimit
): Promise<BoundedRequestRead<string>> {
  const read = await readRequestBytes(request, limit);
  return read.ok ? { ok: true, value: new TextDecoder().decode(read.value) } : read;
}

/** The bounded form of `request.json()`; a body that is not JSON is `unreadable`. */
export async function readRequestJson(
  request: Request,
  limit: RequestBodyLimit
): Promise<BoundedRequestRead<unknown>> {
  const read = await readRequestBytes(request, limit);
  if (!read.ok) return read;
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(read.value)) as unknown };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}
