import { readBoundedBody } from '@kilocode/worker-utils';

/** One decoder for the isolate: decoding is stateless without `{ stream: true }`. */
const TEXT_DECODER = new TextDecoder();

/**
 * The body as UTF-8 text, read to its byte cap by `readBoundedBody`: null as soon as the
 * count passes `max`, after the rest of the stream is cancelled, so a body without a
 * `Content-Length` (or with a false one) is never held whole in memory. An aborted signal
 * throws as it did before, and a failed read throws rather than returning a partial body.
 */
export async function readBoundedText(
  body: ReadableStream<Uint8Array> | null,
  max: number,
  signal?: AbortSignal
): Promise<string | null> {
  if (body === null) return '';
  signal?.throwIfAborted();
  const result = await readBoundedBody(body, max, { signal });
  if (result.ok) return TEXT_DECODER.decode(result.bytes);
  if (result.reason === 'too_large') return null;
  if (result.reason === 'aborted') signal?.throwIfAborted();
  throw new Error('failed to read body');
}

/** How long a route waits for its whole body: a caller that stalls it gets no admission later. */
export const BODY_DEADLINE_MS = 5000;

function newTimeoutError(): Error {
  const error = new Error('The operation was aborted due to timeout');
  error.name = 'TimeoutError';
  return error;
}

/**
 * Reads the bounded body under the request's own abort or the deadline, whichever comes
 * first. The deadline timer is a clearable `AbortController` timer (never
 * `AbortSignal.timeout`, whose timer stays pinned open for the full bound after a fast
 * read) and is always cleared and unwired in `finally`.
 */
async function readBodyWithDeadline(
  request: Request,
  maxBytes: number,
  deadlineMs: number
): Promise<string | null> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(request.signal.reason);
  if (request.signal.aborted) {
    controller.abort(request.signal.reason);
  } else {
    request.signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(newTimeoutError()), deadlineMs);
  try {
    return await readBoundedText(request.body, maxBytes, controller.signal);
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', onAbort);
  }
}

export type MediaBodyRead =
  | { status: 'ok'; text: string }
  | { status: 'wrong_type' }
  | { status: 'too_large' }
  | { status: 'unreadable' };

async function readBody(
  request: Request,
  maxBytes: number,
  deadlineMs?: number
): Promise<Exclude<MediaBodyRead, { status: 'wrong_type' }>> {
  if (Number(request.headers.get('Content-Length')) > maxBytes) return { status: 'too_large' };
  try {
    const text = await readBodyWithDeadline(request, maxBytes, deadlineMs ?? BODY_DEADLINE_MS);
    return text === null ? { status: 'too_large' } : { status: 'ok', text };
  } catch {
    return { status: 'unreadable' };
  }
}

export async function readMediaBody(
  request: Request,
  media: 'json' | 'form',
  maxBytes: number
): Promise<MediaBodyRead> {
  const expected = media === 'json' ? 'application/json' : 'application/x-www-form-urlencoded';
  const actual = request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (actual !== expected) return { status: 'wrong_type' };
  return readBody(request, maxBytes);
}

export type BoundedJsonResult =
  | { status: 'ok'; value: unknown }
  | Exclude<MediaBodyRead, { status: 'ok' }>
  | { status: 'invalid_json' };

function parseJson(body: MediaBodyRead): BoundedJsonResult {
  if (body.status !== 'ok') return body;
  try {
    const value: unknown = JSON.parse(body.text);
    return { status: 'ok', value };
  } catch {
    return { status: 'invalid_json' };
  }
}

export async function readBoundedJsonResult(
  request: Request,
  maxBytes: number,
  options?: { requireJsonContentType?: boolean }
): Promise<BoundedJsonResult> {
  return parseJson(
    await (options?.requireJsonContentType
      ? readMediaBody(request, 'json', maxBytes)
      : readBody(request, maxBytes))
  );
}

export async function readBoundedJson(
  request: Request,
  maxBytes: number,
  deadlineMs = BODY_DEADLINE_MS
): Promise<unknown> {
  const body = parseJson(await readBody(request, maxBytes, deadlineMs));
  return body.status === 'ok' ? body.value : null;
}
