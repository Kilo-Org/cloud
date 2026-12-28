import { readBoundedBody, readBoundedStream, withTimeoutSignal } from '@kilocode/worker-utils';

/** One decoder for the isolate: decoding is stateless without `{ stream: true }`. */
const TEXT_DECODER = new TextDecoder();

/**
 * The body as UTF-8 text, read to its byte cap: null as soon as the count passes `max`, after
 * the rest of the stream is cancelled, so a body without a `Content-Length` (or with a false
 * one) is never held whole in memory. An aborted signal throws as it did before, and a failed
 * read rejects with the stream's own error (preserving TimeoutError/AbortError) rather than
 * returning a partial body.
 */
export async function readBoundedText(
  body: ReadableStream<Uint8Array> | null,
  max: number,
  signal?: AbortSignal
): Promise<string | null> {
  if (body === null) return '';
  if (signal === undefined) {
    const result = await readBoundedStream(body, max);
    return result.ok ? TEXT_DECODER.decode(result.bytes) : null;
  }
  signal.throwIfAborted();
  const result = await readBoundedBody(body, max, { signal });
  if (result.ok) return TEXT_DECODER.decode(result.bytes);
  if (result.reason === 'too_large') return null;
  if (result.reason === 'aborted') signal.throwIfAborted();
  throw new Error('failed to read body');
}

/** How long a route waits for its whole body: a caller that stalls it gets no admission later. */
export const BODY_DEADLINE_MS = 5000;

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
    // The request's own abort or the deadline, whichever comes first, on a clearable timer
    // (never `AbortSignal.timeout`, whose timer stays pinned open after a fast read).
    const text = await withTimeoutSignal(
      deadlineMs ?? BODY_DEADLINE_MS,
      signal => readBoundedText(request.body, maxBytes, signal),
      request.signal
    );
    return text === null ? { status: 'too_large' } : { status: 'ok', text };
  } catch {
    return { status: 'unreadable' };
  }
}

const MEDIA_TYPES = {
  json: 'application/json',
  form: 'application/x-www-form-urlencoded',
  /** RFC 8417 section 7.2: a Security Event Token, as RFC 8935 push delivery sends it. */
  secevent: 'application/secevent+jwt',
} as const;

export async function readMediaBody(
  request: Request,
  media: keyof typeof MEDIA_TYPES,
  maxBytes: number
): Promise<MediaBodyRead> {
  const expected = MEDIA_TYPES[media];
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
