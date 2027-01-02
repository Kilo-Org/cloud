/** Consecutive empty reads tolerated in a body stream. */
const MAX_EMPTY_READ_RUN = 4096;
export const SANDBOX_OUTBOUND_BODY_READ_DEADLINE_MS = 30_000;

/**
 * Reads a clone of the request body into one exact-sized buffer while applying
 * maxBytes and a total read deadline; returns `undefined` when either bound is
 * reached.
 */
export async function readBoundedRequestBodyBytes(
  request: Request,
  maxBytes: number,
  deadlineMs = SANDBOX_OUTBOUND_BODY_READ_DEADLINE_MS,
  signal?: AbortSignal
): Promise<Uint8Array | undefined> {
  return consumeBoundedRequestBodyBytes(request.clone(), maxBytes, deadlineMs, signal);
}

export function parseDeclaredContentLength(request: Request): number | 'invalid' | undefined {
  const raw = request.headers.get('Content-Length');
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) return 'invalid';
  const length = Number(trimmed);
  return Number.isSafeInteger(length) ? length : 'invalid';
}

export async function consumeBoundedRequestBodyBytes(
  request: Request,
  maxBytes: number,
  deadlineMs = SANDBOX_OUTBOUND_BODY_READ_DEADLINE_MS,
  signal?: AbortSignal
): Promise<Uint8Array | undefined> {
  const body: ReadableStream<Uint8Array> | null = request.body;
  if (!body) return undefined;
  if (signal?.aborted) {
    void body.cancel().catch(() => {});
    return undefined;
  }
  const declaredLength = parseDeclaredContentLength(request);
  if (declaredLength === 'invalid' || (declaredLength !== undefined && declaredLength > maxBytes)) {
    body.cancel().catch(() => {});
    return undefined;
  }
  const reader = body.getReader();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const deadline = new Promise<'timeout'>(resolve => {
    deadlineTimer = setTimeout(() => resolve('timeout'), deadlineMs);
  });
  const aborted = signal
    ? new Promise<'aborted'>(resolve => {
        onAbort = () => resolve('aborted');
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      })
    : undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  let emptyReadRun = 0;
  try {
    for (;;) {
      const raced = await Promise.race(
        aborted ? [reader.read(), deadline, aborted] : [reader.read(), deadline]
      );
      if (signal?.aborted || raced === 'timeout' || raced === 'aborted') return undefined;
      if (raced.done) break;
      const value = raced.value;
      if (value.byteLength === 0) {
        if (++emptyReadRun > MAX_EMPTY_READ_RUN) return undefined;
        continue;
      }
      emptyReadRun = 0;
      if (
        total + value.byteLength > maxBytes ||
        (declaredLength !== undefined && total + value.byteLength > declaredLength)
      ) {
        return undefined;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    return undefined;
  } finally {
    clearTimeout(deadlineTimer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    reader.cancel().catch(() => {});
  }
  if (declaredLength !== undefined && total !== declaredLength) return undefined;
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) {
    const [chunk] = chunks;
    if (chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength) {
      return Object.getPrototypeOf(chunk) === Uint8Array.prototype
        ? chunk
        : new Uint8Array(chunk.buffer, 0, chunk.byteLength);
    }
    const copy = new Uint8Array(chunk.byteLength);
    copy.set(chunk);
    return copy;
  }
  const buffer = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffer;
}
