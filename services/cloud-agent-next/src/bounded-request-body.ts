const INITIAL_BUFFER_BYTES = 64 * 1024;
/** Consecutive empty reads tolerated in a body stream. */
const MAX_EMPTY_READ_RUN = 4096;
export const SANDBOX_OUTBOUND_BODY_READ_DEADLINE_MS = 30_000;

/**
 * Reads a clone of the request body into one growable buffer while applying
 * maxBytes and a total read deadline; returns `undefined` when either bound is
 * reached.
 */
export async function readBoundedRequestBodyBytes(
  request: Request,
  maxBytes: number,
  deadlineMs = SANDBOX_OUTBOUND_BODY_READ_DEADLINE_MS
): Promise<Uint8Array | undefined> {
  return consumeBoundedRequestBodyBytes(request.clone(), maxBytes, deadlineMs);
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
  deadlineMs = SANDBOX_OUTBOUND_BODY_READ_DEADLINE_MS
): Promise<Uint8Array | undefined> {
  const body: ReadableStream<Uint8Array> | null = request.body;
  if (!body) return undefined;
  const declaredLength = parseDeclaredContentLength(request);
  if (declaredLength === 'invalid' || (declaredLength !== undefined && declaredLength > maxBytes)) {
    body.cancel().catch(() => {});
    return undefined;
  }
  const reader = body.getReader();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>(resolve => {
    deadlineTimer = setTimeout(() => resolve('timeout'), deadlineMs);
  });
  const initialBytes = Math.min(
    INITIAL_BUFFER_BYTES,
    maxBytes,
    declaredLength !== undefined ? declaredLength : INITIAL_BUFFER_BYTES
  );
  let buffer = new Uint8Array(initialBytes);
  let total = 0;
  let emptyReadRun = 0;
  try {
    for (;;) {
      const raced = await Promise.race([reader.read(), deadline]);
      if (raced === 'timeout') return undefined;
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
      if (total + value.byteLength > buffer.byteLength) {
        const next = new Uint8Array(
          Math.min(maxBytes, Math.max(buffer.byteLength * 2, total + value.byteLength))
        );
        next.set(buffer.subarray(0, total));
        buffer = next;
      }
      buffer.set(value, total);
      total += value.byteLength;
    }
  } catch {
    return undefined;
  } finally {
    clearTimeout(deadlineTimer);
    reader.cancel().catch(() => {});
  }
  if (declaredLength !== undefined && total !== declaredLength) return undefined;
  return total === buffer.byteLength ? buffer : buffer.slice(0, total);
}
