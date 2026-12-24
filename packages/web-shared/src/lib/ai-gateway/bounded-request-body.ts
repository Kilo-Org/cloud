import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';

/** Inference bodies carry inline images, documents and audio. */
export const MAX_INFERENCE_REQUEST_BYTES = 64 * 1024 * 1024;

/** Bodies of identifiers and settings, which carry no media. */
export const MAX_CONTROL_REQUEST_BYTES = 1024 * 1024;

export type BoundedRequestRead<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'too_large' | 'unreadable' };

/**
 * Reads a request body up to a byte cap, so a caller cannot make the server buffer an unbounded
 * body. A declared `Content-Length` over the cap is refused without reading.
 */
export async function readRequestBytes(
  request: Request,
  maxBytes: number,
  deadlineMs?: number
): Promise<BoundedRequestRead<Uint8Array<ArrayBuffer>>> {
  if (Number(request.headers.get('content-length')) > maxBytes) {
    return { ok: false, reason: 'too_large' };
  }
  if (!request.body) return { ok: true, value: new Uint8Array(0) };
  const read = await readBoundedBody(request.body, maxBytes, { deadlineMs });
  if (read.ok) return { ok: true, value: read.bytes };
  return { ok: false, reason: read.reason === 'too_large' ? 'too_large' : 'unreadable' };
}

export async function readRequestText(
  request: Request,
  maxBytes: number
): Promise<BoundedRequestRead<string>> {
  const read = await readRequestBytes(request, maxBytes);
  return read.ok ? { ok: true, value: new TextDecoder().decode(read.value) } : read;
}

/** The bounded form of `request.json()`; a body that is not JSON is `unreadable`. */
export async function readRequestJson(
  request: Request,
  maxBytes: number,
  deadlineMs?: number
): Promise<BoundedRequestRead<unknown>> {
  const read = await readRequestBytes(request, maxBytes, deadlineMs);
  if (!read.ok) return read;
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(read.value)) as unknown };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}
