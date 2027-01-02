import {
  readBoundedBody,
  type BoundedBodyReadOptions,
  type BoundedBodyReadResult,
} from '@kilocode/worker-utils/bounded-stream-reader';

/** Default total deadline for reading a bounded outbound response body stream. */
export const DEFAULT_BOUNDED_RESPONSE_DEADLINE_MS = 10_000;

/**
 * Reads an outbound fetch response stream under a byte bound and a total read
 * deadline so a large or slow upstream cannot buffer an unbounded body.
 */
export async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
  options?: BoundedBodyReadOptions
): Promise<BoundedBodyReadResult> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    void response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: 'too_large' };
  }
  if (!response.body) return { ok: true, bytes: new Uint8Array(0) };
  return readBoundedBody(response.body, maxBytes, {
    ...options,
    deadlineMs: options?.deadlineMs ?? DEFAULT_BOUNDED_RESPONSE_DEADLINE_MS,
  });
}

/** Reads and parses an outbound response JSON body under the given byte bound. */
export async function readBoundedResponseJson(
  response: Response,
  maxBytes: number,
  options?: BoundedBodyReadOptions
): Promise<unknown> {
  const read = await readBoundedResponseBody(response, maxBytes, options);
  if (!read.ok) throw new Error(`Upstream response body ${read.reason}`);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(read.bytes)) as unknown;
}

/** Reads and decodes an outbound response text body under the given byte bound. */
export async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  options?: BoundedBodyReadOptions
): Promise<string> {
  const read = await readBoundedResponseBody(response, maxBytes, options);
  if (!read.ok) throw new Error(`Upstream response body ${read.reason}`);
  return new TextDecoder().decode(read.bytes);
}
