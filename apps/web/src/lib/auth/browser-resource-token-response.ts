import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import type { MintFromRequestSessionOutcome } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';

export function isSameOriginRequest(request: NextRequest): boolean {
  const origin = request.headers.get('origin');
  return origin !== null && origin === request.nextUrl.origin;
}

const DEFAULT_RETRY_AFTER = '5';

export const RESOURCE_TOKEN_BODY_MAX_BYTES = 1024;

const ResourceTokenBodySchema = z.strictObject({
  scope: z.string().min(1).max(128),
});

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

export async function readResourceTokenScope(
  request: NextRequest,
  scopes: readonly string[],
  maxBytes: number = RESOURCE_TOKEN_BODY_MAX_BYTES
) {
  const refuse = (response: NextResponse) => ({ ok: false as const, response });
  if (!isSameOriginRequest(request)) return refuse(resourceTokenRefusal('invalid_origin', 403));
  if (request.headers.has('authorization')) {
    return refuse(resourceTokenRefusal('bearer_not_supported', 403));
  }
  let body: unknown;
  try {
    body = await readBoundedJson(request, maxBytes);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return refuse(resourceTokenRefusal('payload_too_large', 413));
    }
    throw error;
  }
  const parsed = ResourceTokenBodySchema.safeParse(body);
  if (!parsed.success) {
    return refuse(NextResponse.json({ error: 'scope_required', scopes }, { status: 400 }));
  }
  return { ok: true as const, scope: parsed.data.scope };
}

export function unsupportedResourceScope(scopes: readonly string[]) {
  return NextResponse.json({ error: 'unsupported_scope', scopes }, { status: 400 });
}

export function resourceTokenAuthFailure(response: Response) {
  if (response.status === 401) return resourceTokenRefusal('uts_session_stale', 401);
  return withResourceTokenRetryAfter(response);
}

export function resourceTokenMintRefusal(
  minted: Exclude<MintFromRequestSessionOutcome, { kind: 'issued' }>,
  invalidRequestStatus: 400 | 403
) {
  if (minted.kind === 'invalid_session') return resourceTokenRefusal('uts_session_stale', 401);
  if (minted.kind === 'retryable') {
    return resourceTokenRefusal('resource_token_unavailable', 503, minted.retryAfterSeconds);
  }
  if (minted.rejectedClaim === 'sid') return resourceTokenRefusal('uts_session_stale', 401);
  if (minted.reason === 'unavailable') {
    return resourceTokenRefusal('resource_token_unavailable', 503);
  }
  if (minted.reason === 'invalid_request') {
    return resourceTokenRefusal(minted.error ?? 'invalid_scope', invalidRequestStatus);
  }
  return resourceTokenRefusal(minted.error ?? 'resource_token_denied', 403);
}
