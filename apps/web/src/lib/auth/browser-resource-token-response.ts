import { type NextRequest, NextResponse } from 'next/server';

export function isSameOriginRequest(request: NextRequest): boolean {
  const origin = request.headers.get('origin');
  return origin !== null && origin === request.nextUrl.origin;
}

const DEFAULT_RETRY_AFTER = '5';

export function withResourceTokenRetryAfter<T extends Response>(response: T): T {
  if (response.status === 503 && !response.headers.has('Retry-After')) {
    response.headers.set('Retry-After', DEFAULT_RETRY_AFTER);
  }
  return response;
}

export function resourceTokenRefusal(
  error: string,
  status: 400 | 401 | 403 | 413 | 503,
  retryAfterSeconds: number | null = null
) {
  const response = NextResponse.json({ error }, { status });
  if (status === 503) {
    response.headers.set('Retry-After', retryAfterSeconds?.toString() ?? DEFAULT_RETRY_AFTER);
  }
  return response;
}
