import { readBoundedBody } from '@kilocode/worker-utils';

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
  if (result.ok) return new TextDecoder().decode(result.bytes);
  if (result.reason === 'too_large') return null;
  if (result.reason === 'aborted' || result.reason === 'timeout') {
    signal?.throwIfAborted();
    throw new DOMException('The body read was aborted.', 'AbortError');
  }
  throw new Error('failed to read body');
}

/** How long a route waits for its whole body: a caller that stalls it gets no admission later. */
export const BODY_DEADLINE_MS = 5000;

/** The request's own abort, or the body deadline, whichever comes first. */
export function deadlineSignal(request: Request, deadlineMs = BODY_DEADLINE_MS): AbortSignal {
  return AbortSignal.any([request.signal, AbortSignal.timeout(deadlineMs)]);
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
    const text = await readBoundedText(request.body, maxBytes, deadlineSignal(request, deadlineMs));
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
