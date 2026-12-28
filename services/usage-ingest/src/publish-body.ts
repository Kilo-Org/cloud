import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';

export type BoundedJsonBodyResult =
  | { ok: true; value: unknown; byteLength: number }
  | { ok: false; response: Response };

export function errorResponse(error: string, status: number): Response {
  return Response.json({ error }, { status });
}

/** `DOMException` is not always an `Error` instance across realms. */
export function errorName(error: unknown): string {
  return typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof error.name === 'string'
    ? error.name
    : typeof error;
}

/**
 * Reads a bounded request body, decodes it as strict UTF-8, and parses it as JSON. Rejections are
 * classified by stage without logging payload contents or error messages.
 */
export async function readBoundedJsonBody(
  request: Request,
  maxBytes: number,
  logRejected: (category: string, details?: object) => void
): Promise<BoundedJsonBodyResult> {
  if (!request.body) {
    logRejected('missing_body');
    return { ok: false, response: errorResponse('Invalid JSON', 400) };
  }

  // Track the current stage so the catch can classify failures without logging error text.
  let category = 'body_read_failure';
  try {
    const read = await readBoundedStream(request.body as ReadableStream<Uint8Array>, maxBytes);
    if (!read.ok) {
      return { ok: false, response: errorResponse('Usage payload too large', 413) };
    }
    category = 'invalid_utf8';
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(read.bytes);
    category = 'malformed_json';
    return { ok: true, value: JSON.parse(text), byteLength: read.bytes.byteLength };
  } catch (error) {
    logRejected(category, { error_name: errorName(error) });
    return { ok: false, response: errorResponse('Invalid JSON', 400) };
  }
}
