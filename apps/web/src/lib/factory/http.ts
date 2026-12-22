import { isAppOriginRequest } from '@kilocode/web-shared/lib/admin/admin-guard';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { BoundedJsonTooLargeError } from '@/lib/auth/bounded-json';
import type { FactoryApiCredential } from './api-access';

const NO_STORE = 'private, no-store';

export type FactoryOptionalJsonBody =
  | { status: 'empty' }
  | { status: 'json'; value: unknown }
  | { status: 'invalid' };

export function factoryJsonResponse(
  body: unknown,
  init?: { status?: number; headers?: Record<string, string> }
): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: {
      'Cache-Control': NO_STORE,
      'Content-Type': 'application/json',
      'X-Content-Type-Options': 'nosniff',
      ...init?.headers,
    },
  });
}

export function factoryErrorResponse(status: number, error: string): Response {
  return factoryJsonResponse({ error }, { status });
}

export function factoryHeadNotAllowed(allow: string): Response {
  return new Response(null, {
    status: 405,
    headers: { 'Cache-Control': NO_STORE, Allow: allow },
  });
}

export async function readOptionalFactoryJsonBody(
  request: Request,
  maxBytes: number
): Promise<FactoryOptionalJsonBody> {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    throw new BoundedJsonTooLargeError();
  }
  if (!request.body) return { status: 'empty' };
  const read = await readBoundedStream(request.body, maxBytes).catch(() => null);
  if (read === null) return { status: 'invalid' };
  if (!read.ok) throw new BoundedJsonTooLargeError();
  const text = new TextDecoder().decode(read.bytes);
  if (text.trim().length === 0) return { status: 'empty' };
  try {
    return { status: 'json', value: JSON.parse(text) as unknown };
  } catch {
    return { status: 'invalid' };
  }
}

function isFactoryJsonContentType(headers: Headers): boolean {
  const contentType = headers.get('content-type');
  if (contentType === null) return false;
  const [mediaType] = contentType.split(';', 1);
  return mediaType.trim().toLowerCase() === 'application/json';
}

export function factoryBrowserWriteRefusal(
  request: Request,
  credential: FactoryApiCredential
): Response | null {
  if (credential !== 'browser') return null;
  if (!isAppOriginRequest(request.headers)) {
    return factoryErrorResponse(403, 'cross_origin_request');
  }
  if (!isFactoryJsonContentType(request.headers)) {
    return factoryErrorResponse(415, 'unsupported_media_type');
  }
  return null;
}
