import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';

/**
 * Why a response body was not returned: `too_large` when the declared or observed body exceeds
 * the limit, `body` when the stream yielded a non-byte chunk, and `failed` for any other read
 * error, which callers propagate or map to their own sink-specific failure.
 */
export type BoundedResponseResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: 'too_large' | 'body' }
  | { ok: false; reason: 'failed'; error: unknown };

/**
 * Reads a response body up to `limit` bytes. A declared body above the bound is cancelled and
 * refused before any allocation; an absent body is empty bytes.
 */
export async function readBoundedResponse(
  response: Response,
  limit: number
): Promise<BoundedResponseResult> {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > limit) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: 'too_large' };
  }
  if (response.body === null) return { ok: true, bytes: new Uint8Array() };
  try {
    const result = await readBoundedStream(response.body, limit);
    return result.ok ? result : { ok: false, reason: 'too_large' };
  } catch (error) {
    if (error instanceof TypeError && error.message === 'Expected a byte stream') {
      return { ok: false, reason: 'body' };
    }
    return { ok: false, reason: 'failed', error };
  }
}
