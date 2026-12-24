import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';

import { LIMITS, fail, ok, type Result, type SyncError } from './protocol';

export type RequestBodyFailure = 'missing' | 'too_large' | 'timeout' | 'aborted' | 'failed';

export type RequestBodyReadResult =
  | { ok: true; bytes: Uint8Array<ArrayBuffer> }
  | { ok: false; reason: RequestBodyFailure };

export function declaredLength(request: Request): number | undefined {
  const header = request.headers.get('content-length');
  if (header === null || !/^\d+$/.test(header)) return undefined;
  return Number(header);
}

function cancelBody(body: ReadableStream<unknown>): void {
  try {
    void body.cancel().catch(() => undefined);
  } catch {
    // A locked or already-consumed body cannot be cancelled again.
  }
}

/** Reads a bounded request body with one total deadline and the request's abort signal. */
export async function readRequestBytes(
  request: Request,
  max: number
): Promise<RequestBodyReadResult> {
  const body = request.body;
  const declared = declaredLength(request);
  if (declared !== undefined && declared > max) {
    if (body) cancelBody(body);
    return { ok: false, reason: 'too_large' };
  }
  if (!body) return { ok: false, reason: 'missing' };
  const read = await readBoundedBody(body, max, {
    deadlineMs: LIMITS.bodyReadMs,
    signal: request.signal,
  });
  return read;
}

function requestBodyFailure(reason: RequestBodyFailure, max: number): SyncError {
  if (reason === 'missing') {
    return { code: 'invalid_request', message: 'A JSON body is required' };
  }
  if (reason === 'too_large') {
    return { code: 'request_too_large', message: `The body exceeds ${max} bytes` };
  }
  if (reason === 'timeout') {
    return { code: 'request_timeout', message: 'The request body timed out' };
  }
  if (reason === 'aborted') {
    return { code: 'invalid_request', message: 'The request body was aborted' };
  }
  return { code: 'invalid_request', message: 'The request body could not be read' };
}

/** Reads a bounded body as exact UTF-8 text; a byte-order mark stays part of the text. */
export async function readRequestText(request: Request, max: number): Promise<Result<string>> {
  const read = await readRequestBytes(request, max);
  if (!read.ok) return { ok: false, error: requestBodyFailure(read.reason, max) };
  try {
    return ok(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(read.bytes));
  } catch {
    return fail('invalid_request', 'The body is not valid UTF-8');
  }
}

export async function readRequestJson(request: Request, max: number): Promise<Result<unknown>> {
  const text = await readRequestText(request, max);
  if (!text.ok) return text;
  try {
    const value: unknown = JSON.parse(text.value);
    return ok(value);
  } catch {
    return fail('invalid_request', 'The body is not valid JSON');
  }
}
