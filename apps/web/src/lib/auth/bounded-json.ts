import 'server-only';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';

/** Thrown when a request body exceeds the byte bound its route accepts. */
export class BoundedJsonTooLargeError extends Error {
  constructor() {
    super('Request body too large');
    this.name = 'BoundedJsonTooLargeError';
  }
}

/**
 * Reads and parses a JSON request body under a byte bound, so an unbounded
 * `request.json()` never lets an anonymous caller make the route buffer (and
 * parse) an arbitrarily large body — including a chunked body with no
 * Content-Length. An over-limit body throws {@link BoundedJsonTooLargeError}
 * (the route answers 413); a body that is absent, unreadable, or not JSON
 * resolves `undefined`, exactly like the `request.json().catch(() => undefined)`
 * idiom it replaces, so each route's existing validation refusal is unchanged.
 */
export async function readBoundedJson(request: Request, maxBytes: number): Promise<unknown> {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    throw new BoundedJsonTooLargeError();
  }
  if (!request.body) return undefined;
  // A read failure throws from the bounded reader; it is an unreadable body,
  // which the routes already refuse as invalid input, not a server fault.
  const read = await readBoundedStream(request.body, maxBytes).catch(() => null);
  if (read === null) return undefined;
  if (!read.ok) throw new BoundedJsonTooLargeError();
  try {
    return JSON.parse(new TextDecoder().decode(read.bytes)) as unknown;
  } catch {
    return undefined;
  }
}
